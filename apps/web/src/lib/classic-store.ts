import "server-only";
import { storyPositions, type Story } from "@/lib/story-lock";
import { storyLockLua, teamLockKeys } from "@/lib/classic-team";
import {
  clearAllAttachments,
  deleteItemAttachments,
  listAllAttachments,
} from "@/lib/attachments-store";
import {
  ATTACHMENTS_PER_ITEM_MAX,
  ATTACHMENTS_META_KEY,
  ATTACHMENTS_INDEX_KEY,
  newAttachmentId,
  type Attachment,
  attachmentMeta,
  sanitizeFilename,
} from "@/lib/attachments-keys";
// Re-exported, not redeclared — the admin UI cannot import a server-only
// module, so the value lives in the dependency-free defaults file.
export { CLASSIC_COOLDOWN_SEC } from "./classic-defaults";
import { CLASSIC_COOLDOWN_SEC } from "./classic-defaults";
import { getAdminSettings } from "@/lib/admin-store";
import { scoringClosure } from "@/lib/schedule-window";
import { errorLabel } from "@/lib/error-label";
import { HINT_TIMES_PREFIX } from "@/lib/team-keys";
import { readLastAt } from "@/lib/last-at";
import {
  bundleVersionFor,
  carriesLadder,
  carriesVisibility,
  type ClassicBundle,
  type ClassicBundleChallenge,
} from "@/lib/classic-io";
import { HINT_COST_MAX } from "@/lib/hint-defaults";
import {
  HINT_LEVELS_MAX,
  hintField,
  parseHintPurchaseKey,
  type HintLevelConfig,
  validateHintLevels,
} from "@/lib/hint-ladder";
import { isChallengeVisible, isReleaseInstant } from "@/lib/classic-release";
import { foldTeamItems, hasCompleteTeamScores } from "@/lib/leaderboard/team-fold";
import { MARKDOWN_MAX } from "@/lib/markdown";
import { parseScanPage, upstashEval, upstashPipeline } from "@/lib/upstash";
import { ANNOUNCE_FIRST_KEY, ANNOUNCE_RELEASE_REV_KEY } from "@/lib/announce/keys";
import { ATTEMPT_ROW_LUA, parseCounterHash, parseHashEntries, parseJsonValue } from "@/lib/redis-decode";
import {
  CLASSIC_CHALLENGES_KEY as CHALLENGES_KEY,
  CLASSIC_HINTS_KEY as HINTS_KEY,
  CLASSIC_HINT_COSTS_KEY as HINT_COSTS_KEY,
  CLASSIC_HINT_MAX,
  CLASSIC_FLAG_KEY as FLAG_KEY,
  CLASSIC_FLAGNORM_KEY as FLAGNORM_KEY,
  CLASSIC_CATEGORIES_KEY as CATEGORIES_KEY,
  CLASSIC_STORIES_KEY,
  CLASSIC_STORIES_MAX,
  CLASSIC_STORY_INTRO_MAX,
  CLASSIC_STORY_STEPS_MAX,
  CLASSIC_STORY_TITLE_MAX,
  CLASSIC_POINTS_KEY as POINTS_KEY,
  CLASSIC_SOLVED_KEY as SOLVED_KEY,
  CLASSIC_LAST_AT_KEY as LAST_AT_KEY,
  CLASSIC_SOLVECOUNT_KEY as SOLVECOUNT_KEY,
  classicSolvesKey as solvesKey,
  classicAttemptsKey as attemptsKey,
  normalizeFlag,
  caseSensitiveFlagForm,
  flagComparisonForm,
  CLASSIC_ID_RE,
  CLASSIC_POINTS_MAX,
  CLASSIC_CATEGORY_MAX_LEN,
  CLASSIC_CATEGORIES_MAX,
  CLASSIC_HIDDEN_LUA,
} from "@/lib/classic-keys";

/**
 * The classic (jeopardy-style flag) module. This file is the only place that
 * touches `ctf:classic:*` Redis keys during normal contestant and authoring
 * activity — submitting, grading, and challenge authoring/deletion all go
 * through it, and nothing else should read or write these keys for those
 * flows. The same deliberate exception quiz-store.ts documents applies here:
 * admin-store.ts's bulk-maintenance paths (demo seed, master reset) reuse the
 * key names from classic-keys.ts directly rather than going through these
 * functions.
 *
 * Key layout:
 *   ctf:classic:challenges       hash, id -> JSON Challenge (public-safe; this
 *                                 is what contestants see)
 *   ctf:classic:flag             hash, id -> the flag AS AUTHORED, trimmed
 *                                 (SECRET from contestants). Written for the
 *                                 admin edit form ALONE and read by exactly
 *                                 one function, `listChallengesForAdmin`. The
 *                                 grading script never reads it — see below.
 *   ctf:classic:flagnorm         hash, id -> `normalizeFlag(flag)` (SECRET).
 *                                 The ONLY value grading ever compares
 *                                 against.
 *   ctf:classic:categories       string, JSON array of category names in the
 *                                 organizer's chosen display order.
 *   ctf:classic:solves:<playerId>   hash, id -> JSON {points, at} — records ONLY
 *                                 solves. Points are captured at solve time,
 *                                 so a later re-pricing of a challenge never
 *                                 rewrites history.
 *   ctf:classic:attempts:<playerId> hash, id -> JSON {attempts, firstAt, lastAt, lastAtMs}
 *        firstAt is the FIRST submission's time and is carried forward across
 *        rewrites; absent on rows written before it existed.
 *                                 — every submission, right or wrong; the
 *                                 cooldown reads this. `lastAtMs` (a plain
 *                                 epoch-ms mirror of `lastAt`) exists only so
 *                                 SUBMIT_SCRIPT can do cooldown arithmetic in
 *                                 Lua without parsing an ISO-8601 string;
 *                                 readers outside this file should use `lastAt`.
 *   ctf:classic:points           hash, login -> running points total
 *   ctf:classic:solved           hash, login -> running solve count
 *   ctf:classic:lastAt           hash, login -> ISO time of the latest award,
 *                                 the leaderboard's tiebreak
 *   ctf:classic:solvecount       hash, challenge id -> DISTINCT solver count
 *
 * TWO flag hashes, on purpose. `flagnorm` is what grading compares; `flag` is
 * what an organizer sees when editing. They are written together in one
 * pipeline so they cannot observably disagree, and only `flagnorm` is ever
 * handed to Redis's scripting path.
 *
 * Normalization (`normalizeFlag`, in classic-keys.ts) happens in JS on BOTH
 * paths — authoring and submission — and NEVER in Lua. Lua's `string.lower` is
 * ASCII-only, so a Lua-side normalization of any non-ASCII flag would disagree
 * with the authoring side and produce a challenge nobody can solve.
 *
 * Secrecy boundary — a CONTESTANT boundary, not an absolute one, mirroring
 * `ctf:quiz:key`. Two readers, deliberately kept apart:
 *
 *   - `listChallenges` (the CONTESTANT path — `/flags`, the leaderboard
 *     overlay) never issues a command against `ctf:classic:flag` OR
 *     `ctf:classic:flagnorm`, and the `Challenge` type it returns has no field
 *     that could carry a flag. That property is absolute and must stay that
 *     way.
 *   - `listChallengesForAdmin` (the ADMIN path — `GET /api/admin/classic`,
 *     behind `requireAdmin`) DOES read `ctf:classic:flag`, and returns it in a
 *     separate `AdminChallenge` shape that is deliberately not assignable to
 *     `Challenge` (see its doc comment). Withholding the flag from an
 *     organizer editing the challenge buys nothing — anyone through that gate
 *     can already rewrite or delete it — while costing real correctness: an
 *     edit form that starts with an empty flag box turns every typo fix into a
 *     chance to silently redefine what counts as solved.
 *
 * Grading (which reads `ctf:classic:flagnorm`) is likewise server-only and is
 * never exposed by a route that echoes its input back to the caller.
 *
 * Callers (the /api/classic route handlers) are responsible for authenticating
 * the session and deriving `login` server-side — nothing here trusts
 * client-supplied identity.
 */

// Key names/builders live in ./classic-keys (a dependency-free module) rather
// than as local consts here — see classic-keys.ts's header comment for why.
// POINTS_KEY/SOLVED_KEY/SOLVECOUNT_KEY are running totals, updated atomically
// by SUBMIT_SCRIPT alongside the per-player solve row, so a leaderboard overlay
// costs one HGETALL each regardless of board size.

/** Default seconds a login must wait between submissions on the SAME
 *  challenge. Seconds, not minutes: the job is blocking scripted brute force,
 *  not rationing tries. 0 (an admin override) means no cooldown. */


/** Challenge id pattern, re-exported so callers (e.g. the submit route)
 *  validate against this exact pattern instead of keeping their own copy that
 *  could silently desync. It is DEFINED in classic-keys.ts because the admin
 *  panel's id generator runs in the browser and must check its output against
 *  the same object this `server-only` file validates with. `CLASSIC_POINTS_MAX`,
 *  `CLASSIC_CATEGORY_MAX_LEN` and `CLASSIC_CATEGORIES_MAX` are re-exported for
 *  the same reason: classic-io.ts (the bulk import/export parser) is also
 *  client-safe and needs these bounds to validate a pasted bundle without
 *  importing this `server-only` file. */
export { CLASSIC_ID_RE, CLASSIC_POINTS_MAX, CLASSIC_CATEGORY_MAX_LEN, CLASSIC_CATEGORIES_MAX };

/** Thrown by the authoring functions for genuine input-validation failures
 *  (bad id, unknown category, non-integer points, empty flag) — mirroring
 *  `QuizValidationError`. Callers (the admin route) can distinguish this from
 *  a plain `Error`, which these functions still throw for a genuine
 *  Upstash/infra failure, so a caller-facing status code can tell "your
 *  payload was bad" apart from "the store failed". */
export class ClassicValidationError extends Error {
  field: string;
  constructor(field: string, message: string) {
    super(message);
    this.name = "ClassicValidationError";
    this.field = field;
  }
}

export class ClassicImportConflictError extends Error {
  constructor(message = "the board changed while importing, try again") {
    super(message);
    this.name = "ClassicImportConflictError";
  }
}

/** Public-safe challenge shape. Never carries a flag, in either form. */
export type Challenge = {
  id: string;
  title: string;
  category: string;
  description: string;
  points: number;
  order: number;
  /** Compare this challenge's flag with case intact. Absent means
   *  false — the forgiving default every existing challenge already has.
   *
   *  PUBLIC on purpose, unlike the flag itself. The board has to tell a
   *  contestant that case matters, or someone submits the right characters,
   *  gets "Not quite", and has no way to work out why. Knowing that case
   *  matters gives away nothing about the answer.
   *
   *  It is also what SUBMIT_SCRIPT reads to pick which form of the submission
   *  to compare — see that script's comment. */
  caseSensitive?: boolean;
  /** False keeps the challenge off the contestant side entirely: absent from
   *  every payload, its page a 404, its flag and hint refused like an
   *  unknown id (classic-release.ts). Absent means live, so every record
   *  written before the field stays on the board. Stored only when false. */
  enabled?: boolean;
  /** The UTC ISO instant a disabled challenge goes live on its own, read at
   *  every request against the reader's clock (no scheduler). Stored only
   *  while it is in the future, always with `enabled: false`; the stored JSON
   *  also carries `releaseAtMs`, its epoch-ms mirror for the Lua scripts,
   *  which never reaches this shape. */
  releaseAt?: string;
};

