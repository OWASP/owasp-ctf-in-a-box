// The projector board's recent-solves feed.
//
// WRITE SIDE, APP MODULES: a solve route calls `recordRecentSolve` after its
// grader reports a FRESH, non-preview solve. The writer resolves the player's
// team from their player id and stores the team's immutable id (slug) with the
// event. Fail-open by contract: a feed write must never fail a solve that
// already landed (same rule as activity-log.ts).
//
// WRITE SIDE, SECURE DEVELOPMENT: scorer/src/store.js writes the same keys
// when its solve script reports newly banked solves; sync remains the only
// score-transport writer. The event shape and dedupe id are duplicated there
// deliberately — the two services share Redis, not code.
//
// READ SIDE: the public route and the display page get a field-by-field
// projection built only from the public-safe listers and live team hashes. The
// stored event has no player id or login, and the projection has no challenge
// id, app id, or team slug. Team names and challenge titles are resolved at
// read time so a team rename appears immediately, and the whole line is dropped
// when its team is gone, its module is off, its challenge is gone, its target
// is disabled, or its classic story step is locked for an anonymous viewer
// (ADR 60). The admin-only activity log is never read here.
//
// FAIL-CLOSED DIRECTION FOR CONTENT DISCLOSURE: visibility settings
// (`getAdminSettings`) and module listers (`listChallenges`, `listStories`,
// `listQuestions`, `getChallengeCatalog`) run to resolve titles and verify
// active visibility. If the settings read fails, the feed returns empty rather
// than falling back to deployment defaults (which would treat disabled targets
// as live on a `SCORE_IMAGE` box). If any module lister fails or rejects, its
// title map resolves to null, omitting solves for that module. The projector
// board is a public, unauthenticated display surface: failing closed preserves
// this confidentiality boundary.
import "server-only";
import type { AppId } from "@/lib/apps";
import { getAdminSettings } from "@/lib/admin-store";
import { getChallengeCatalog } from "@/lib/challenges";
import { listChallenges, listStories } from "@/lib/classic-store";
import { defaultEnabledModules, secureDevAvailable } from "@/lib/module-defaults";
import type { ModuleId } from "@/lib/modules";
import { listQuestions } from "@/lib/quiz-store";
import { isChallengeVisible } from "@/lib/classic-release";
import { DEFAULT_SECURE_DEV_TARGETS } from "@/lib/secure-dev-targets";
import { isLocked, storyPositions } from "@/lib/story-lock";
import { teamKey } from "@/lib/team-keys";
import { getViewerTeam } from "@/lib/team-store";
import { upstashEval, upstashPipeline } from "@/lib/upstash";
import { errorLabel } from "@/lib/error-label";
import {
  RECENT_SOLVES_DATA_KEY,
  RECENT_SOLVES_GENERATION_KEY,
  RECENT_SOLVES_KEY,
  RECENT_SOLVES_LIMIT,
  RECENT_SOLVES_MAX,
  type RecentSolveItem,
  type RecentSolveModule,
} from "@/lib/recent-solves-keys";

/** One event as stored in the data hash. `teamId` is the team's immutable slug
 *  used for dedupe and live name resolution, and is NEVER returned in the
 *  public projection. There is no player id or login field, by construction. */
type StoredRecentSolve = {
  module: RecentSolveModule;
  app?: AppId;
  challengeId: string;
  points: number;
  teamId: string;
  at: string;
};

/** How long a solve route waits on the feed write. The solve already landed;
 *  this is the same fail-open bound activity-log.ts uses. */
const WRITE_TIMEOUT_MS = 1500;

/** Atomic: reject a write captured before the last master reset, add only if
 *  this team has not already recorded this item, write its data, then trim
 *  both the sorted set and the data hash together. The sorted set member is
 *  the deterministic id, so a teammate solving the same challenge later does
 *  not add a second line (the team score did not move either). KEYS:
 *  [1]=sorted set [2]=data hash [3]=reset generation. ARGV: id, score, event
 *  JSON, retention cap, captured generation. */