/** One challenge as the ADMIN-GATED surface sees it: the public-safe record
 *  and its flag, side by side but in two SEPARATE fields.
 *
 *  The nesting is the point, not an accident of style. The obvious shape —
 *  `Challenge & { flag: string }` — is structurally still a `Challenge`, so
 *  handing an admin record to a contestant-facing component (`<ChallengeBoard
 *  challenges={rows} />`) would type-check and quietly ship every flag to
 *  every visitor. This shape is NOT assignable to `Challenge`, so that mistake
 *  is a compile error; reaching the public half takes an explicit
 *  `.challenge`, which is a thing you write on purpose rather than a thing you
 *  forget. */
export type AdminChallenge = {
  /** Byte-for-byte what `listChallenges` would have returned for this id. */
  challenge: Challenge;
  /** Ordered paid-hint ladder as authored, empty when the challenge
   *  has none. ADMIN SURFACES ONLY — contestants buy it through hint-store.
   *  Level 1 is the bare challenge-id field; later rungs are `<id>#<n>`. */
  hints: HintLevelConfig[];
  /** The flag AS AUTHORED (trimmed), exactly as `ctf:classic:flag` stores it.
   *  Empty only if the flag row is missing — a challenge in that state can
   *  never be solved, which is worth seeing in the edit form rather than
   *  hiding. */
  flag: string;
};

function parseChallenge(raw: string): Challenge | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    const c = parsed as Record<string, unknown>;
    if (typeof c.id !== "string") return null;
    if (typeof c.title !== "string") return null;
    if (typeof c.category !== "string") return null;
    if (typeof c.description !== "string") return null;
    if (typeof c.points !== "number") return null;
    if (typeof c.order !== "number") return null;
    return {
      id: c.id,
      title: c.title,
      category: c.category,
      description: c.description,
      points: c.points,
      order: c.order,
      // Carried back only when stored true, mirroring how it is written — an
      // absent field must stay absent, not become `false`, so a record that
      // predates the field parses to exactly what it did before.
      //
      // This field is easy to leave out here and hard to notice missing:
      // grading reads the stored JSON in Lua and never sees this object, so
      // dropping it grades correctly while the board stops badging the
      // challenge, the edit form unchecks its box, and `exportBundle` writes a
      // backup that restores as case-INsensitive.
      ...(c.caseSensitive === true ? { caseSensitive: true as const } : {}),
      // Same absent-unless-it-says-something rule: only a stored false comes
      // back. Dropping it here would publish a hidden challenge on the next
      // write that re-serializes the record (a rename, a reorder).
      ...(c.enabled === false ? { enabled: false } : {}),
      // The instant only; the `releaseAtMs` mirror stays in storage.
      ...(typeof c.releaseAt === "string" ? { releaseAt: c.releaseAt } : {}),
    };
  } catch {
    return null;
  }
}

/** A challenge in the one shape the store writes: fields in a fixed order,
 *  the optional ones only when they say something. Every write of a record
 *  goes through here, so one challenge has one representation whichever door
 *  it came through, and a re-serialization never drops a field.
 *
 *  The release instant is settled at write time, on the server's clock: a
 *  future one is kept (as UTC ISO) and makes the challenge disabled until
 *  then; one that has passed means the challenge is simply live, so both
 *  fields are dropped. An unreadable one is dropped (the writers refuse it
 *  first). */
function canonicalChallenge(c: Challenge, nowMs: number): Challenge {
  const releaseMs = typeof c.releaseAt === "string" ? Date.parse(c.releaseAt) : NaN;
  const scheduled = Number.isFinite(releaseMs) && releaseMs > nowMs;
  const released = Number.isFinite(releaseMs) && !scheduled;
  return {
    id: c.id,
    title: c.title,
    category: c.category,
    description: c.description,
    points: c.points,
    order: c.order,
    ...(c.caseSensitive === true ? { caseSensitive: true as const } : {}),
    ...(scheduled || (c.enabled === false && !released) ? { enabled: false } : {}),
    ...(scheduled ? { releaseAt: new Date(releaseMs).toISOString() } : {}),
  };
}

/** The stored JSON for a canonical record: the record, plus `releaseAtMs`
 *  (the instant as epoch ms) when it is scheduled, which is what the grading
 *  and hint scripts compare to Redis's clock (CLASSIC_HIDDEN_LUA). */
function serializeRecord(record: Challenge): string {
  return JSON.stringify(record.releaseAt ? { ...record, releaseAtMs: Date.parse(record.releaseAt) } : record);
}

/** The stored JSON for a challenge record, canonicalized now. */
function serializeChallenge(c: Challenge): string {
  return serializeRecord(canonicalChallenge(c, Date.now()));
}

/** The board's reading order: cheapest first (points ascending), then the
 *  organizer's explicit `order`, then id as a stable tiebreak so two equal
 *  challenges never swap places between two renders of the same data. */
function compareChallenges(a: Challenge, b: Challenge): number {
  return a.points - b.points || a.order - b.order || a.id.localeCompare(b.id);
}

function parseChallengeHash(flat: unknown): Challenge[] {
  const arr = Array.isArray(flat) ? (flat as string[]) : [];
  const out: Challenge[] = [];
  for (let i = 0; i < arr.length; i += 2) {
    const parsed = parseChallenge(arr[i + 1]);
    if (parsed) out.push(parsed);
  }
  return out;
}

/** All challenges, in board order. Flags excluded — this issues a single
 *  HGETALL against the public-safe hash only, and the `Challenge` shape it
 *  returns has nowhere to put a flag even if it did. This is the ONLY list
 *  function a contestant-facing route (or the leaderboard) may call.
 *
 *  It returns HIDDEN challenges too (`enabled: false`): every contestant
 *  caller filters with `visibleChallenges` (classic-release.ts) before
 *  anything reaches a payload or a denominator, and
 *  classic-release-coverage.test.ts fails a caller that does not. */
export async function listChallenges(): Promise<Challenge[]> {
  const [res] = await upstashPipeline([["HGETALL", CHALLENGES_KEY]]);
  // A failed read throws rather than reading as an empty board: display
  // callers contain it and say "unavailable", and no caller may mistake it
  // for "no challenges".
  if (res.error) throw new Error(`classic challenge read failed: ${res.error}`);
  const challenges = parseChallengeHash(res.result);
  challenges.sort(compareChallenges);
  return challenges;
}

/** A flat Redis hash reply as a field -> string map. */
function flatHashMap(flat: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!Array.isArray(flat)) return out;
  for (let i = 0; i + 1 < flat.length; i += 2) {
    if (typeof flat[i + 1] === "string") out.set(String(flat[i]), flat[i + 1] as string);
  }
  return out;
}

/** One challenge's contiguous ladder, level 1 first. A hole ends the ladder:
 *  level N is only purchasable after N-1, so a later rung with no earlier one
 *  is unreachable data, not a hint. */
function hintLadderFor(id: string, texts: Map<string, string>, costs: Map<string, string>): HintLevelConfig[] {
  const out: HintLevelConfig[] = [];
  for (let level = 1; level <= HINT_LEVELS_MAX; level += 1) {
    const field = hintField(id, level);
    const text = texts.get(field);
    if (text === undefined) break;
    const rawCost = costs.get(field);
    const cost = rawCost !== undefined && Number.isInteger(Number(rawCost)) ? Number(rawCost) : null;
    out.push({ text, cost });
  }
  return out;
}

/** Writes or clears one challenge's ladder. Every field from `levels.length+1`
 *  through the cap is explicitly removed, so shortening a ladder cannot leave
 *  a stale later rung (and its price) purchasable. */
export function hintWriteCommands(id: string, levels: readonly HintLevelConfig[]): (string | number)[][] {
  const commands: (string | number)[][] = [];
  levels.forEach((hint, i) => {
    const field = hintField(id, i + 1);
    commands.push(["HSET", HINTS_KEY, field, hint.text.trim()]);
    if (hint.cost === null || hint.cost === undefined) {
      commands.push(["HDEL", HINT_COSTS_KEY, field]);
    } else {
      commands.push(["HSET", HINT_COSTS_KEY, field, String(hint.cost)]);
    }
  });
  for (let level = levels.length + 1; level <= HINT_LEVELS_MAX; level += 1) {
    const field = hintField(id, level);
    commands.push(["HDEL", HINTS_KEY, field]);
    commands.push(["HDEL", HINT_COSTS_KEY, field]);
  }
  return commands;
}

/** Every stored challenge record, hidden ones included, THROWING on a read
 *  error rather than reading it as an empty board. For the graders' JS side
 *  (submitFlag, the hint reveal), which must tell "hidden" from "unknown"
 *  and fail closed when it cannot. */
export async function readChallengeRecords(): Promise<Challenge[]> {
  const [res] = await upstashPipeline([["HGETALL", CHALLENGES_KEY]]);
  if (res.error) throw new Error(`Upstash HGETALL failed: ${res.error}`);
  return parseChallengeHash(res.result);
}

/** The same list, WITH each challenge's flag — for the admin-gated authoring
 *  surface ONLY (`GET /api/admin/classic`, behind `requireAdmin`).
 *
 *  Named so a call site reads as a decision rather than a default: any route
 *  reaching for this one is asserting it has already established the caller is
 *  an organizer. Contestant-facing code calls `listChallenges` instead, and
 *  the `AdminChallenge` return shape (not assignable to `Challenge`) is what
 *  stops the two from being mixed up by accident.
 *
 *  Reads the flag AS AUTHORED (`ctf:classic:flag`), never the normalized form:
 *  an edit form must show the organizer what they typed, casing included.
 *  Both hashes are read in ONE pipeline, so the challenges and their flags
 *  come from the same instant. */
export async function listChallengesForAdmin(): Promise<AdminChallenge[]> {
  const [challengesRes, flagRes, hintRes, costRes] = await upstashPipeline([
    ["HGETALL", CHALLENGES_KEY],
    ["HGETALL", FLAG_KEY],
    ["HGETALL", HINTS_KEY],
    ["HGETALL", HINT_COSTS_KEY],
  ]);
  // Throws on any of the three failures: an edit form or an export built
  // from a half-read board would write the gap back as missing challenges,
  // empty flags or dropped hints.
  const failed = challengesRes.error ?? flagRes.error ?? hintRes.error;
  if (failed) throw new Error(`classic admin challenge read failed: ${failed}`);

  // `upstashPipeline` reports a per-command failure as a VALUE. Reading a
  // failed hash as "none yet" would show an organizer an empty flag or ladder
  // and then let the next save write that emptiness back over the board.
  for (const [label, res] of [
    ["challenges", challengesRes],
    ["flags", flagRes],
    ["hints", hintRes],
    ["hint costs", costRes],
  ] as const) {
    if (res?.error) throw new Error(`Upstash HGETALL failed (${label}): ${res.error}`);
  }
  const flagById = flatHashMap(flagRes?.result);
  const hintById = flatHashMap(hintRes?.result);
  const costById = flatHashMap(costRes?.result);

  const rows = parseChallengeHash(challengesRes?.result).map((challenge) => ({
    challenge,
    flag: flagById.get(challenge.id) ?? "",
    hints: hintLadderFor(challenge.id, hintById, costById),
  }));
  rows.sort((a, b) => compareChallenges(a.challenge, b.challenge));
  return rows;
}

export type ClassicHintPurchaseSummary = { count: number; maxLevel: number };

/** Count and highest purchased level per classic challenge, from the purchase
 *  timestamps every reveal writes (the `userHintTimesKey` hashes, field
 *  `<target>/<id>[#<n>]`). The admin editor uses it only to warn before a
 *  ladder is reordered, shortened, or appended past an already-purchased
 *  rung: purchases are position-based, so a changed shape or reused level
 *  makes an owned rung point at a different text. Returns null when the read
 *  fails, so the editor can say the history is unknown rather than claim
 *  there are none. */
export async function countClassicHintPurchases(): Promise<Record<string, ClassicHintPurchaseSummary> | null> {
  const prefix = HINT_TIMES_PREFIX;
  try {
    const keys = new Set<string>();
    let cursor = "0";
    do {
      const [scan] = await upstashPipeline([["SCAN", cursor, "MATCH", `${prefix}*`, "COUNT", 1000]]);
      const [next, found] = parseScanPage(scan, "classic hint purchases");
      for (const key of found) {
        if (key.startsWith(prefix)) keys.add(key);
      }
      cursor = next;
    } while (cursor !== "0");

    const keyList = [...keys];
    const counts = Object.create(null) as Record<string, ClassicHintPurchaseSummary>;
    for (let i = 0; i < keyList.length; i += 100) {
      const replies = await upstashPipeline(keyList.slice(i, i + 100).map((key) => ["HGETALL", key]));
      const failed = replies.find((reply) => reply?.error);
      if (failed) throw new Error(failed.error);
      for (const reply of replies) {
        for (const [slot] of flatHashMap(reply.result)) {
          const parsed = parseHintPurchaseKey(slot);
          if (parsed?.target !== "classic") continue;
          const current = Object.hasOwn(counts, parsed.id) ? counts[parsed.id] : undefined;
          counts[parsed.id] = {
            count: (current?.count ?? 0) + 1,
            maxLevel: Math.max(current?.maxLevel ?? 0, parsed.level),
          };
        }
      }
    }
    return counts;
  } catch (err) {
    console.error("classic: hint purchase history unavailable:", errorLabel(err));
    return null;
  }
}

/** The organizer's category list, in the display order they chose. Stored as
 *  one JSON array in a single string key rather than a Redis set: order is
 *  content here (it is the order the board renders headings in), and a set has
 *  none. An absent or unparseable value reads as an empty list — a board with
 *  no categories yet, not an error. A failed read THROWS: read as "none", it
 *  would empty the board's headings, refuse every challenge save as an
 *  unknown category, and hand the admin panel an empty list whose next save
 *  replaces the stored one. */
export async function listCategories(): Promise<string[]> {
  const [res] = await upstashPipeline([["GET", CATEGORIES_KEY]]);
  if (res.error) throw new Error(`classic category read failed: ${res.error}`);
  if (typeof res.result !== "string") return [];
  try {
    const parsed = JSON.parse(res.result) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string");
  } catch {
    return [];
  }
}

/** Replaces the whole category list. Returns what was actually STORED — the
 *  trimmed, deduped list — so the authoring client holds the canonical value a
 *  later `listCategories` would hand it.
 *
 *  Dedupe is case-INSENSITIVE (keeping the first spelling): "Web" and "web"
 *  rendering as two headings side by side is never what an organizer meant,
 *  and `upsertChallenge` matches a challenge's category against this list
 *  exactly, so two casings would also split challenges across them. */
export async function setCategories(names: string[]): Promise<string[]> {
  if (!Array.isArray(names)) throw new ClassicValidationError("categories", "categories must be an array");
  if (names.length > CLASSIC_CATEGORIES_MAX) {
    throw new ClassicValidationError("categories", `At most ${CLASSIC_CATEGORIES_MAX} categories are allowed`);
  }
  const seen = new Set<string>();
  const canonical: string[] = [];
  for (const name of names) {
    if (typeof name !== "string") throw new ClassicValidationError("categories", "Each category must be a string");
    const trimmed = name.trim();
    if (!trimmed) throw new ClassicValidationError("categories", "A category name cannot be empty");
    if (trimmed.length > CLASSIC_CATEGORY_MAX_LEN) {
      throw new ClassicValidationError(
        "categories",
        `A category name must be at most ${CLASSIC_CATEGORY_MAX_LEN} characters`,
      );
    }
    const fold = trimmed.toLowerCase();
    if (seen.has(fold)) continue;
    seen.add(fold);
    canonical.push(trimmed);
  }

  const [res] = await upstashPipeline([["SET", CATEGORIES_KEY, JSON.stringify(canonical)]]);
  if (res.error) throw new Error(`Upstash SET failed: ${res.error}`);
  return canonical;
}

/** What a rename did: the stored list afterwards, and how many challenges
 *  were carried across. */
export type CategoryRename = { categories: string[]; moved: number };

/**
 * Renames one category and carries every challenge in it across.
 *
 * `setCategories` cannot express this. It replaces the whole array, so a
 * renamed entry is indistinguishable from "one removed, one added" — which is
 * exactly how the association with the challenges was lost, and why
 * `removeCategory` has to refuse while any challenge still uses a name. A typo
 * in a category ten challenges already carry meant editing all ten.
 *
 * ORDER OF WRITES, deliberately: the challenges move FIRST, the list is
 * rewritten LAST. Neither half is atomic (an Upstash pipeline is batched, not
 * transactional), so what matters is which partial state a retry can finish
 * from:
 *
 *   - Challenges first — a failure before the list write leaves the list still
 *     naming `from` with some challenges already on `to`. Re-running the SAME
 *     rename finds `from` present, moves whatever is left (re-moving an
 *     already-moved challenge is a no-op) and completes. **Idempotent.**
 *   - List first — a failure would leave the list naming `to` while challenges
 *     still say `from`, and a retry of the same rename would refuse, because
 *     `from` is not there to rename. The organizer would have to work
 *     out the inverse rename themselves.
 *
 * Either partial state still RENDERS: `bucketRows` (components/admin) appends
 * a group the category list does not name rather than dropping its rows, so no
 * challenge goes invisible while a rename is half applied.
 *
 * Refuses rather than merges when `to` already exists, case-insensitively —
 * the same fold `setCategories` dedupes on. Merging two categories is a
 * different and lossier operation; it should be asked for explicitly, not
 * arrived at by typing an existing name into a rename box. Changing only the
 * spelling of the SAME entry ("web" -> "Web") is a rename, not a collision.
 */
export async function renameCategory(from: string, to: string): Promise<CategoryRename> {
  const target = to.trim();
  if (!target) throw new ClassicValidationError("categories", "A category name cannot be empty");
  if (target.length > CLASSIC_CATEGORY_MAX_LEN) {
    throw new ClassicValidationError(
      "categories",
      `A category name must be at most ${CLASSIC_CATEGORY_MAX_LEN} characters`,
    );
  }

  const categories = await listCategories();
  const fromFold = from.trim().toLowerCase();
  const targetFold = target.toLowerCase();
  const index = categories.findIndex((name) => name.toLowerCase() === fromFold);
  if (index === -1) throw new ClassicValidationError("categories", `No category named "${from}"`);
  const collides = categories.some((name, i) => i !== index && name.toLowerCase() === targetFold);
  if (collides) {
    throw new ClassicValidationError(
      "categories",
      `"${target}" already exists. Rename it to something else, or move these challenges one at a time.`,
    );
  }

  const stored = categories[index];

  // The reply's error is checked before anything moves: read as an empty
  // list, a failed HGETALL is indistinguishable from "no challenge uses this
  // category", and renaming on top of that would rewrite the list while
  // moving nothing, orphaning every challenge in the category onto a name
  // that does not exist AND leaving a retry unable to find the source. Fail
  // closed instead.
  const [challengesRes] = await upstashPipeline([["HGETALL", CHALLENGES_KEY]]);
  if (challengesRes.error) throw new Error(`Upstash HGETALL failed: ${challengesRes.error}`);
  const moving = parseChallengeHash(challengesRes.result).filter((c) => c.category === stored);

  if (moving.length > 0) {
    const writes = await upstashPipeline(
      moving.map((c) => ["HSET", CHALLENGES_KEY, c.id, serializeChallenge({ ...c, category: target })]),
    );
    // `upstashPipeline` reports a per-command failure as a VALUE rather than
    // throwing (AGENTS.md), so an unchecked `.result` would let a partial move
    // report as a complete one — and the list would then be rewritten on top
    // of it, landing in the exact state the write order exists to avoid.
    const failed = writes.find((w) => w.error);
    if (failed) throw new Error(`Upstash HSET failed: ${failed.error}`);
  }

  const next = [...categories];
  next[index] = target;
  const [res] = await upstashPipeline([["SET", CATEGORIES_KEY, JSON.stringify(next)]]);
  if (res.error) throw new Error(`Upstash SET failed: ${res.error}`);

  return { categories: next, moved: moving.length };
}

/** Creates or replaces a challenge and its flag. Writes the challenge (no
 *  flag), the flag as authored, and the normalized flag in ONE pipeline call
 *  so the three hashes never observably disagree — in particular so a
 *  challenge can never be live with a `flagnorm` belonging to a previous
 *  version of its flag.
 *
 *  The flag is stored TRIMMED but otherwise verbatim: trailing whitespace in a
 *  flag is invisible in an edit form and would otherwise round-trip into the
 *  organizer's next save. Casing and everything else are preserved, because
 *  the authored copy exists to be read by a human; `normalizeFlag` owns what
 *  grading actually compares.
 *
 *  Returns what was STORED, as an `AdminChallenge`. Contestant-facing code
 *  never sees this value. */