export const RECORD_SCRIPT = `
local generation = redis.call('GET', KEYS[3]) or '0'
if generation ~= ARGV[5] then return -1 end
if redis.call('ZSCORE', KEYS[1], ARGV[1]) then return 0 end
redis.call('ZADD', KEYS[1], ARGV[2], ARGV[1])
redis.call('HSET', KEYS[2], ARGV[1], ARGV[3])
local last = -(tonumber(ARGV[4]) + 1)
local evicted = redis.call('ZRANGE', KEYS[1], 0, last)
redis.call('ZREMRANGEBYRANK', KEYS[1], 0, last)
for i = 1, #evicted do redis.call('HDEL', KEYS[2], evicted[i]) end
return 1
`;

type AppSolveModule = Exclude<RecentSolveModule, "secure-development">;

function eventId(module: RecentSolveModule, app: AppId | undefined, challengeId: string, teamId: string): string {
  return [module, app ?? "-", challengeId, teamId].join(":");
}

function isAppId(value: unknown): value is AppId {
  return (
    value === "juice-shop" ||
    value === "dvwa" ||
    value === "webgoat" ||
    value === "securityshepherd" ||
    value === "vulnerableapp" ||
    value === "vampi"
  );
}

function parseStored(raw: unknown): StoredRecentSolve | null {
  if (typeof raw !== "string") return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const kind = row.module;
  if (kind !== "classic" && kind !== "quiz" && kind !== "secure-development") return null;
  if (typeof row.challengeId !== "string" || !row.challengeId || row.challengeId.length > 200) return null;
  if (typeof row.teamId !== "string" || !row.teamId || row.teamId.length > 200) return null;
  if (typeof row.points !== "number" || !Number.isFinite(row.points) || row.points < 0) return null;
  if (typeof row.at !== "string" || !Number.isFinite(Date.parse(row.at))) return null;
  if (kind === "secure-development") {
    if (!isAppId(row.app)) return null;
  } else if (row.app !== undefined) {
    return null;
  }
  return {
    module: kind,
    ...(kind === "secure-development" ? { app: row.app as AppId } : {}),
    challengeId: row.challengeId,
    points: row.points,
    teamId: row.teamId,
    at: row.at,
  };
}

/**
 * Capture the feed's current reset generation BEFORE a solve is scored, so
 * the eventual feed write can prove no master reset happened in between.
 * Returns null when the read fails: the feed is cosmetic, and skipping one
 * line is safer than writing a pre-reset solve into a fresh event.
 */
export async function captureRecentSolvesGeneration(): Promise<string | null> {
  try {
    const [res] = await upstashPipeline([["GET", RECENT_SOLVES_GENERATION_KEY]], { timeoutMs: WRITE_TIMEOUT_MS });
    if (res.error) throw new Error(`recent-solves generation read failed: ${res.error}`);
    return typeof res.result === "string" && res.result ? res.result : "0";
  } catch (err) {
    console.warn("[recent-solves] generation read failed", errorLabel(err));
    return null;
  }
}

/**
 * Record one FRESH app-module solve. Never throws, and resolves within
 * `WRITE_TIMEOUT_MS` even when Redis hangs; a lost line is preferable to a
 * failed solve. `generation` is the value captured before scoring; a null
 * capture (a failed read) writes nothing.
 */