export async function upsertChallenge(
  c: Challenge,
  flag: string,
  hints: HintLevelConfig[] | null = null,
): Promise<AdminChallenge> {
  if (!CLASSIC_ID_RE.test(c.id)) throw new ClassicValidationError("id", `Invalid challenge id: ${c.id}`);
  if (typeof c.title !== "string" || !c.title.trim()) {
    throw new ClassicValidationError("title", "Challenge title is required");
  }
  // The category must already exist. A challenge filed under a category the
  // board does not render is a challenge no contestant can find.
  const categories = await listCategories();
  if (!categories.includes(c.category)) {
    throw new ClassicValidationError("category", `Unknown category: ${c.category}`);
  }
  if (typeof c.description !== "string" || c.description.length > MARKDOWN_MAX) {
    throw new ClassicValidationError("description", `Description must be at most ${MARKDOWN_MAX} characters`);
  }
  // Points get written verbatim into the challenge hash and read back INSIDE
  // SUBMIT_SCRIPT by pattern-matching a plain integer (see SUBMIT_SCRIPT's
  // comment) — a non-integer here would either fail to match (silently
  // awarding 0) or corrupt HINCRBY mid-script after the attempt bump and solve
  // row had already been written, with no way to roll back.
  if (!Number.isInteger(c.points) || c.points < 0 || c.points > CLASSIC_POINTS_MAX) {
    throw new ClassicValidationError("points", `Challenge points must be an integer in [0, ${CLASSIC_POINTS_MAX}]`);
  }
  if (typeof flag !== "string" || !flag.trim()) {
    throw new ClassicValidationError("flag", "Flag is required");
  }
  const parsedHints = validateHintLevels(hints ?? [], {
    maxTextLength: CLASSIC_HINT_MAX,
    maxCost: HINT_COST_MAX,
  });
  if (!parsedHints.ok) throw new ClassicValidationError("hints", parsedHints.error);
  const authoredHints = parsedHints.levels;
  if (c.releaseAt !== undefined && (typeof c.releaseAt !== "string" || !isReleaseInstant(c.releaseAt))) {
    throw new ClassicValidationError("releaseAt", "Release time must be an ISO 8601 date and time ending in Z or an offset such as -03:00");
  }

  const authored = flag.trim();
  const record = canonicalChallenge(c, Date.now());
  // The ladder is written (or CLEARED — an empty array deletes every rung)
  // in the same pipeline as the challenge, into its own SECRET hashes: the
  // public record must never carry it, same storage rule as the flag pair.
  const results = await upstashPipeline([
    ["HSET", CHALLENGES_KEY, c.id, serializeRecord(record)],
    ["HSET", FLAG_KEY, c.id, authored],
    ["HSET", FLAGNORM_KEY, c.id, flagComparisonForm(flag, c.caseSensitive)],
    ...hintWriteCommands(c.id, authoredHints),
    // Moves the Discord release pass off its stored next instant (announce/
    // keys.ts ANNOUNCE_RELEASE_REV_KEY): this write may bring a release earlier.
    ["INCR", ANNOUNCE_RELEASE_REV_KEY],
  ]);
  const failed = results.find((r) => r.error);
  if (failed) throw new Error(`Upstash HSET failed: ${failed.error}`);

  return { challenge: record, flag: authored, hints: authoredHints };
}

/** Result of a bulk import: how many bundle rows were brand new vs. already
 *  on the board, and how many categories the bundle itself carried (its own
 *  scope, not the post-union total — an organizer reading this back wants to
 *  know what THEY just submitted). */
/** `stories` is present only for a bundle that carried them (v2): the count
 *  of stories the bundle upserted, not the size of the merged list. */

/**
 * Atomic Classic bundle import.
 *
 * All expected refusals are checked before the first mutation because Redis
 * Lua scripts are isolated but do not roll back writes after runtime errors.
 */
export const CLASSIC_IMPORT_LUA = `
local function keytype(key)
  local t = redis.call('TYPE', key)
  if type(t) == 'table' then return t.ok end
  return t
end

local function checktype(key, expected)
  local actual = keytype(key)
  return actual == 'none' or actual == expected
end

-- Preflight every destination key before any mutation.
local hashKeys = {1, 2, 3, 4, 7, 8, 9}
for _, i in ipairs(hashKeys) do
  if not checktype(KEYS[i], 'hash') then
    return {'wrongtype', tostring(i), keytype(KEYS[i])}
  end
end

if not checktype(KEYS[5], 'string') then
  return {'wrongtype', 'categories', keytype(KEYS[5])}
end

if not checktype(KEYS[10], 'string') then
  return {'wrongtype', 'release revision', keytype(KEYS[10])}
end

if ARGV[5] == '1' and not checktype(KEYS[6], 'string') then
  return {'wrongtype', 'stories', keytype(KEYS[6])}
end

-- Optimistic concurrency checks against the exact values TypeScript read.
local currentCategories = redis.call('GET', KEYS[5])
if ARGV[1] == '1' then
  if currentCategories ~= ARGV[2] then return {'conflict', 'categories'} end
elseif currentCategories then
  return {'conflict', 'categories'}
end

if ARGV[5] == '1' then
  local currentStories = redis.call('GET', KEYS[6])
  if ARGV[3] == '1' then
    if currentStories ~= ARGV[4] then return {'conflict', 'stories'} end
  elseif currentStories then
    return {'conflict', 'stories'}
  end
end

-- Decode the prepared payload before writing anything.
local ok, payload = pcall(cjson.decode, ARGV[6])
if not ok or type(payload) ~= 'table' then
  return {'invalid_payload'}
end

local created = 0
local updated = 0
local attachmentWrites = {}
local attachmentIndexes = {}
local seenAttachmentIds = {}

-- Prepare attachment metadata updates and calculate import counts.
for _, challenge in ipairs(payload.challenges) do
  if redis.call('HEXISTS', KEYS[1], challenge.id) == 1 then
    updated = updated + 1
  else
    created = created + 1
  end

  local additions = challenge.attachments or {}
  if #additions > 0 then
    local itemKey = 'classic:' .. challenge.id
    local raw = redis.call('HGET', KEYS[7], itemKey)
    local existing = {}

    if raw then
      local decodedOk, decoded = pcall(cjson.decode, raw)
      if not decodedOk or type(decoded) ~= 'table' then
        return {'invalid_attachment_metadata', challenge.id}
      end

      local count = 0
      local maxIndex = 0
      for key, _ in pairs(decoded) do
        if type(key) ~= 'number' or key < 1 or key % 1 ~= 0 then
          return {'invalid_attachment_metadata', challenge.id}
        end
        count = count + 1
        if key > maxIndex then maxIndex = key end
      end

      if maxIndex ~= count then
        return {'invalid_attachment_metadata', challenge.id}
      end

      existing = decoded
    end

    local originalCount = #existing
    local added = 0

    for _, candidate in ipairs(additions) do
      local att = candidate.attachment
      local duplicate = false

      for _, stored in ipairs(existing) do
        if att.kind == 'link' then
          if stored.kind == 'link'
            and stored.url == att.url
            and stored.name == att.name then
            duplicate = true
            break
          end
        elseif stored.kind == 'upload' and stored.sha256 == att.sha256 then
          duplicate = true
          break
        end
      end

      if not duplicate then
        if #existing >= tonumber(ARGV[7]) then
          return {'attachment_limit', challenge.id, tostring(originalCount), tostring(#additions)}
        end

        if redis.call('HEXISTS', KEYS[8], candidate.id) == 1
          or seenAttachmentIds[candidate.id] then
          return {'attachment_id_conflict', candidate.id}
        end

        seenAttachmentIds[candidate.id] = true
        table.insert(existing, att)
        added = added + 1
        table.insert(attachmentIndexes, {candidate.id, itemKey})
      end
    end

    if added > 0 then
      table.insert(attachmentWrites, {itemKey, cjson.encode(existing)})
    end
  end
end

-- All expected refusals have now been checked. Begin mutations.
for _, challenge in ipairs(payload.challenges) do
  redis.call('HSET', KEYS[1], challenge.id, challenge.record)
  redis.call('HSET', KEYS[2], challenge.id, challenge.flag)
  redis.call('HSET', KEYS[3], challenge.id, challenge.flagNorm)

  local hints = challenge.hints or {}

  for level, hint in ipairs(hints) do
    local field = level == 1 and challenge.id or (challenge.id .. '#' .. level)

    redis.call('HSET', KEYS[4], field, hint.text)

    if hint.cost == nil or hint.cost == cjson.null then
      redis.call('HDEL', KEYS[9], field)
    else
      redis.call('HSET', KEYS[9], field, tostring(hint.cost))
    end
  end

  for level = #hints + 1, 10 do
    local field = level == 1 and challenge.id or (challenge.id .. '#' .. level)
    redis.call('HDEL', KEYS[4], field)
    redis.call('HDEL', KEYS[9], field)
  end
end

redis.call('SET', KEYS[5], payload.categories)

if ARGV[5] == '1' then
  redis.call('SET', KEYS[6], payload.stories)
end

for _, entry in ipairs(attachmentWrites) do
  redis.call('HSET', KEYS[7], entry[1], entry[2])
end

for _, entry in ipairs(attachmentIndexes) do
  redis.call('HSET', KEYS[8], entry[1], entry[2])
end

redis.call('INCR', KEYS[10])

return {'ok', tostring(created), tostring(updated)}
`;

export type ImportSummary = { created: number; updated: number; categories: number; stories?: number };

function normalizedUrl(raw: string): string {
  try {
    return new URL(raw.trim()).href;
  } catch {
    return raw;
  }
}

/**
 * Applies a pre-validated bundle to the Classic store.
 *
 * Challenges are upserted by ID; challenges absent from the bundle are
 * never deleted or modified.
 *
 * Categories are unioned case-insensitively. Existing order and spelling
 * are preserved, and new categories are appended in bundle order.
 *
 * Stories, when present, are merged by ID. Existing stories not mentioned
 * in the bundle are preserved.
 *
 * TypeScript prepares the merged data and attachment metadata. A single
 * Redis Lua EVAL performs the final concurrency checks and all challenge,
 * flag, hint, category, story, attachment metadata and attachment index
 * writes. Created/updated counts are calculated inside that EVAL.
 *
 * Redis Lua execution is isolated, but Redis does not roll back writes after
 * arbitrary runtime errors. Therefore all anticipated validation and
 * destination-type refusals must happen before the first mutation.
 */

export async function importBundle(bundle: ClassicBundle): Promise<ImportSummary> {
  const [categoriesRes, storiesRes] = await upstashPipeline([
    ["GET", CATEGORIES_KEY],
    ...(bundle.stories ? [["GET", CLASSIC_STORIES_KEY]] : []),
  ]);

  const failedRead = [categoriesRes, storiesRes].find((r) => r?.error);
  if (failedRead) throw new Error(`Upstash read failed before import: ${failedRead.error}`);

  let mergedStories: Story[] | null = null;
  if (bundle.stories) {
    const merged = parseStoredStories(storiesRes?.result);
    for (const st of bundle.stories) {
      const at = merged.findIndex((m) => m.id === st.id);
      if (at >= 0) merged[at] = st;
      else merged.push(st);
    }
    mergedStories = canonicalStories(merged);
  }

  let existingCategories: string[] = [];
  if (typeof categoriesRes.result === "string") {
    let parsed: unknown;

    try {
      parsed = JSON.parse(categoriesRes.result);
    } catch {
      throw new Error("Stored Classic categories are invalid JSON; refusing import");
    }

    if (!Array.isArray(parsed) || !parsed.every((v) => typeof v === "string")) {
      throw new Error("Stored Classic categories have an invalid shape; refusing import");
    }

    existingCategories = parsed;
  } else if (categoriesRes.result != null) {
    throw new Error("Stored Classic categories have an invalid Redis value; refusing import");
  }

  const unioned = [...existingCategories];
  const seen = new Set(existingCategories.map((name) => name.toLowerCase()));
  for (const name of bundle.categories) {
    const fold = name.toLowerCase();
    if (seen.has(fold)) continue;
    seen.add(fold);
    unioned.push(name);
  }

  if (unioned.length > CLASSIC_CATEGORIES_MAX) {
    throw new ClassicValidationError(
      "categories",
      `Import would result in ${unioned.length} categories; at most ${CLASSIC_CATEGORIES_MAX} are allowed`,
    );
  }

  const canon = new Map(unioned.map((name) => [name.toLowerCase(), name]));

  const challenges = bundle.challenges.map((c) => {
    const record: Challenge = {
      id: c.id,
      title: c.title.trim(),
      category: canon.get(c.category.toLowerCase()) ?? c.category,
      description: c.description,
      points: c.points,
      order: c.order,
      ...(c.caseSensitive ? { caseSensitive: true as const } : {}),
      ...(c.enabled === false ? { enabled: false } : {}),
      ...(typeof c.releaseAt === "string" ? { releaseAt: c.releaseAt } : {}),
    };

    const attachments = (c.attachments ?? []).map((meta) => {
      const id = newAttachmentId();
      const name = sanitizeFilename(meta.name);

      const attachment: Attachment = "url" in meta
        ? {
            id,
            kind: "link",
            name,
            url: normalizedUrl(meta.url),
          }
        : {
            id,
            kind: "upload",
            name,
            size: meta.size,
            sha256: meta.sha256,
            missing: true,
          };

      return { id, attachment };
    });

    return {
      id: c.id,
      record: serializeChallenge(record),
      flag: c.flag.trim(),
      flagNorm: flagComparisonForm(c.flag, record.caseSensitive),
      hints: c.hints ?? [],
      attachments,
    };
  });

  const payload = {
    challenges,
    categories: JSON.stringify(unioned),
    stories: mergedStories ? JSON.stringify(mergedStories) : "",
  };

  const categoriesRaw = typeof categoriesRes.result === "string"
    ? categoriesRes.result
    : "";
  const storiesRaw = typeof storiesRes?.result === "string"
    ? storiesRes.result
    : "";

  let verdict: unknown;
  try {
    verdict = await upstashEval(
      CLASSIC_IMPORT_LUA,
      [
        CHALLENGES_KEY,
        FLAG_KEY,
        FLAGNORM_KEY,
        HINTS_KEY,
        CATEGORIES_KEY,
        CLASSIC_STORIES_KEY,
        ATTACHMENTS_META_KEY,
        ATTACHMENTS_INDEX_KEY,
        HINT_COSTS_KEY,
        ANNOUNCE_RELEASE_REV_KEY,
      ],
      [
        typeof categoriesRes.result === "string" ? "1" : "0",
        categoriesRaw,
        typeof storiesRes?.result === "string" ? "1" : "0",
        storiesRaw,
        mergedStories ? "1" : "0",
        JSON.stringify(payload),
        String(ATTACHMENTS_PER_ITEM_MAX),
      ],
    );
  } catch (err) {
    throw new Error(`Upstash atomic import failed: ${errorLabel(err)}`);
  }

  const result = Array.isArray(verdict) ? verdict as unknown[] : [];
  const [status, first, second] = result;

  if (status === "conflict") {
    throw new ClassicImportConflictError();
  }
  if (status === "attachment_limit") {
    throw new ClassicValidationError(
      "attachments",
      `At most ${ATTACHMENTS_PER_ITEM_MAX} attachments per challenge — ${String(first)} has ${String(second)} and the bundle adds ${String(result[3])}`,
    );
  }
  if (status === "invalid_attachment_metadata") {
    throw new Error(`Invalid stored attachment metadata for challenge ${String(first)}`);
  }
  if (status === "attachment_id_conflict") {
    throw new Error("Attachment ID collision during import; try again");
  }
  if (status === "wrongtype") {
    throw new Error(`Classic import destination has an unexpected Redis key type (${String(first)})`);
  }
  if (status !== "ok") {
    throw new Error(`Atomic Classic import refused: ${String(status ?? "unknown result")}`);
  }

  return {
    created: Number(first),
    updated: Number(second),
    categories: bundle.categories.length,
    ...(bundle.stories ? { stories: bundle.stories.length } : {}),
  };
}

/** The current board, in the same shape `importBundle` accepts — so
 *  exporting then re-importing round-trips (every id already exists, so
 *  nothing is reported `created`), which is what makes an export usable as a
 *  backup. Reads the admin-gated challenge list (WITH each flag AS
 *  AUTHORED — never the normalized form) and the category list; every row
 *  comes back with its flag alongside the public fields, matching
 *  `ClassicBundleChallenge`. */
export async function exportBundle(): Promise<ClassicBundle> {
  const [rows, categories, stories, files] = await Promise.all([
    listChallengesForAdmin(),
    listCategories(),
    listStories(),
    listAllAttachments("classic"),
  ]);
  const ladderBundle = rows.some(({ hints }) => carriesLadder(hints));
  const challenges: ClassicBundleChallenge[] = rows.map(({ challenge, flag, hints }) => ({
    id: challenge.id,
    title: challenge.title,
    category: challenge.category,
    description: challenge.description,
    points: challenge.points,
    order: challenge.order,
    flag,
    // Emitted only when true, so a board with no case-sensitive challenge
    // exports byte-identically to one predating the field — an organizer
    // diffing two exports should see the change they made, not a field that
    // appeared on every row.
    ...(challenge.caseSensitive ? { caseSensitive: true as const } : {}),
    // Same only-when-set rule as caseSensitive: a hint-less board exports
    // without a hint field. A single rung at the event-wide price is written
    // as v4's `hint` string; only a real ladder needs v5's ordered `hints`.
    ...(hints.length === 0 ? {} : ladderBundle ? { hints } : { hint: hints[0].text }),
    // Visibility, only when it says something (v4): a backup restores a
    // hidden challenge hidden, never live.
    ...(challenge.enabled === false ? { enabled: false } : {}),
    ...(challenge.releaseAt ? { releaseAt: challenge.releaseAt } : {}),
    // Metadata only (the bytes ride the event archive, or a panel
    // export with "Include files"), and only when there is some — the same
    // byte-identical rule as hints.
    ...(files.get(challenge.id)?.length ? { attachments: files.get(challenge.id)!.map(attachmentMeta) } : {}),
  }));
  // A stored step can outlive its challenge (deleteChallenge updates the story
  // in a second call; read paths already drop such a step via storyPositions).
  // parseBundle refuses a step not in the file, so an export that kept one
  // would be a backup that does not restore — prune to the exported ids.
  const exported = new Set(challenges.map((c) => c.id));
  const kept = stories.map((st) => ({ ...st, steps: st.steps.filter((step) => exported.has(step)) }));
  return {
    version: bundleVersionFor(
      false,
      challenges.some(carriesVisibility),
      ladderBundle,
    ),
    categories,
    challenges,
    stories: kept,
  };
}

/** Removes a challenge and both of its flag rows together — nothing else.
 *
 *  Scope, stated plainly because it is easy to assume otherwise: this retires
 *  the challenge (contestants stop seeing it, and it cannot be
 *  submitted against — SUBMIT_SCRIPT's step 1 returns `missing` without the
 *  `flagnorm` row), but it deliberately does NOT touch contestant history.
 *  `ctf:classic:solves:<playerId>` / `ctf:classic:attempts:<playerId>` rows for the
 *  deleted id stay put, and the aggregate counters are not decremented — so
 *  points already banked for this challenge REMAIN on the leaderboard.
 *  Clearing banked points is the master reset's job (admin-store's
 *  `resetEvent`).
 *
 *  That's a deliberate contract, mirroring `deleteQuestion`: cascading a
 *  delete across every per-player hash plus aggregate decrements is a fan-out
 *  destructive write with no atomic story and no undo, and retiring a
 *  challenge is a far more common need than un-awarding points for it.
 *  Because the aggregates outlive the challenge, a login can hold more solves
 *  than the challenge list has entries — the leaderboard overlay clamps the
 *  "solved / total" denominator for exactly that reason. */
export async function deleteChallenge(id: string): Promise<void> {
  if (!CLASSIC_ID_RE.test(id)) throw new ClassicValidationError("id", `Invalid challenge id: ${id}`);
  const hintDeletes: (string | number)[][] = [];
  for (let level = 1; level <= HINT_LEVELS_MAX; level += 1) {
    const field = hintField(id, level);
    hintDeletes.push(["HDEL", HINTS_KEY, field], ["HDEL", HINT_COSTS_KEY, field]);
  }
  const results = await upstashPipeline([
    ["HDEL", CHALLENGES_KEY, id],
    ["HDEL", FLAG_KEY, id],
    ["HDEL", FLAGNORM_KEY, id],
    ...hintDeletes,
    ["INCR", ANNOUNCE_RELEASE_REV_KEY],
  ]);
  const failed = results.find((r) => r.error);
  if (failed) throw new Error(`Upstash HDEL failed: ${failed.error}`);
  // A deleted step leaves its story: the story shrinks, and the next
  // step's prerequisite becomes the one before it — solves are kept, as above.
  const stories = await listStories();
  if (stories.some((st) => st.steps.includes(id))) {
    await setStories(stories.map((st) => ({ ...st, steps: st.steps.filter((step) => step !== id) })));
  }
  // Its files go with it. The download route already 404s them once
  // the challenge is gone; this frees their bytes from the event cap.
  await deleteItemAttachments("classic", id);
}

/** Deletes ONLY the content keys — challenges, both flag hashes, categories,
 *  and hints — never the run-state keys (points, solved, solvecount,
 *  solves:&lt;login&gt;, attempts:&lt;login&gt;).
 *
 *  For a replace-all import: the caller wipes the board clean before writing
 *  a fresh bundle over it, so a challenge dropped from the new bundle doesn't
 *  linger from the old one. Contestant history and aggregates are
 *  deliberately untouched, mirroring `deleteChallenge`'s contract — that is
 *  the master reset's job (admin-store's `resetEvent`), not this one's. */
export async function clearChallenges(): Promise<void> {
  const results = await upstashPipeline([
    ["DEL", CHALLENGES_KEY],
    ["DEL", FLAG_KEY],
    ["DEL", FLAGNORM_KEY],
    ["DEL", CATEGORIES_KEY],
    ["DEL", CLASSIC_STORIES_KEY],
    ["DEL", HINTS_KEY],
    ["DEL", HINT_COSTS_KEY],
    ["INCR", ANNOUNCE_RELEASE_REV_KEY],
  ]);
  // This runs on the destructive replace-all path (event-store's
  // importEventBundle) — a silently-swallowed per-command error here would
  // leave stale content behind while the caller believes the board is clean.
  // Same discipline as deleteChallenge above: surface it instead.
  const failed = results.find((r) => r.error);
  if (failed) throw new Error(`Upstash DEL failed: ${failed.error}`);
  // Attachments are classic content too — classic is their only
  // adopter today, so a clean board clears every one.
  await clearAllAttachments();
}