export async function recordRecentSolve(input: {
  module: AppSolveModule;
  challengeId: string;
  points: number;
  playerId: string;
  at?: string;
  generation: string | null;
}): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      resolve();
    }, WRITE_TIMEOUT_MS);
  });
  // The deadline starts before the team lookup: that read is itself a Redis
  // round trip (sometimes several), so waiting for it first would let a slow
  // store hold the solve route past WRITE_TIMEOUT_MS. The operation is
  // fail-open and keeps running after a timeout, so its rejection is caught
  // here rather than surfacing as an unhandled rejection.
  const operation = (async () => {
    if (input.generation === null || input.generation === undefined) return;
    const team = await getViewerTeam(input.playerId);
    // Do not start a write after the caller has already given up: the feed is
    // cosmetic and a late line is not worth a Redis round trip.
    if (expired) return;
    if (!team || !team.slug) return;
    const at = input.at ?? new Date().toISOString();
    const ms = Date.parse(at);
    const event: StoredRecentSolve = {
      module: input.module,
      challengeId: input.challengeId,
      points: Number.isFinite(input.points) && input.points >= 0 ? input.points : 0,
      teamId: team.slug,
      at,
    };
    await upstashEval(
      RECORD_SCRIPT,
      [RECENT_SOLVES_KEY, RECENT_SOLVES_DATA_KEY, RECENT_SOLVES_GENERATION_KEY],
      [
        eventId(event.module, undefined, event.challengeId, event.teamId),
        String(Number.isFinite(ms) ? ms : Date.now()),
        JSON.stringify(event),
        String(RECENT_SOLVES_MAX),
        input.generation,
      ],
    ).then(
      () => undefined,
      (err) => console.warn("[recent-solves] write failed", errorLabel(err)),
    );
  })().catch((err) => {
    console.warn("[recent-solves] write failed", errorLabel(err));
  });
  try {
    await Promise.race([operation, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reads live module and Secure Development target visibility from Redis with
 * fail-closed error handling: defaults apply ONLY after a successful read
 * with no stored override. A failed settings read returns null so no lines
 * are disclosed when visibility cannot be verified.
 */
async function readFeedVisibility(): Promise<{
  modules: ReadonlySet<ModuleId>;
  secureDevTargets: ReadonlySet<AppId>;
} | null> {
  try {
    const settings = await getAdminSettings();
    const modules = new Set<ModuleId>(settings.enabledModuleIds ?? defaultEnabledModules(process.env));
    if (!secureDevAvailable(process.env)) modules.delete("secure-development");
    const secureDevTargets = new Set<AppId>(settings.secureDevTargets ?? DEFAULT_SECURE_DEV_TARGETS);
    return { modules, secureDevTargets };
  } catch {
    return null;
  }
}

/**
 * Resolves visible classic challenge titles. Story positions are constructed
 * using visible challenges only: an unreleased or disabled challenge cannot
 * advance a story step or affect the locked status of subsequent steps. If
 * challenge or story retrieval fails, returns null so classic lines are omitted
 * (fail closed on disclosure).
 */
async function classicTitles(): Promise<Map<string, string> | null> {
  try {
    const [challenges, stories] = await Promise.all([listChallenges(), listStories()]);
    const nowMs = Date.now();
    const visibleChallenges = challenges.filter((c) => isChallengeVisible(c, nowMs));
    const positions = storyPositions(stories, new Set(visibleChallenges.map((c) => c.id)));
    const titles = new Map<string, string>();
    for (const challenge of visibleChallenges) {
      const pos = positions.get(challenge.id);
      // A story step beyond the first is locked for a signed-out projector
      // audience regardless of which team solved it. Drop the line rather
      // than reveal its title OR its point value.
      if (pos && isLocked(pos, new Set())) continue;
      titles.set(challenge.id, challenge.title);
    }
    return titles;
  } catch {
    return null;
  }
}

/** Resolves live quiz prompts. Returns null on store error to omit quiz feed lines (fail closed). */
async function quizTitles(): Promise<Map<string, string> | null> {
  try {
    return new Map((await listQuestions()).map((q) => [q.id, q.prompt]));
  } catch {
    return null;
  }
}

/** SD catalogue keys are `<app>:<id>`; only targets the event still serves
 *  are included. A failed/empty catalogue hides all SD lines for this read
 *  (fail closed on disclosure). */
async function secureDevTitles(enabledTargets: ReadonlySet<AppId>): Promise<Map<string, string> | null> {
  try {
    const catalog = await getChallengeCatalog();
    if (!catalog) return null;
    const titles = new Map<string, string>();
    for (const [app, list] of Object.entries(catalog.byApp)) {
      if (!isAppId(app) || !enabledTargets.has(app)) continue;
      for (const challenge of list ?? []) titles.set(`${app}:${challenge.id}`, challenge.description);
    }
    return titles;
  } catch {
    return null;
  }
}

/** Resolves current display names for the distinct team ids referenced by the
 *  feed window. Missing teams (disbanded/deleted) are omitted so internal
 *  slugs never reach the public payload; Redis errors throw so the route 503s. */
async function resolveTeamNames(teamIds: string[]): Promise<Map<string, string>> {
  if (teamIds.length === 0) return new Map();
  const replies = await upstashPipeline(teamIds.map((id) => ["HGET", teamKey(id), "name"]));
  const names = new Map<string, string>();
  for (let i = 0; i < teamIds.length; i++) {
    const reply = replies[i];
    if (reply?.error) throw new Error("recent solves read failed");
    if (typeof reply?.result === "string" && reply.result) {
      names.set(teamIds[i], reply.result);
    }
  }
  return names;
}

/**
 * Newest-first public feed. Throws on a failed Redis read (the route turns
 * that into 503); individual malformed rows, disbanded teams, and now-hidden
 * items are skipped, never fatal.
 */
export async function listRecentSolves(limit: number = RECENT_SOLVES_LIMIT): Promise<RecentSolveItem[]> {
  const take = Math.max(0, Math.min(Math.trunc(limit), RECENT_SOLVES_MAX));
  if (take === 0) return [];

  // Read the whole retained window, not just the requested count: a hidden
  // line (locked story step, disabled module, deleted challenge, disbanded
  // team) must not consume one of the projector's slots. Visibility is applied
  // to the bounded window below, and only then is the result limited.
  const [range] = await upstashPipeline([["ZREVRANGE", RECENT_SOLVES_KEY, 0, RECENT_SOLVES_MAX - 1]]);
  if (range.error) throw new Error("recent solves read failed");
  const ids = Array.isArray(range.result) ? range.result.filter((id): id is string => typeof id === "string") : [];
  if (ids.length === 0) return [];

  const [data] = await upstashPipeline([["HMGET", RECENT_SOLVES_DATA_KEY, ...ids]]);
  if (data.error) throw new Error("recent solves read failed");
  const values = Array.isArray(data.result) ? data.result : [];
  const events = ids.map((_, i) => parseStored(values[i])).filter((e): e is StoredRecentSolve => e !== null);
  if (events.length === 0) return [];

  const visibility = await readFeedVisibility();
  if (!visibility) return [];

  const teamIds = [...new Set(events.map((e) => e.teamId))];
  const has = (module: RecentSolveModule) => events.some((e) => e.module === module) && visibility.modules.has(module);
  const [teamNames, classic, quiz, secureDev] = await Promise.all([
    resolveTeamNames(teamIds),
    has("classic") ? classicTitles() : null,
    has("quiz") ? quizTitles() : null,
    has("secure-development") ? secureDevTitles(visibility.secureDevTargets) : null,
  ]);

  const out: RecentSolveItem[] = [];
  for (const event of events) {
    const team = teamNames.get(event.teamId);
    if (!team) continue;
    let title: string | undefined;
    if (event.module === "classic") title = classic?.get(event.challengeId);
    else if (event.module === "quiz") title = quiz?.get(event.challengeId);
    else title = secureDev?.get(`${event.app}:${event.challengeId}`);
    if (!title) continue;
    out.push({
      team,
      title,
      module: event.module,
      points: event.points,
      at: event.at,
    });
  }
  return out.slice(0, take);
}