type Solve = { points: number; at: string };
type Attempt = { attempts: number; lastAt: string };

function extractSolve(v: Record<string, unknown>): Solve | null {
  if (typeof v.points !== "number" || typeof v.at !== "string") return null;
  return { points: v.points, at: v.at };
}

function extractAttempt(v: Record<string, unknown>): Attempt | null {
  if (typeof v.attempts !== "number" || typeof v.lastAt !== "string") return null;
  return { attempts: v.attempts, lastAt: v.lastAt };
}

// `parseJsonValue` / `parseHashEntries` / `parseCounterHash` come from
// lib/redis-decode.ts — the one copy quiz and classic share (#504 M13).

export type ViewerClassic = {
  /** Solves only, keyed by challenge id. Points are what the challenge was
   *  worth AT SOLVE TIME, not what it is worth now. */
  solved: Record<string, Solve>;
  /** Every attempt (right or wrong), keyed by challenge id — mirrors
   *  `ViewerQuiz.attempts`. The `/flags` board needs this to derive a
   *  per-challenge cooldown status server-side (same reasoning as quiz's
   *  `deriveStatus`): `classicCooldownSec` can be configured up to an hour,
   *  and without a server-rendered cooldown a contestant would stare at an
   *  enabled submit control that always 403s until they tried it. */
  attempts: Record<string, Attempt>;
};

/** A single caller's classic progress: which challenges they have solved, for
 *  how many points each, and every attempt made (right or wrong) — the latter
 *  is what lets a caller derive a cooldown without an extra round trip.
 *
 *  ONE pipeline call, two HGETALLs against that login's own solve and attempt
 *  hashes — neither flag hash is touched, additive over the original
 *  solve-only shape. */
export async function getViewerClassic(login: string): Promise<ViewerClassic> {
  const [solvesRes, attemptsRes] = await upstashPipeline([
    ["HGETALL", solvesKey(login)],
    ["HGETALL", attemptsKey(login)],
  ]);
  // `upstashPipeline` reports a per-command failure as a VALUE rather than a
  // throw; folding it as empty data would tell the board the contestant has no
  // solves or attempts, including no cooldown.
  const failed = [solvesRes, attemptsRes].find((res) => res.error);
  if (failed) throw new Error(`classic viewer read failed: ${failed.error}`);
  return {
    solved: parseHashEntries(solvesRes.result, extractSolve),
    attempts: parseHashEntries(attemptsRes.result, extractAttempt),
  };
}

/** How many DISTINCT logins have solved each challenge, keyed by challenge id
 *  — the "N solves" figure the board shows. One HGETALL, maintained
 *  atomically by SUBMIT_SCRIPT.
 *
 *  Distinct by construction, not by care: the script's already-solved guard
 *  runs before any write, so a login that resubmits a flag it already holds
 *  returns `already` without ever reaching the increment. */
export async function getSolveCounts(): Promise<Map<string, number>> {
  const [res] = await upstashPipeline([["HGETALL", SOLVECOUNT_KEY]]);
  if (res.error) throw new Error(`Upstash HGETALL failed (classic solvecount): ${res.error}`);
  return parseCounterHash(res.result);
}

/** One login's (or one team's) classic aggregate, as consumed by the
 *  leaderboard overlay. */
/** `itemIds` is present only on the TEAM path, whose fold already dedupes by
 *  item id — the aggregate per-player path has running counters with no memory
 *  of which items produced them. Where it is present a caller can union it
 *  with the live catalogue for a denominator that survives an organizer
 *  deleting a solved item; where it is absent the caller clamps. */
export type ClassicTotal = { points: number; solved: number; lastAt: string | null; itemIds?: string[]; itemPoints?: Record<string, number> };

/** Per-login classic totals for every login that has solved at least one
 *  challenge — three HGETALLs in one pipeline (`ctf:classic:points`,
 *  `ctf:classic:solved`, `ctf:classic:lastAt`), maintained atomically by
 *  SUBMIT_SCRIPT alongside the per-player solve row. The cost does not grow
 *  with the board.
 *
 *  `lastAt` is the login's latest award time, the leaderboard's
 *  "whoever got there first" tiebreak. It is null for a login that last
 *  scored before the time was recorded, and for everyone when that read
 *  fails (`readLastAt` fails open: the points stand). */
export async function getClassicTotals(): Promise<Map<string, ClassicTotal>> {
  const [pointsRes, solvedRes, lastAtRes] = await upstashPipeline([
    ["HGETALL", POINTS_KEY],
    ["HGETALL", SOLVED_KEY],
    ["HGETALL", LAST_AT_KEY],
  ]);
  // An errored counter read is not "nobody has points": throw, so the
  // leaderboard's own handling applies (it logs and leaves the module off the
  // board) instead of every row silently losing these points.
  const failed = pointsRes.error ?? solvedRes.error;
  if (failed !== undefined) throw new Error(`classic totals read failed: ${failed}`);
  const points = parseCounterHash(pointsRes.result);
  const solved = parseCounterHash(solvedRes.result);
  const lastAt = readLastAt(lastAtRes, "classic");

  const totals = new Map<string, ClassicTotal>();
  for (const login of new Set([...points.keys(), ...solved.keys()])) {
    totals.set(login, { points: points.get(login) ?? 0, solved: solved.get(login) ?? 0, lastAt: lastAt.get(login) ?? null });
  }
  return totals;
}

/** A TEAM's classic total is the UNION of challenges its members solved, never
 *  the sum of member aggregates — summing would double count any challenge two
 *  teammates both solved. The aggregates can't serve a team: they're running
 *  totals with no memory of WHICH challenges contributed, so there is no way
 *  to dedupe from them. Instead this reads each member's
 *  `ctf:classic:solves:<playerId>` hash directly and dedupes by challenge id,
 *  keeping the EARLIEST solve's stored points for any challenge two or more
 *  members hold (a later solve by a teammate — or a since-changed price
 *  recorded on someone else's row — never changes what the team already
 *  earned).
 *
 *  Exactly ONE `upstashPipeline` round trip for the whole board: one team's
 *  members per entry in `teams`, one `ClassicTotal` per entry out, in the same
 *  order. `/leaderboard` is dynamic and fetched `no-store`, so a per-team form
 *  would cost a 25-team event 25 REST calls on every single page view. A login
 *  on two teams is fetched ONCE and its reply reused for both, so the pipeline
 *  carries one HGETALL per DISTINCT member. */
export async function getTeamClassicTotalsBatch(
  teams: readonly (readonly string[])[],
  requireComplete = false,
): Promise<ClassicTotal[]> {
  const indexByLogin = new Map<string, number>();
  for (const members of teams) {
    for (const login of members) {
      if (!indexByLogin.has(login)) indexByLogin.set(login, indexByLogin.size);
    }
  }
  const logins = [...indexByLogin.keys()];
  if (logins.length === 0) return teams.map(() => ({ points: 0, solved: 0, lastAt: null, itemIds: [] }));

  const results = await upstashPipeline(logins.map((login) => ["HGETALL", solvesKey(login)]));
  // A per-command failure arrives as a VALUE, not a throw (AGENTS.md), so an
  // unchecked `.result` would fold the failed member as having solved
  // nothing: partial solve data is a misleading total, never a smaller true
  // one. Fail closed, like `getClassicTotals` for the aggregate hashes.
  const failed = results.find((r) => r?.error);
  if (failed) throw new Error(`classic team solves read failed: ${failed.error}`);
  if (requireComplete && !hasCompleteTeamScores(results, logins.length)) {
    throw new Error("Incomplete Jeopardy team scores");
  }
  return teams.map((members) => foldTeamSolves(members.map((login) => results[indexByLogin.get(login) ?? -1])));
}

/** The union-by-challenge fold. Keeps the EARLIEST solve for any challenge
 *  more than one member holds.
 *
 *  The rule itself lives in `leaderboard/team-fold.ts` and is shared verbatim
 *  with quiz-store's team fold — see the note there. All this wrapper does is
 *  rename the shared `completed` to classic's own noun. */
function foldTeamSolves(memberReplies: ({ result?: unknown; error?: string } | undefined)[]): ClassicTotal {
  const { points, completed, lastAt, itemIds, itemPoints } = foldTeamItems(memberReplies);
  return { points, solved: completed, lastAt, itemIds, itemPoints };
}

type ResolvedAdminSettings = Awaited<ReturnType<typeof getAdminSettings>>;

type ClassicGate =
  | { allowed: true }
  | { allowed: false; reason: "paused" | "ended" | "solved" | "cooldown" | "unavailable"; retryAt?: string };

/** The submission gate, checked in this order (each short-circuits the rest):
 *    1. scoring paused, or outside the scheduled scoring window (`ended`
 *       once the scheduled end has passed, #567)
 *    2. `login` has already solved this challenge
 *    3. `login` is still inside the cooldown since its last submission
 *
 *  `retryAt` is DERIVED from `lastAt + the CURRENT cooldown setting` on every
 *  call, never stored — so lowering the cooldown mid-event lifts a lock
 *  immediately instead of leaving it stale until some persisted unlock time
 *  catches up.
 *
 *  Two different failure directions, on purpose:
 *
 *  - The pause/schedule check fails OPEN. `settings` is `null` when the
 *    settings read itself failed, and a null reads as "not paused": a Redis
 *    blip must never silently drop a live submission. This mirrors the
 *    manual-freeze fail-open the scorer and sync poller implement.
 *  - The solve/attempt lookup fails CLOSED, with its OWN distinct reason,
 *    "unavailable" — deliberately NOT "cooldown" and never a claim about
 *    spent attempts. Misreporting an unverifiable lookup as a fact about a
 *    contestant's own attempts turns a transient blip into a support argument
 *    about a number nobody can check.
 *
 *  IMPORTANT: this is a cheap, NON-ATOMIC pre-check. It reads solves/attempts
 *  over its own separate round trip, so two concurrent submissions can both
 *  observe "not cooling" before either writes. SUBMIT_SCRIPT re-checks both
 *  the already-solved guard and the cooldown against state read fresh at
 *  script-execution time, and is what actually enforces them. */
async function evaluateGate(
  settings: ResolvedAdminSettings | null,
  login: string,
  challengeId: string,
  cooldownSec: number,
  dryRun = false,
): Promise<ClassicGate> {
  // A dry run (admin preview) happens exactly while scoring is closed —
  // before launch — so the pause is what is being previewed, not a refusal.
  // `scoringClosure` (#567) is `effectivePaused` with the WHY kept: a passed
  // scheduled end answers `ended`, every other closure `paused`.
  if (!dryRun && settings) {
    const closure = scoringClosure(Date.now(), settings.paused, settings.scoringStartsAt, settings.scoringEndsAt);
    if (closure) return { allowed: false, reason: closure };
  }

  let solve: Solve | null;
  let attempt: Attempt | null;
  try {
    const [solveRes, attemptRes] = await upstashPipeline([
      ["HGET", solvesKey(login), challengeId],
      ["HGET", attemptsKey(login), challengeId],
    ]);
    if (solveRes.error) throw new Error(solveRes.error);
    if (attemptRes.error) throw new Error(attemptRes.error);
    solve = parseJsonValue(solveRes.result, extractSolve);
    attempt = parseJsonValue(attemptRes.result, extractAttempt);
  } catch (err) {
    console.error("classic gate: solve/attempt lookup failed:", errorLabel(err));
    return { allowed: false, reason: "unavailable" };
  }

  if (solve) return { allowed: false, reason: "solved" };

  // Nothing a dry run does is recorded, so there is nothing for it to cool.
  if (!dryRun && cooldownSec > 0 && attempt) {
    const lastMs = Date.parse(attempt.lastAt);
    if (Number.isFinite(lastMs)) {
      const retryAtMs = lastMs + cooldownSec * 1000;
      if (Date.now() < retryAtMs) {
        return { allowed: false, reason: "cooldown", retryAt: new Date(retryAtMs).toISOString() };
      }
    }
  }

  return { allowed: true };
}

// Grades one flag submission and records everything it changes atomically.
//
// This script — NOT the JS pre-check — is the authority on the cooldown. The
// pre-check reads over its own separate round trip, so two concurrent
// submissions can both observe "not cooling" before either writes. Redis runs
// one script to completion before starting the next, so each submission here
// sees every effect of every submission that finished before it.
//
//   0. A hidden challenge (the record's `enabled`) -> {'missing'}, before
//      anything else is read or written.
//   1. HGET the normalized flag. Missing -> {'missing'} (bad/deleted id).
//   2. HEXISTS the solve row BEFORE any write -> {'already'}, nothing touched.
//      This guard is also what makes KEYS[6] (solvecount) distinct-by-
//      construction: a login can never increment it twice.
//   3. Read {attempts,lastAtMs} and re-check the cooldown WITHOUT WRITING.
//      The cooldown comes in as ARGV (the CURRENT admin setting, resolved by
//      the caller on every call — never a stored cutoff) and is combined with
//      the attempts row the script reads at execution time, never a value the
//      caller read earlier and handed in, which is what would let a race
//      bypass it.
//   4. Only past the check: spend an attempt (right or wrong).
//   5. Compare whole values with `==`. A flag routinely contains braces,
//      quotes and backslashes, so it is never pattern-matched out of a JSON
//      blob the way quiz's points are — the value IS the whole hash field.
//      And it is compared against ARGV[2], which the CALLER normalized with
//      the same `normalizeFlag` that produced the stored value. Nothing here
//      lowercases anything: Lua's `string.lower` is ASCII-only and would
//      disagree with the JS recipe on any non-ASCII flag, producing a
//      challenge nobody can solve.
//   6. Equal: read points, write the solve row, bump the three counters.
//
// DRY RUN (ARGV[8] == "1", admin preview): steps 1-2 and 5 run as
// normal; the cooldown refusal (3) is skipped and NOTHING is written — no
// attempts row (4), no solve or counters (6). The verdict comes back with a
// trailing 'dry' so the caller can never mistake it for a banked solve.
//
// The points match is anchored with a trailing [,}] so it can only match a
// complete "points":<int> pair, not a digit run appearing earlier in the blob.
export const SUBMIT_SCRIPT = `
local dry = ARGV[8] == '1'
${CLASSIC_HIDDEN_LUA}
-- VISIBILITY: a hidden challenge does not exist for a contestant. Decided
-- here, from the record this script reads, before the already-solved guard
-- (a solver of a withdrawn challenge is refused like anyone else) and before
-- any read of the flag or any write. Answered exactly like an unknown id. A
-- dry-run preview skips it, so an organizer can test a hidden challenge.
local cRaw = redis.call('HGET', KEYS[4], ARGV[1])
if not dry and classicHidden(cRaw) then return {'missing'} end
if redis.call('HEXISTS', KEYS[2], ARGV[1]) == 1 then return {'already'} end
-- STORY LOCK (#463): ARGV[9] names this step's prerequisite ("" when the
-- challenge is not a later story step). It is open only if some TEAMMATE
-- holds it, and made that solve while on this team (#602): KEYS[10..] are
-- (solves hash, user record) pairs, ARGV[10] the viewer's team slug. See
-- storyLockLua in classic-team.ts. (KEYS[8] is the lastAt hash, #522; KEYS[9]
-- is the first-solver hash: never part of this loop.)
-- Checked FIRST, before the flag hash is read and before any read or write
-- of attempts: a locked step touches no secret, spends no attempt and cannot
-- be used to test a flag. The store reports it exactly like an unknown
-- challenge (no oracle). A dry-run preview skips it.
if not dry and ARGV[9] and ARGV[9] ~= '' then
${storyLockLua(10, 9, 10)}
  if not open then return {'locked'} end
end
local target = redis.call('HGET', KEYS[3], ARGV[1])
if not target then return {'missing'} end

local cooldownMs = tonumber(ARGV[5])
local nowMs = tonumber(ARGV[6])

-- The shared attempt-row read (#504 M13) — attempts, lastAtMs and firstAt —
-- declared here as ATTEMPT_ROW_LUA, so quiz's script reads the same
-- three fields out of the same row shape.
${ATTEMPT_ROW_LUA}

if not dry and cooldownMs > 0 and lastAtMs and nowMs < (lastAtMs + cooldownMs) then
  return {'cooldown', tostring(lastAtMs + cooldownMs)}
end

attempts = attempts + 1
if not firstAt then firstAt = ARGV[3] end
if not dry then
  redis.call('HSET', KEYS[1], ARGV[1], '{"attempts":' .. attempts .. ',"firstAt":"' .. firstAt .. '","lastAt":"' .. ARGV[3] .. '","lastAtMs":' .. ARGV[6] .. '}')
end

-- The record (read at the top, for visibility) decides WHICH submitted form
-- to compare (issue #193) as well as what the solve is worth. Lua still
-- performs no case handling of its own: both forms arrive already normalized
-- from JS, and this only chooses between them.
local points = 0
local caseSensitive = false
if cRaw then
  local found = string.match(cRaw, '"points":(%-?%d+)[,}]')
  if found then points = tonumber(found) end
  -- Absent means false: the field is only written when true, so every
  -- challenge authored before this existed keeps the forgiving comparison.
  if string.match(cRaw, '"caseSensitive":true[,}]') then caseSensitive = true end
end

local submitted = ARGV[2]
if caseSensitive then submitted = ARGV[7] end

if target ~= submitted then
  if dry then return {'incorrect', '0', 'dry'} end
  return {'incorrect', tostring(attempts)}
end
if dry then return {'correct', tostring(points), 'dry'} end
redis.call('HSET', KEYS[2], ARGV[1], '{"points":' .. points .. ',"at":"' .. ARGV[3] .. '"}')
redis.call('HINCRBY', KEYS[5], ARGV[4], points)
redis.call('HINCRBY', KEYS[7], ARGV[4], 1)
redis.call('HINCRBY', KEYS[6], ARGV[1], 1)
-- Keep the LATEST award time (#522). The time is taken before this script
-- runs, so two awards can arrive out of order; toISOString values compare
-- correctly as strings. A stored value that is not an ISO time is replaced.
local prevAt = redis.call('HGET', KEYS[8], ARGV[4])
if not prevAt or not string.match(prevAt, '^%d%d%d%d%-%d%d%-%d%dT') or prevAt < ARGV[3] then
  redis.call('HSET', KEYS[8], ARGV[4], ARGV[3])
end
-- Name the first SOLVER in the same atomic award that banks the solve. The
-- announcer reads this record instead of racing its own claim, so a later
-- notification can never hand first blood to a slower solver.
redis.call('HSETNX', KEYS[9], ARGV[11], cjson.encode({playerId = ARGV[4], at = ARGV[3]}))
return {'correct', tostring(points)}`;

export type SubmitResult =
  // `already` marks the idempotent re-submission of a flag this login had
  // ALREADY banked (SUBMIT_SCRIPT's step-2 guard). It is still a correct flag,
  // but `points` is 0 because this call awarded nothing further — NOT because
  // the challenge is worth nothing. Callers must render the two apart.
  // `dryRun` marks an admin-preview grade: the script compared and
  // wrote NOTHING, so `points` is what the flag is worth, not what was banked.
  | { ok: true; correct: true; points: number; already?: boolean; dryRun?: true }
  | { ok: true; correct: false; dryRun?: true }
  | { ok: false; reason: "paused" | "ended" | "solved" | "cooldown" | "locked"; retryAt?: string }
  // The gate's lookup itself failed (fail-closed), the submission was
  // malformed / named an unknown challenge, or the script blew up. Kept
  // distinct from the gate reasons above so a caller-facing message can say
  // the check couldn't be completed instead of stating a fact about the
  // contestant that was never established.
  | { ok: false; reason: "unavailable" | "invalid" | "error" };

/** Grades `flag` against `challengeId` for `login`, and on success records the
 *  solve, the running totals and the challenge's solve count — all in one
 *  atomic script.
 *
 *  The gate is checked BEFORE the script runs — a refused submission must
 *  never reach Redis's scoring path — but it is only a cheap pre-check;
 *  SUBMIT_SCRIPT re-checks the already-solved guard and the cooldown
 *  authoritatively (see its comment) using the CURRENT admin settings resolved
 *  by THIS call, so a race that slips past the pre-check is still caught,
 *  atomically, by the script.
 *
 *  Both sides of the comparison are normalized by `normalizeFlag` in JS: the
 *  authoring side when `upsertChallenge` writes `ctf:classic:flagnorm`, and
 *  this side before the value is ever handed to the script. That agreement is
 *  the whole design — see SUBMIT_SCRIPT step 5.
 *
 *  This function never returns the flag itself, only whether the submission
 *  was right. */
export async function submitFlag(
  login: string,
  challengeId: string,
  flag: string,
  opts: { dryRun?: boolean } = {},
): Promise<SubmitResult> {
  const dryRun = opts.dryRun === true;
  if (!CLASSIC_ID_RE.test(challengeId)) return { ok: false, reason: "invalid" };
  if (typeof flag !== "string" || !flag.trim()) return { ok: false, reason: "invalid" };

  // Fails OPEN: if the settings read blows up we treat scoring as live rather
  // than dropping a submission a contestant is entitled to make. The cooldown
  // then falls back to the module default, which the script still enforces.
  let settings: ResolvedAdminSettings | null = null;
  try {
    settings = await getAdminSettings();
  } catch (err) {
    console.error("classic: admin settings read failed, treating scoring as live:", errorLabel(err));
  }
  const cooldownSec = settings?.classicCooldownSec ?? CLASSIC_COOLDOWN_SEC;

  const gate = await evaluateGate(settings, login, challengeId, cooldownSec, dryRun);

  // STORY LOCK: a later story step names its prerequisite, and the
  // script checks it against every teammate's solves hash. Resolved here and
  // enforced THERE (the script is the authority). A stories or team read that
  // fails is `unavailable` — closed, never "no lock".
  //
  // The same read tells whether the challenge is HIDDEN. The chain is built
  // over the visible challenges, so a hidden step is skipped like a deleted
  // one and the step after it waits on the one before; the challenge itself
  // is kept in the set so its own prerequisite is known if the script finds
  // it released.
  let prereq = "";
  let lockKeys: string[] = [];
  let lockTeam = "";
  let hidden = false;
  if (gate.allowed || gate.reason === "cooldown" || gate.reason === "solved") {
    try {
      const [stories, records] = await Promise.all([listStories(), readChallengeRecords()]);
      const nowMs = Date.now();
      const record = records.find((c) => c.id === challengeId);
      // A preview grades a hidden challenge (the script skips the check too).
      hidden = !dryRun && record !== undefined && !isChallengeVisible(record, nowMs);
      const visible = new Set(records.filter((c) => isChallengeVisible(c, nowMs)).map((c) => c.id));
      if (record) visible.add(challengeId);
      const pos = storyPositions(stories, visible).get(challengeId);
      if (pos?.prereq) {
        prereq = pos.prereq;
        ({ keys: lockKeys, team: lockTeam } = await teamLockKeys(login));
      }
    } catch (err) {
      console.error("classic: story lock lookup failed (failing closed):", errorLabel(err));
      return { ok: false, reason: "unavailable" };
    }
  }

  // A later story step's cooldown is left to the script: it
  // checks the lock BEFORE the cooldown, so a locked step is answered like an
  // unknown challenge — never with a cooldown an unknown id cannot have. The
  // script still enforces the cooldown on an open step.
  //
  // A hidden challenge's "solved" and "cooldown" are left to the script for
  // the same reason: either would confirm it exists. The script answers it
  // like an unknown id, unless Redis's clock finds it visible after all, in
  // which case it gives the real verdict.
  const deferred = !gate.allowed && (gate.reason === "cooldown" || gate.reason === "solved") && (hidden || (gate.reason === "cooldown" && prereq !== ""));
  if (!gate.allowed && !deferred) {
    // Kept as its own branch (not folded into the passthrough below) so its
    // caller-facing shape can never accidentally pick up a retryAt the lookup
    // never actually established.
    if (gate.reason === "unavailable") return { ok: false, reason: "unavailable" };
    return gate.retryAt
      ? { ok: false, reason: gate.reason, retryAt: gate.retryAt }
      : { ok: false, reason: gate.reason };
  }

  const now = new Date();
  const nowIso = now.toISOString();
  // A duration in ms, recomputed from the SAME settings the pre-check used —
  // never a stored cutoff. The script combines it with the attempts row IT
  // reads at execution time.
  const cooldownMs = cooldownSec * 1000;

  let verdict: unknown;
  try {
    verdict = await upstashEval(
      SUBMIT_SCRIPT,
      [
        attemptsKey(login), // KEYS[1]
        solvesKey(login), // KEYS[2]
        FLAGNORM_KEY, // KEYS[3] — the normalized flag; ctf:classic:flag is
        //                          never handed to the script at all
        CHALLENGES_KEY, // KEYS[4]
        POINTS_KEY, // KEYS[5]
        SOLVECOUNT_KEY, // KEYS[6]
        SOLVED_KEY, // KEYS[7]
        LAST_AT_KEY, // KEYS[8] — login -> latest award time
        ANNOUNCE_FIRST_KEY, // KEYS[9] — first-solver record for the announcer
        ...lockKeys, // KEYS[10..] — (solves hash, user record) per teammate, for the story lock
      ],
      // BOTH comparison forms go in, and the script picks. Normalizing on this
      // side is non-negotiable (Lua's string.lower is ASCII-only — see the
      // module header), but which form applies is a per-challenge fact the
      // script is already holding when it decides. Sending both costs one
      // short string and saves a round trip to read the mode first.
      [
        challengeId,
        normalizeFlag(flag), // ARGV[2] — case-insensitive form (the default)
        nowIso,
        login,
        cooldownMs,
        now.getTime(),
        caseSensitiveFlagForm(flag), // ARGV[7] — case preserved
        dryRun ? "1" : "0", // ARGV[8] — dry run: grade, write nothing
        prereq, // ARGV[9] — story prerequisite, "" when none
        lockTeam, // ARGV[10] — the viewer's team slug, "" for a team of one
        `classic:${challengeId}`, // ARGV[11] — first-solver ledger field
      ],
    );
  } catch (err) {
    console.error("Classic grading failed:", errorLabel(err));
    return { ok: false, reason: "error" };
  }

  const [status, value, marker] = Array.isArray(verdict) ? (verdict as unknown[]) : [];
  if (status === "missing") return { ok: false, reason: "invalid" };
  // A locked story step: answered EXACTLY like an unknown challenge —
  // a distinct refusal would confirm that a guessed id is a hidden step
  // (secrecy boundary). Never a wrong answer either.
  if (status === "locked") return { ok: false, reason: "invalid" };
  // A dry verdict carries a trailing 'dry' from the script itself, so a
  // preview result can never be read as a banked solve.
  if (marker === "dry") {
    if (status === "correct") return { ok: true, correct: true, points: Number(value) || 0, dryRun: true };
    if (status === "incorrect") return { ok: true, correct: false, dryRun: true };
    return { ok: false, reason: "error" };
  }
  if (status === "cooldown") {
    const retryAtMs = Number(value);
    return { ok: false, reason: "cooldown", retryAt: new Date(retryAtMs).toISOString() };
  }
  if (status === "incorrect") return { ok: true, correct: false };
  // Raced a prior correct submission past the gate's own read — already
  // banked, so this call awards nothing further, but it IS a correct flag.
  if (status === "already") return { ok: true, correct: true, points: 0, already: true };
  if (status === "correct") return { ok: true, correct: true, points: Number(value) || 0 };
  return { ok: false, reason: "error" };
}

// ---------------------------------------------------------------------------
// Stories — ordered chains of challenges a team unlocks step by step.
// Stored like the category list: one JSON value. The lock itself is derived
// (lib/story-lock.ts), never stored.

export { CLASSIC_STORIES_MAX, CLASSIC_STORY_STEPS_MAX, CLASSIC_STORY_TITLE_MAX, CLASSIC_STORY_INTRO_MAX };
const STORY_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function parseStoredStories(raw: unknown): Story[] {
  if (raw === null || raw === undefined) return [];
  if (typeof raw !== "string") throw new Error("stories: stored value is not a string");
  const parsed = JSON.parse(raw) as unknown; // a corrupt value THROWS
  if (!Array.isArray(parsed)) throw new Error("stories: stored value is not a list");
  return parsed.map((v) => {
    const o = v as Partial<Story>;
    if (typeof o?.id !== "string" || typeof o.title !== "string" || !Array.isArray(o.steps)) {
      throw new Error("stories: a stored story is malformed");
    }
    return {
      id: o.id,
      title: o.title,
      intro: typeof o.intro === "string" ? o.intro : "",
      steps: o.steps.filter((s): s is string => typeof s === "string"),
    };
  });
}

/** Every story, in organizer order. THROWS on a read error or a corrupt
 *  value — unlike `listCategories`, which reads a corrupt value as "none":
 *  "no stories"
 *  would open every story step, so the caller's fail-CLOSED direction must
 *  apply instead (a page errors, a grade answers `unavailable`). */
export async function listStories(): Promise<Story[]> {
  const [res] = await upstashPipeline([["GET", CLASSIC_STORIES_KEY]]);
  if (res.error) throw new Error(`Upstash GET failed: ${res.error}`);
  return parseStoredStories(res.result);
}

/** Replaces the whole story list, after validating it: unique story ids, a
 *  non-empty title, a challenge in at most one story and at most once. Step
 *  ids are checked for shape here and for existence by the authoring route.
 *  Returns what was stored. */
export async function setStories(stories: Story[]): Promise<Story[]> {
  const canonical = canonicalStories(stories);
  const [res] = await upstashPipeline([["SET", CLASSIC_STORIES_KEY, JSON.stringify(canonical)]]);
  if (res.error) throw new Error(`Upstash SET failed: ${res.error}`);
  return canonical;
}

/** `setStories`'s validation, pure, so `importBundle` can run it on the
 *  merged list before its write pipeline. THROWS `ClassicValidationError`. */
function canonicalStories(stories: Story[]): Story[] {
  if (!Array.isArray(stories)) throw new ClassicValidationError("stories", "stories must be an array");
  if (stories.length > CLASSIC_STORIES_MAX) {
    throw new ClassicValidationError("stories", `At most ${CLASSIC_STORIES_MAX} stories are allowed`);
  }
  const storyIds = new Set<string>();
  const stepOwner = new Map<string, string>();
  const canonical: Story[] = [];
  for (const st of stories) {
    const id = typeof st?.id === "string" ? st.id.trim() : "";
    if (!STORY_ID_RE.test(id)) throw new ClassicValidationError("stories", `Invalid story id: ${JSON.stringify(st?.id)}`);
    if (storyIds.has(id)) throw new ClassicValidationError("stories", `Story ids must be unique: ${id}`);
    storyIds.add(id);
    const title = typeof st.title === "string" ? st.title.trim() : "";
    if (!title || title.length > CLASSIC_STORY_TITLE_MAX) {
      throw new ClassicValidationError("stories", `Story ${id} needs a title of at most ${CLASSIC_STORY_TITLE_MAX} characters`);
    }
    const intro = typeof st.intro === "string" ? st.intro.trim() : "";
    if (intro.length > CLASSIC_STORY_INTRO_MAX) {
      throw new ClassicValidationError("stories", `Story ${id}'s intro must be at most ${CLASSIC_STORY_INTRO_MAX} characters`);
    }
    if (!Array.isArray(st.steps) || st.steps.length > CLASSIC_STORY_STEPS_MAX) {
      throw new ClassicValidationError("stories", `Story ${id} must have at most ${CLASSIC_STORY_STEPS_MAX} steps`);
    }
    const seen = new Set<string>();
    for (const step of st.steps) {
      if (typeof step !== "string" || !CLASSIC_ID_RE.test(step)) {
        throw new ClassicValidationError("stories", `Story ${id} has an invalid step id: ${JSON.stringify(step)}`);
      }
      if (seen.has(step)) throw new ClassicValidationError("stories", `Story ${id} lists ${step} twice`);
      seen.add(step);
      const owner = stepOwner.get(step);
      if (owner) throw new ClassicValidationError("stories", `${step} is in two stories (${owner}, ${id}) — a challenge belongs to one story`);
      stepOwner.set(step, id);
    }
    canonical.push({ id, title, intro, steps: [...st.steps] });
  }
  return canonical;
}

/** The ids of every challenge that exists — what `storyPositions` needs to
 *  drop a stale story step. One HKEYS; THROWS on a read error. */
export async function listChallengeIds(): Promise<Set<string>> {
  const [res] = await upstashPipeline([["HKEYS", CHALLENGES_KEY]]);
  if (res.error) throw new Error(`Upstash HKEYS failed: ${res.error}`);
  return new Set(Array.isArray(res.result) ? (res.result as unknown[]).filter((v): v is string => typeof v === "string") : []);
}
