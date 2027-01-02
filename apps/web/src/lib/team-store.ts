import "server-only";
import { randomInt } from "node:crypto";
import { cookies } from "next/headers";
import { assertPipelineOk, parseScanPage, upstashEval, upstashPipeline } from "@/lib/upstash";
import { logActivity } from "@/lib/activity-log";
import { TEAM_MAX_MEMBERS, playersLabel } from "@/lib/team-limits";
import { ADMIN_SETTINGS_KEY, outsideWindow } from "@/lib/admin-store";
import { errorLabel } from "@/lib/error-label";
import { joinCodeKey, membersKey, TEAM_NAMES_KEY, teamKey, userKey } from "@/lib/team-keys";
import { AUTH_PREFIX, rowsKey } from "@/lib/auth-store/keys";
import { displayNameOf, type NameParts } from "@/lib/display-name";

const MOCK_TEAM_COOKIE = "ctf-mock-team";

/**
 * Gate for real Upstash team writes. When TEAM_WRITES_ENABLED=true, team
 * actions write to Upstash (UPSTASH_REDIS_REST_TOKEN must be a read/write
 * token) under the v2 schema:
 *   HSET ctf:team:<slug> name <name> captain <playerId> createdAt <iso> joinCode <code>
 *   SADD ctf:team:<slug>:members <playerId>  (capped at TEAM_MAX_MEMBERS)
 *   HSET ctf:user:<playerId> team <slug> joinedAt <iso> firstTeamAt <iso>
 *   SET ctf:joincode:<code> <slug>            (reverse index for join-by-code)
 *
 * The two timestamps mean DIFFERENT things and are cleared differently:
 *   joinedAt     when they joined the team they are on NOW. Written on every
 *                join/create, and removed alongside `team` by every path that
 *                clears it (leave, remove, disband) — it is a fact about the
 *                current membership and must not outlive it.
 *   firstTeamAt  the first time this player was EVER on a team. HSETNX, so a
 *                second join never overwrites it, and no path deletes it short
 *                of deleting the contestant.
 *
 * `firstTeamAt` exists for the engagement funnel: signed in ->
 * got on a team -> first solve. Reusing `joinedAt` for that would undercount
 * every contestant who switched teams, silently reporting their conversion as
 * having happened later than it did.
 * When unset, actions persist to a per-browser httpOnly cookie instead, so
 * join/leave stays demoable against the mock leaderboard with zero backend.
 * Captain-only roster actions (remove/rename/transfer/disband/regenerate)
 * are not supported in mock mode — there's no captain or roster concept for
 * a single-cookie, single-player mock.
 *
 * Callers (the /api/team route handlers) are responsible for authenticating
 * the session and deriving the player id server-side — nothing here trusts
 * client-supplied identity.
 */
export const TEAM_WRITES_ENABLED = process.env.TEAM_WRITES_ENABLED === "true";

// Defined in team-limits.ts (no `server-only`) so the admin panel, a Client
// Component, can render it as the field's placeholder. Re-exported here
// because this is where callers expect it.
//
// DO NOT READ IT DIRECTLY to decide whether a team is full — call
// `resolveTeamMaxMembers()`. ADR 31's lesson from the hint toggle is that a
// split-brain comes from surfaces reading the constant while the override
// lives elsewhere: the UI advertises one limit and the join path enforces
// another.
export { TEAM_MAX_MEMBERS } from "@/lib/team-limits";
const NAME_MAX_LENGTH = 32;
const NOT_AVAILABLE_IN_DEMO_MODE = "Not available in demo mode";

/** `needsConfirm`: refused only because the caller has not confirmed an exit
 *  after registration closed; the same call with `confirmClosed` goes ahead. */
type TeamActionResult =
  | { ok: true; team: string | null }
  | { ok: false; error: string; needsConfirm?: true };

type JoinCodeResult = { ok: true; team: string; code: string } | { ok: false; error: string };

export type TeamInfo = {
  slug: string;
  name: string;
  members: string[];
};

const REGISTRATION_CLOSED_ERROR = "Team registration is closed";
/** After scoring ends the teams are the final standings: a player leaving,
 *  a captain removing someone or disbanding would move points off the
 *  results. An organizer can still move people from /admin → Support. */
export const SCORING_CLOSED_TEAM_ERROR = "Scoring has closed: teams are final";
/** The refusal for SCORING_DEADLINE_GUARD's verdicts, or null for any other:
 *  the write ran after the close, or the close moved since it was read. */
function guardError(verdict: unknown): string | null {
  if (verdict === "scoring-closed") return SCORING_CLOSED_TEAM_ERROR;
  if (verdict === "scoring-changed") return "The scoring schedule just changed. Try again";
  return null;
}

/** Leaving or being removed after registration closes is allowed, but it
 *  cannot be undone by the player: they can't join any team again, and the
 *  team's total (its members' union) loses their points. So the exit is
 *  warned about and must be confirmed; an organizer can put them back from
 *  /admin → Support. */
const LEAVE_AFTER_CLOSE_WARNING =
  "Registration is closed. You won't be able to join any team again, and your points leave the team.";
const removeAfterCloseWarning = (name: string) =>
  `Registration is closed. ${name} won't be able to join any team again, and their points leave the team.`;
/** Refusal for a roster action naming someone off the team. Neutral on
 *  purpose: the argument is a player id, which a captain must never read. */
const NOT_ON_TEAM_ERROR = "That player is not on this team";

/** The member's display name from their user row, for text a captain reads.
 *  A missing, failed or malformed row falls back to the short-id name, so the
 *  raw player id never reaches the message. */
function memberDisplayName(playerId: string, reply: { result?: unknown; error?: string } | undefined): string {
  if (reply && !reply.error && typeof reply.result === "string") {
    try {
      const row = JSON.parse(reply.result) as NameParts;
      return displayNameOf({ ...row, id: playerId });
    } catch {
      // fall through to the id-derived name
    }
  }
  return displayNameOf({ id: playerId });
}

/** The Unicode bidi controls: marks, embeddings, overrides and isolates. */
const BIDI_CONTROLS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
/** What renders as nothing: format characters (zero-width spaces and joiners,
 *  the BOM, word joiners), every other default-ignorable code point, control
 *  characters (NUL, BEL, ESC: no glyph at all), and the blank Braille pattern
 *  U+2800, a graphic character that draws an empty cell. */
const INVISIBLE = /[\p{Cf}\p{Cc}\p{Default_Ignorable_Code_Point}\s\u2800]/gu;

/** The one name check create and rename share. NFC first, so the
 *  length counts what is displayed. Bidi controls are refused rather than
 *  stripped, so a saved name never silently differs from what was typed: one
 *  could render a name reversed, or push it over the points column. A name
 *  with nothing visible left once invisible characters are set aside is
 *  refused too; a zero-width joiner INSIDE a visible name (an emoji sequence)
 *  is kept. */
function checkTeamName(raw: string): { ok: true; name: string } | { ok: false; error: string } {
  const name = raw.normalize("NFC").trim();
  if (BIDI_CONTROLS.test(name)) return { ok: false, error: "Team names can't contain text-direction control characters" };
  if (!name.replace(INVISIBLE, "")) return { ok: false, error: "Team name is required" };
  if (name.length > NAME_MAX_LENGTH) {
    return { ok: false, error: `Team name must be ${NAME_MAX_LENGTH} characters or fewer` };
  }
  return { ok: true, name };
}

function slugify(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40)
    .replace(/^-+|-+$/g, "");
}

/** The TEAM_NAMES_KEY field a display name claims: its slug, so names that
 *  differ only in case or punctuation are one name, as create has always
 *  treated them. A name with no a-z or 0-9 (a rename to "赤") is keyed by
 *  itself, lowercased, behind a `~` no slug starts with. */
function teamNameKey(name: string): string {
  return slugify(name) || `~${name.toLowerCase()}`;
}

// Base32-ish alphabet with ambiguous characters (0/O, 1/l/I) removed so codes
// are easy to read aloud/type. Not cryptographically secret — just short and
// hard to guess/enumerate.
const JOIN_CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";
const JOIN_CODE_LENGTH = 6;
const JOIN_CODE_MAX_ATTEMPTS = 5;

/** Each symbol is an unbiased draw over the alphabet: randomInt rejection-
 *  samples internally. A raw byte reduced `% 31` would not be — 256 % 31 = 8,
 *  so the first eight symbols would land at 9/256 and the rest at 8/256
 *  (CodeQL js/biased-cryptographic-random). */
function generateJoinCodeCandidate(): string {
  let code = "";
  for (let i = 0; i < JOIN_CODE_LENGTH; i++) {
    code += JOIN_CODE_ALPHABET[randomInt(0, JOIN_CODE_ALPHABET.length)];
  }
  return code;
}

// Each mutation is a single Lua EVAL so every check-and-write is atomic —
// two players racing for a team's last slot can't both get in. Captain-only
// actions guard the caller INSIDE the script (HGET captain == caller) so the
// check and the write happen in the same atomic step.
// The scoring deadline, checked inside the same atomic step as the write it
// guards. The caller passes, as the LAST two arguments, scoringEndsAt exactly
// as it read it ('' for none) and the same instant in epoch ms ('' for none).
// The script refuses if the setting changed since that read (an organizer
// moved the close), then compares the deadline with Redis's own clock, so a
// read that happened just before the close cannot let a team change land
// after it. A caller whose own settings read failed passes '*' and '', which
// skips both checks: the same fail-open direction as that read. Prefixed to
// every script that changes a team.
export const SCORING_DEADLINE_GUARD = `
local deadline = ARGV[#ARGV]
local readEnds = ARGV[#ARGV - 1]
if readEnds ~= '*' and (redis.call('HGET', 'ctf:admin:settings', 'scoringEndsAt') or '') ~= readEnds then return 'scoring-changed' end
if deadline ~= '' then
  local t = redis.call('TIME')
  if tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000) > tonumber(deadline) then return 'scoring-closed' end
end
`;

// Which team shows the name keyed ARGV-side `key` (see `teamNameKey`), or nil.
// An index entry counts only while its team still carries that `nameKey`, so
// a team deleted or renamed by any path frees the name with no cleanup. A
// team with no `nameKey` predates the index and still shows the name its slug
// was derived from, so its slug key holds that name. Prefixed to the create
// and rename scripts, which read and write TEAM_NAMES_KEY by name, like the
// deadline guard reads the settings hash.
//
// FAIL DIRECTION: closed. The check and the write are one EVAL, so a Redis
// error (transport, NOAUTH, WRONGTYPE on the index) makes `upstashEval` throw
// before or instead of any write: createTeam, createSoloTeam and renameTeam
// do not catch it, so the action is refused and nothing is logged. Closed
// because the guard exists to stop one team taking another's name; letting a
// create or rename through unchecked on a blip is exactly that, while a
// refused one only costs the player a retry.
export const TEAM_NAME_HOLDER_LUA = `
local function nameHolder(key)
  local owner = redis.call('HGET', '${TEAM_NAMES_KEY}', key)
  if owner and redis.call('HGET', 'ctf:team:' .. owner, 'nameKey') == key then return owner end
  local legacy = 'ctf:team:' .. key
  if redis.call('EXISTS', legacy) == 1 then
    local held = redis.call('HGET', legacy, 'nameKey')
    if not held or held == key then return key end
  end
  return nil
end
`;

// ARGV: [1]=player [2]=name [3]=slug [4]=createdAt [5]=joinCode [6]=name key,
// then the deadline guard's two. The name is checked before the slug:
// 'name-taken' means another team shows this name; 'slug-taken' means the
// slug's team has renamed away, so the name is free and the caller retries
// under a suffixed slug.
const CREATE_SCRIPT = SCORING_DEADLINE_GUARD + TEAM_NAME_HOLDER_LUA + `
if redis.call('HEXISTS', KEYS[1], 'team') == 1 then return 'already-on-team' end
if nameHolder(ARGV[6]) then return 'name-taken' end
if redis.call('EXISTS', KEYS[2]) == 1 then return 'slug-taken' end
if not redis.call('SET', KEYS[4], ARGV[3], 'NX') then return 'code-taken' end
redis.call('HSET', KEYS[2], 'name', ARGV[2], 'captain', ARGV[1], 'createdAt', ARGV[4], 'joinCode', ARGV[5], 'nameKey', ARGV[6])
redis.call('HSET', '${TEAM_NAMES_KEY}', ARGV[6], ARGV[3])
redis.call('SADD', KEYS[3], ARGV[1])
redis.call('HSET', KEYS[1], 'team', ARGV[3], 'joinedAt', ARGV[4])
redis.call('HSETNX', KEYS[1], 'firstTeamAt', ARGV[4])
return 'ok'`;

const JOIN_SCRIPT = SCORING_DEADLINE_GUARD + `
if redis.call('HEXISTS', KEYS[1], 'team') == 1 then return 'already-on-team' end
if redis.call('EXISTS', KEYS[2]) == 0 then return 'not-found' end
if redis.call('SCARD', KEYS[3]) >= tonumber(ARGV[2]) then return 'full' end
redis.call('SADD', KEYS[3], ARGV[1])
redis.call('HSET', KEYS[1], 'team', ARGV[3], 'joinedAt', ARGV[4])
redis.call('HSETNX', KEYS[1], 'firstTeamAt', ARGV[4])
return 'ok'`;

const LEAVE_SCRIPT = SCORING_DEADLINE_GUARD + `
if redis.call('HGET', KEYS[1], 'team') ~= ARGV[2] then return 'stale' end
if redis.call('HGET', KEYS[2], 'captain') == ARGV[1] and redis.call('SCARD', KEYS[3]) > 1 then return 'captain-must-transfer' end
redis.call('SREM', KEYS[3], ARGV[1])
redis.call('HDEL', KEYS[1], 'team', 'joinedAt')
if redis.call('SCARD', KEYS[3]) == 0 then
  local code = redis.call('HGET', KEYS[2], 'joinCode')
  redis.call('DEL', KEYS[2], KEYS[3])
  if code then redis.call('DEL', 'ctf:joincode:' .. code) end
end
return 'ok'`;

const REMOVE_MEMBER_SCRIPT = SCORING_DEADLINE_GUARD + `
if redis.call('HGET', KEYS[1], 'captain') ~= ARGV[1] then return 'not-captain' end
if redis.call('SISMEMBER', KEYS[2], ARGV[2]) == 0 then return 'not-member' end
if ARGV[2] == ARGV[1] then return 'cannot-remove-captain' end
redis.call('SREM', KEYS[2], ARGV[2])
redis.call('HDEL', KEYS[3], 'team', 'joinedAt')
return 'ok'`;

// ARGV: [1]=captain [2]=name [3]=name key [4]=the team's slug, then the
// deadline guard's two. Claims the new name and releases the old one in the
// same step, so two renames to one name cannot both land.
const RENAME_SCRIPT = SCORING_DEADLINE_GUARD + TEAM_NAME_HOLDER_LUA + `
if redis.call('HGET', KEYS[1], 'captain') ~= ARGV[1] then return 'not-captain' end
local holder = nameHolder(ARGV[3])
if holder and holder ~= ARGV[4] then return 'name-taken' end
local old = redis.call('HGET', KEYS[1], 'nameKey') or ARGV[4]
if old ~= ARGV[3] and redis.call('HGET', '${TEAM_NAMES_KEY}', old) == ARGV[4] then
  redis.call('HDEL', '${TEAM_NAMES_KEY}', old)
end
redis.call('HSET', KEYS[1], 'name', ARGV[2], 'nameKey', ARGV[3])
redis.call('HSET', '${TEAM_NAMES_KEY}', ARGV[3], ARGV[4])
return 'ok'`;

const TRANSFER_CAPTAIN_SCRIPT = `
if redis.call('HGET', KEYS[1], 'captain') ~= ARGV[1] then return 'not-captain' end
if redis.call('SISMEMBER', KEYS[2], ARGV[2]) == 0 then return 'not-member' end
redis.call('HSET', KEYS[1], 'captain', ARGV[2])
return 'ok'`;

// DISBAND and REGENERATE_CODE read the join code they retire INSIDE the
// script, like LEAVE_SCRIPT: a code read by the caller a round-trip earlier
// can already be stale (two regenerations racing), and deleting it leaves the
// newer one resolving to the team, or to a deleted team.
const DISBAND_SCRIPT = SCORING_DEADLINE_GUARD + `
if redis.call('HGET', KEYS[1], 'captain') ~= ARGV[1] then return 'not-captain' end
local members = redis.call('SMEMBERS', KEYS[2])
for _, member in ipairs(members) do
  redis.call('HDEL', 'ctf:user:' .. member, 'team', 'joinedAt')
end
local code = redis.call('HGET', KEYS[1], 'joinCode')
redis.call('DEL', KEYS[1], KEYS[2])
if code then redis.call('DEL', 'ctf:joincode:' .. code) end
return 'ok'`;

const REGENERATE_CODE_SCRIPT = SCORING_DEADLINE_GUARD + `
if redis.call('HGET', KEYS[1], 'captain') ~= ARGV[1] then return 'not-captain' end
if not redis.call('SET', KEYS[2], ARGV[3], 'NX') then return 'code-taken' end
local old = redis.call('HGET', KEYS[1], 'joinCode')
if old then redis.call('DEL', 'ctf:joincode:' .. old) end
redis.call('HSET', KEYS[1], 'joinCode', ARGV[2])
return 'ok'`;

async function setMockTeam(slug: string): Promise<TeamActionResult> {
  const store = await cookies();
  store.set(MOCK_TEAM_COOKIE, slug, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 * 60 * 24 * 30 });
  return { ok: true, team: slug };
}

/** The refusal for a team-forming or roster change, or null when allowed:
 *  scoring over first (teams are final, and a join would carry banked Secure
 *  Development solves into the final standings), then registration closed.
 *  Leaving, removing a member and disbanding are exits and skip the
 *  registration check (they confirm instead), but not the scoring one. */
async function teamWindowError(): Promise<{ error: string | null; guardArgs: [string, string] }> {
  const w = await readTeamWindows();
  if (w.scoringOver) return { error: SCORING_CLOSED_TEAM_ERROR, guardArgs: w.guardArgs };
  return { error: w.registrationClosed ? REGISTRATION_CLOSED_ERROR : null, guardArgs: w.guardArgs };
}

/** The read's verdict plus the deadline the membership scripts re-check
 *  against Redis's clock ('' when there is none or the read failed). */
type TeamWindows = { registrationClosed: boolean; scoringOver: boolean; guardArgs: [string, string] };

/** The registration window and whether scoring has ended, in one HMGET.
 *  Registration is closed by the organizer's toggle ("0"; the field is absent,
 *  i.e. open, by default) or outside its scheduled window. `scoringOver` is
 *  true only after `scoringEndsAt` has passed on an event with a scoring
 *  start: without one it is not launched, so not over, and the close is left
 *  from an earlier run (a master reset clears the start and keeps the close).
 *
 *  Fails OPEN on either read-error shape: a transport failure
 *  (`upstashPipeline` throws) or a resolved per-command error (decodes as
 *  every field absent). Same reasoning as `resolveTeamMaxMembers` — a Redis
 *  blip must not itself block registration or trap a player on a team, and
 *  the join/create Lua script still validates every real invariant
 *  (one-team-per-player, capacity, name uniqueness) atomically. */
async function readTeamWindows(): Promise<TeamWindows> {
  try {
    const [res] = await upstashPipeline([
      ["HMGET", ADMIN_SETTINGS_KEY, "teamRegistrationOpen", "registrationStartsAt", "registrationEndsAt", "scoringEndsAt", "scoringStartsAt"],
    ]);
    if (res.error) {
      // A resolved per-command error (e.g. WRONGTYPE) — not a thrown
      // transport failure, so it must be detected explicitly before the
      // Array.isArray decode below, which would otherwise treat it as
      // "every field absent" silently. Same fail-open verdict, but logged.
      console.error("team windows: settings read failed, failing open:", errorLabel(new Error(res.error)));
      return { registrationClosed: false, scoringOver: false, guardArgs: ["*", ""] };
    }
    const [open, startsAt, endsAt, scoringEndsAt, scoringStartsAt] = Array.isArray(res.result) ? (res.result as (string | null)[]) : [];
    // Closed by the manual toggle OR by the scheduled registration window
    // (before start / after end). Mirrors admin-store's effectiveRegistrationOpen.
    const registrationClosed = open === "0" || outsideWindow(Date.now(), startsAt ?? null, endsAt ?? null);
    const launchSet = Number.isFinite(Date.parse(scoringStartsAt ?? ""));
    const endsMs = launchSet ? Date.parse(scoringEndsAt ?? "") : NaN;
    const scoringOver = Date.now() > endsMs;
    return { registrationClosed, scoringOver, guardArgs: [scoringEndsAt ?? "", Number.isFinite(endsMs) ? String(endsMs) : ""] };
  } catch (err) {
    console.error("team windows: settings read failed, failing open:", errorLabel(err));
    return { registrationClosed: false, scoringOver: false, guardArgs: ["*", ""] };
  }
}

/** Players allowed on one team: the organizer's override, else the default.
 *
 *  The ONE read path, for the join transaction and for every surface that
 *  renders "N players max". Enforced on join only — lowering the cap below an
 *  existing team's size never evicts anyone, it just refuses the next joiner.
 *
 *  Fails OPEN to the default: a Redis blip must not make every team look full
 *  and block registration. Being briefly wrong about the cap is a smaller harm
 *  than a registration outage, and the Lua script still enforces whatever
 *  value it is handed atomically. */
export async function resolveTeamMaxMembers(): Promise<number> {
  try {
    const [res] = await upstashPipeline([["HGET", ADMIN_SETTINGS_KEY, "teamMaxMembers"]]);
    const raw = typeof res.result === "string" ? Number(res.result) : NaN;
    return Number.isInteger(raw) && raw >= 1 ? raw : TEAM_MAX_MEMBERS;
  } catch {
    return TEAM_MAX_MEMBERS;
  }
}

/** The player's team slug, or null when it has none. THROWS on a failed read,
 *  error reply included: read as null, an error looks like "on no
 *  team" — which makes `hasTeam` fail CLOSED on live submissions and
 *  `leaveTeam` report a leave that never happened. Each caller
 *  applies its own documented direction. */
async function getUserTeamSlug(playerId: string): Promise<string | null> {
  const [current] = await upstashPipeline([["HGET", userKey(playerId), "team"]]);
  if (current.error) throw new Error(`Upstash HGET user team failed: ${current.error}`);
  return typeof current.result === "string" && current.result ? current.result : null;
}

/**
 * Is this player on a team? The gate every scoring path asks before banking
 * points.
 *
 * Scoring is per TEAM: the leaderboard's per-team total is the union of its
 * members' earned items (`foldTeamTotals`), so points banked by a player who
 * belongs to no team are folded into nothing. A teamless contestant is playing
 * a scoreboard they do not appear on and finds out only when they check.
 * Refusing the submission is the honest answer.
 *
 * Two deliberate exemptions:
 *
 * MOCK MODE returns true. With `TEAM_WRITES_ENABLED` unset there is no team
 * system to be on the wrong side of — `getViewerTeam` falls back to a
 * per-browser cookie — so enforcing here would lock every demo and every
 * local dev-stack out of scoring to protect an invariant that build cannot
 * hold anyway.
 *
 * FAILS OPEN. An unreachable store answers "on a team". This is the same call
 * `effectivePaused` and `resolveTeamMaxMembers` make, for the same reason: a
 * Redis blip must never drop a live submission. Being briefly wrong about
 * membership costs one unattributed score; failing closed costs every
 * contestant every point they earn during the outage. The opposite choice
 * belongs to `requireAdmin`, where granting access wrongly is the worse error.
 */
export async function hasTeam(playerId: string): Promise<boolean> {
  if (!TEAM_WRITES_ENABLED) return true;
  try {
    return (await getUserTeamSlug(playerId)) !== null;
  } catch {
    return true;
  }
}

/** The team-name collision verdict, shared by `createTeam` and
 *  `createSoloTeam` so the retry path recognises it without matching on a
 *  user-facing error string. */
const NAME_TAKEN = "name-taken";

/** CREATE_SCRIPT's verdict for a free name whose slug a renamed team still
 *  holds; the caller retries under a suffixed slug, up to SLUG_MAX_ATTEMPTS. */
const SLUG_TAKEN = "slug-taken";
const SLUG_MAX_ATTEMPTS = 4;

const JOIN_CODE_EXHAUSTED = "code-exhausted";
const JOIN_CODE_EXHAUSTED_ERROR = "Couldn't generate a unique join code. Try again";

/** Creates a team, retrying when an atomic join-code reservation collides.
 *  Returns the script's raw verdict so `createSoloTeam` can distinguish a
 *  team-name collision from other refusals and try a suffixed name.
 */

async function attemptCreate(playerId: string, name: string, slug: string, guardArgs: [string, string]): Promise<string> {
  const createdAt = new Date().toISOString();

  for (let attempt = 0; attempt < JOIN_CODE_MAX_ATTEMPTS; attempt++) {
    const joinCode = generateJoinCodeCandidate();
    const verdict = await upstashEval(
      CREATE_SCRIPT,
      [userKey(playerId), teamKey(slug), membersKey(slug), joinCodeKey(joinCode)],
      [playerId, name, slug, createdAt, joinCode, teamNameKey(name), ...guardArgs],
    );

    if (verdict === "code-taken") continue;
    return typeof verdict === "string" ? verdict : "";
  }

  return JOIN_CODE_EXHAUSTED;
}

export async function createTeam(playerId: string, name: string): Promise<TeamActionResult> {
  const checked = checkTeamName(name);
  if (!checked.ok) return checked;
  const trimmed = checked.name;
  const slug = slugify(trimmed);
  // The team's id (its key and URL) keeps a-z and 0-9 only. A visible name
  // with neither ("Команда", "赤") has no id; say so, not "required".
  if (!slug) return { ok: false, error: "A team name needs at least one letter a–z or digit 0–9" };
  if (!TEAM_WRITES_ENABLED) return setMockTeam(slug);
  const { error: closed, guardArgs } = await teamWindowError();
  if (closed) return { ok: false, error: closed };

  // The name is free but its slug belongs to a team that has renamed away
  // ('slug-taken'): the new team takes a suffixed slug instead. The id only
  // shows in URLs; the name the contestant chose is unchanged.
  let teamSlug = slug;
  let verdict = "";
  for (let attempt = 0; attempt < SLUG_MAX_ATTEMPTS; attempt++) {
    teamSlug = attempt === 0 ? slug : `${slug.slice(0, 36).replace(/-+$/, "")}-${generateJoinCodeCandidate().slice(0, 3)}`;
    verdict = await attemptCreate(playerId, trimmed, teamSlug, guardArgs);
    if (verdict !== SLUG_TAKEN) break;
  }
  {
    const guarded = guardError(verdict);
    if (guarded) return { ok: false, error: guarded };
  }
  if (verdict === "already-on-team") return { ok: false, error: "Leave your current team before creating one" };
  // The typed name, not its slug: the team showing it may hold another slug.
  if (verdict === NAME_TAKEN) return { ok: false, error: `Team "${trimmed}" already exists. Join it instead` };
  if (verdict === JOIN_CODE_EXHAUSTED) {
    return { ok: false, error: JOIN_CODE_EXHAUSTED_ERROR };
  }
  if (verdict === SLUG_TAKEN) return { ok: false, error: "Couldn't create the team. Try again" };
  // Activity log, success paths only, real writes only (the mock
  // cookie path above records a browser-local choice, not an event fact).
  // Fail-open — a lost log line never fails the mutation it describes.
  await logActivity("team-create", playerId, teamSlug);
  return { ok: true, team: teamSlug };
}

/** How many names `createSoloTeam` tries before giving up and asking the
 *  contestant for one. Collisions are rare (the first candidate is their own
 *  display name), so this only has to survive someone having taken that name
 *  as a team name first. */
const SOLO_NAME_MAX_ATTEMPTS = 4;

/**
 * Creates a team of one, named after the contestant, in a single click.
 *
 * Every contestant must be on a team to be scored, and the docs have always
 * said a solo player is simply a team of one. Without this, "play alone" means
 * inventing a team name first — a naming decision imposed on someone who
 * explicitly does not want a team. The button removes it.
 *
 * The player's display name is only the FIRST candidate, not a guarantee: team
 * names live in their own namespace, so nothing stops another contestant from
 * having already created a team called "octocat". A collision falls back to a suffixed name
 * rather than an error, because the whole promise of this path is that it
 * takes one click.
 */
export async function createSoloTeam(playerId: string, name: string): Promise<TeamActionResult> {
  // A name with no ASCII letters or digits ("李雷") slugifies to nothing; the
  // id-derived name keeps the one-click promise for those players too.
  const base = slugify(name) || `player-${playerId.slice(0, 8)}`;
  if (!TEAM_WRITES_ENABLED) return setMockTeam(base);
  const { error: closed, guardArgs } = await teamWindowError();
  if (closed) return { ok: false, error: closed };

  // A display name can outrun the 32-character team name, so it is NOT
  // automatically a legal team name — clamped here, leaving room for the
  // collision suffix, or this path would mint names `renameTeam` would
  // then refuse to accept.
  const clamped = base.slice(0, NAME_MAX_LENGTH - 4).replace(/-+$/, "");
  if (!clamped) return { ok: false, error: "Team name is required" };

  for (let attempt = 0; attempt < SOLO_NAME_MAX_ATTEMPTS; attempt++) {
    // The suffix uses the join-code alphabet: unambiguous characters, and a
    // team name a contestant may have to read aloud to a teammate later if
    // they stop playing solo.
    const slug = attempt === 0 ? clamped : `${clamped}-${generateJoinCodeCandidate().slice(0, 3)}`;
    const verdict = await attemptCreate(playerId, slug, slug, guardArgs);
    {
      const guarded = guardError(verdict);
      if (guarded) return { ok: false, error: guarded };
    }
    if (verdict === NAME_TAKEN || verdict === SLUG_TAKEN) continue;
    if (verdict === "already-on-team") {
      return { ok: false, error: "Leave your current team before creating one" };
    }
    if (verdict === JOIN_CODE_EXHAUSTED) {
      return { ok: false, error: JOIN_CODE_EXHAUSTED_ERROR };
    }
    await logActivity("team-create", { id: playerId, name }, slug);
    return { ok: true, team: slug };
  }
  // Four collisions in a row is not a transient condition worth retrying at
  // them silently — hand it back so they can pick a name themselves.
  return { ok: false, error: "Couldn't create a team for you. Pick a team name instead" };
}

/** Joins a team by its captain-shared join code (not the slug). In mock mode
 *  there's no reverse index, so the code is treated as the slug directly. */
export async function joinTeam(playerId: string, code: string): Promise<TeamActionResult> {
  const trimmedCode = code.trim();
  if (!trimmedCode) return { ok: false, error: "Join code is required" };
  if (!TEAM_WRITES_ENABLED) return setMockTeam(slugify(trimmedCode));
  const { error: closed, guardArgs } = await teamWindowError();
  if (closed) return { ok: false, error: closed };

  const normalizedCode = trimmedCode.toLowerCase();
  const [codeRes] = await upstashPipeline([["GET", joinCodeKey(normalizedCode)]]);
  // An error reply is not a bad code: never tell a contestant their
  // valid code is invalid because Redis hiccupped.
  if (codeRes.error) throw new Error(`Upstash GET join code failed: ${codeRes.error}`);
  const slug = typeof codeRes.result === "string" && codeRes.result ? codeRes.result : null;
  if (!slug) return { ok: false, error: "Invalid or expired join code" }; // verdict: bad-code

  // Resolved, not the constant: the Lua script enforces the cap inside the
  // transaction, so it has to be handed the value the organizer actually set.
  // Hardcoding it here again is precisely the split this override exists to
  // avoid.
  const maxMembers = await resolveTeamMaxMembers();
  const verdict = await upstashEval(
    JOIN_SCRIPT,
    [userKey(playerId), teamKey(slug), membersKey(slug)],
    [playerId, maxMembers, slug, new Date().toISOString(), ...guardArgs],
  );
  {
    const guarded = guardError(verdict);
    if (guarded) return { ok: false, error: guarded };
  }
  if (verdict === "already-on-team") return { ok: false, error: "Leave your current team before joining another" };
  if (verdict === "not-found") return { ok: false, error: "That team no longer exists" };
  if (verdict === "full") return { ok: false, error: `Team is full (${playersLabel(maxMembers)} max)` };
  if (verdict !== "ok") return { ok: false, error: "Team update failed. Try again" };
  await logActivity("team-join", playerId, slug);
  return { ok: true, team: slug };
}

export async function leaveTeam(playerId: string, opts: { confirmClosed?: boolean } = {}): Promise<TeamActionResult> {
  if (!TEAM_WRITES_ENABLED) {
    const store = await cookies();
    store.delete(MOCK_TEAM_COOKIE);
    return { ok: true, team: null };
  }

  const slug = await getUserTeamSlug(playerId);
  if (!slug) return { ok: true, team: null };
  const windows = await readTeamWindows();
  if (windows.scoringOver) return { ok: false, error: SCORING_CLOSED_TEAM_ERROR };
  if (!opts.confirmClosed && windows.registrationClosed) {
    return { ok: false, needsConfirm: true, error: LEAVE_AFTER_CLOSE_WARNING };
  }

  // A 'stale' verdict means the membership changed between the read and the
  // script — leaving is idempotent, so treat it as already left.
  const verdict = await upstashEval(LEAVE_SCRIPT, [userKey(playerId), teamKey(slug), membersKey(slug)], [playerId, slug, ...windows.guardArgs]);
  {
    const guarded = guardError(verdict);
    if (guarded) return { ok: false, error: guarded };
  }
  if (verdict === "captain-must-transfer") {
    return { ok: false, error: "Transfer or disband before leaving" };
  }
  // Includes the idempotent 'stale' verdict: either way this player stopped
  // being on `slug`, which is the fact the log records.
  await logActivity("team-leave", playerId, slug);
  return { ok: true, team: null };
}

/** Captain-only: removes a member from the roster. The captain can't remove
 *  themselves — they must transferCaptain or disbandTeam instead. */
export async function removeMember(
  captainId: string,
  slug: string,
  memberId: string,
  opts: { confirmClosed?: boolean } = {},
): Promise<TeamActionResult> {
  if (!TEAM_WRITES_ENABLED) return { ok: false, error: NOT_AVAILABLE_IN_DEMO_MODE };
  const windows = await readTeamWindows();
  if (windows.scoringOver) return { ok: false, error: SCORING_CLOSED_TEAM_ERROR };
  if (!opts.confirmClosed && windows.registrationClosed) {
    // The warning names the member and what removing them costs, so only the
    // captain gets it, and only about someone on the team. The script below
    // stays the authority for the removal itself.
    const [captain, listed, profile] = await upstashPipeline([
      ["HGET", teamKey(slug), "captain"],
      ["SISMEMBER", membersKey(slug), memberId],
      ["HGET", rowsKey(AUTH_PREFIX, "user"), memberId],
    ]);
    if (captain.error || listed.error) return { ok: false, error: "Team update failed. Try again" };
    if (captain.result !== captainId) return { ok: false, error: "Only the team captain can do that" };
    if (listed.result !== 1) return { ok: false, error: NOT_ON_TEAM_ERROR };
    return { ok: false, needsConfirm: true, error: removeAfterCloseWarning(memberDisplayName(memberId, profile)) };
  }
  const verdict = await upstashEval(
    REMOVE_MEMBER_SCRIPT,
    [teamKey(slug), membersKey(slug), userKey(memberId)],
    [captainId, memberId, ...windows.guardArgs],
  );
  {
    const guarded = guardError(verdict);
    if (guarded) return { ok: false, error: guarded };
  }
  if (verdict === "not-captain") return { ok: false, error: "Only the team captain can do that" };
  if (verdict === "cannot-remove-captain") {
    return { ok: false, error: "The captain can't remove themselves — transfer captaincy or disband instead" };
  }
  if (verdict === "not-member") return { ok: false, error: NOT_ON_TEAM_ERROR };
  if (verdict !== "ok") return { ok: false, error: "Team update failed. Try again" };
  return { ok: true, team: slug };
}

/** Captain-only: renames the team's display name. The slug/key is unchanged
 *  (join codes and membership keep working). The new name is refused while
 *  another team shows it, and the old one is free for others once this lands
 *  (TEAM_NAMES_KEY). */
export async function renameTeam(captainId: string, slug: string, newName: string): Promise<TeamActionResult> {
  if (!TEAM_WRITES_ENABLED) return { ok: false, error: NOT_AVAILABLE_IN_DEMO_MODE };
  const checked = checkTeamName(newName);
  if (!checked.ok) return checked;
  const trimmed = checked.name;
  const { error: closed, guardArgs } = await teamWindowError();
  if (closed) return { ok: false, error: closed };

  const verdict = await upstashEval(RENAME_SCRIPT, [teamKey(slug)], [captainId, trimmed, teamNameKey(trimmed), slug, ...guardArgs]);
  const renameGuard = guardError(verdict);
  if (renameGuard) return { ok: false, error: renameGuard };
  if (verdict === "not-captain") return { ok: false, error: "Only the team captain can do that" };
  if (verdict === "name-taken") return { ok: false, error: `Team "${trimmed}" already exists. Choose another name` };
  if (verdict !== "ok") return { ok: false, error: "Team update failed. Try again" };
  await logActivity("team-rename", captainId, slug);
  return { ok: true, team: slug };
}

/** Captain-only: hands captaincy to another current member. */
export async function transferCaptain(
  captainId: string,
  slug: string,
  toMemberId: string,
): Promise<TeamActionResult> {
  if (!TEAM_WRITES_ENABLED) return { ok: false, error: NOT_AVAILABLE_IN_DEMO_MODE };
  // NOT gated by the registration window: transfer is an EXIT for a captain who
  // wants to leave. leaveTeam tells a populated-team captain to transfer or
  // disband first; if the organizer has since closed registration, gating those
  // two would trap the captain with no way out for the rest of the event.
  const verdict = await upstashEval(
    TRANSFER_CAPTAIN_SCRIPT,
    [teamKey(slug), membersKey(slug)],
    [captainId, toMemberId],
  );
  if (verdict === "not-captain") return { ok: false, error: "Only the team captain can do that" };
  if (verdict === "not-member") return { ok: false, error: NOT_ON_TEAM_ERROR };
  if (verdict !== "ok") return { ok: false, error: "Team update failed. Try again" };
  return { ok: true, team: slug };
}

/** Captain-only: disbands the team, clearing every member's team field and
 *  deleting the team's keys, including its join-code reverse index. */
export async function disbandTeam(captainId: string, slug: string): Promise<TeamActionResult> {
  if (!TEAM_WRITES_ENABLED) return { ok: false, error: NOT_AVAILABLE_IN_DEMO_MODE };
  // NOT gated by the registration window — disband is an exit for a captain (see
  // transferCaptain). Gating it would trap a captain when registration closes.
  // It IS gated once scoring is over: disbanding then rewrites the results.
  const windows = await readTeamWindows();
  if (windows.scoringOver) return { ok: false, error: SCORING_CLOSED_TEAM_ERROR };
  const verdict = await upstashEval(DISBAND_SCRIPT, [teamKey(slug), membersKey(slug)], [captainId, ...windows.guardArgs]);
  {
    const guarded = guardError(verdict);
    if (guarded) return { ok: false, error: guarded };
  }
  if (verdict === "not-captain") return { ok: false, error: "Only the team captain can do that" };
  if (verdict !== "ok") return { ok: false, error: "Team update failed. Try again" };
  return { ok: true, team: null };
}

/** Captain-only: invalidates the current join code and issues a new one. */
export async function regenerateCode(captainId: string, slug: string): Promise<JoinCodeResult> {
  if (!TEAM_WRITES_ENABLED) return { ok: false, error: NOT_AVAILABLE_IN_DEMO_MODE };
  const { error: closed, guardArgs } = await teamWindowError();
  if (closed) return { ok: false, error: closed };
  for (let attempt = 0; attempt < JOIN_CODE_MAX_ATTEMPTS; attempt++) {
    const newCode = generateJoinCodeCandidate();
    const verdict = await upstashEval(
      REGENERATE_CODE_SCRIPT,
      [teamKey(slug), joinCodeKey(newCode)],
      [captainId, newCode, slug, ...guardArgs],
    );

    const regenGuard = guardError(verdict);
    if (regenGuard) return { ok: false, error: regenGuard };
    if (verdict === "not-captain") return { ok: false, error: "Only the team captain can do that" };
    if (verdict === "code-taken") continue;
    if (verdict !== "ok") return { ok: false, error: "Team update failed. Try again" };

    return { ok: true, team: slug, code: newCode };
  }

  return { ok: false, error: JOIN_CODE_EXHAUSTED_ERROR };
}

/** Every team with its members, for the public standings. Live mode only —
 *  the cookie mock is per-browser and has no cross-player view, so this
 *  returns [] when writes are disabled. */
export async function listTeams(requireComplete = false): Promise<TeamInfo[]> {
  if (!TEAM_WRITES_ENABLED) return [];

  const prefix = "ctf:team:";
  const suffix = ":members";
  // SCAN may return the same key within or across pages.
  const found = new Set<string>();
  let cursor = "0";
  do {
    const [scan] = await upstashPipeline([["SCAN", cursor, "MATCH", `${prefix}*${suffix}`, "COUNT", "1000"]]);
    // Throws rather than reading a failed page as "iteration complete" — see
    // parseScanPage. A partial list is worse here than no list: the caller
    // (withTeamStandings) degrades a THROW to the team-less view, which is
    // visibly wrong, but it publishes a short roster as if it were the
    // standings — a team that is competing simply is not on the board.
    const [next, keys] = parseScanPage(scan, "listTeams");
    cursor = next;
    for (const key of keys) found.add(key.slice(prefix.length, -suffix.length));
  } while (cursor !== "0");
  const slugs = [...found];
  if (slugs.length === 0) return [];

  const results = await upstashPipeline(
    slugs.flatMap((slug) => [
      ["HGET", teamKey(slug), "name"],
      ["SMEMBERS", membersKey(slug)],
    ]),
  );
  return slugs.map((slug, i) => {
    const nameReply = results[i * 2];
    const nameRes = nameReply?.result;
    // A null HGET means the slug is the display name. Only the live board
    // can use that fallback when the name read itself failed.
    if (requireComplete && (nameReply?.error || (nameRes !== null && typeof nameRes !== "string"))) {
      throw new Error("Team name unavailable");
    }
    // A missing reply or a non-list is a read that did not happen either:
    // SMEMBERS of a key SCAN just listed is a list, even an empty one.
    const membersReply = results[i * 2 + 1];
    if (membersReply?.error) throw new Error(`SMEMBERS failed (listTeams ${slug}): ${membersReply.error}`);
    if (!Array.isArray(membersReply?.result)) throw new Error(`SMEMBERS reply missing or not a list (listTeams ${slug})`);
    return {
      slug,
      name: typeof nameRes === "string" && nameRes ? nameRes : slug,
      members: [...(membersReply.result as string[])].sort(),
    };
  });
}

/** The viewer's team as shown on the profile: live Upstash membership when
 *  writes are enabled, otherwise the per-browser mock cookie. */
export async function getViewerTeam(playerId: string): Promise<TeamInfo | null> {
  if (!TEAM_WRITES_ENABLED) {
    const store = await cookies();
    const slug = store.get(MOCK_TEAM_COOKIE)?.value ?? null;
    return slug ? { slug, name: slug, members: [playerId] } : null;
  }

  // Unreadable membership reads as "no team" — the documented team-of-one
  // that classic-team.ts relies on (fewer unlocks, never more) — but logged.
  let slug: string | null;
  try {
    slug = await getUserTeamSlug(playerId);
  } catch (err) {
    console.error("getViewerTeam: membership read failed, showing no team:", errorLabel(err));
    return null;
  }
  if (!slug) return null;
  let nameRes: { result?: unknown; error?: string };
  let membersRes: { result?: unknown; error?: string };
  try {
    [nameRes, membersRes] = assertPipelineOk(
      await upstashPipeline([
        ["HGET", teamKey(slug), "name"],
        ["SMEMBERS", membersKey(slug)],
      ]),
      "getViewerTeam",
    );
  } catch (err) {
    console.error("getViewerTeam: team read failed, showing no team:", errorLabel(err));
    return null;
  }
  const name = typeof nameRes.result === "string" && nameRes.result ? nameRes.result : slug;
  const members = Array.isArray(membersRes.result) ? ([...(membersRes.result as string[])].sort()) : [];
  return { slug, name, members };
}

/**
 * Resolve a join code to the team it belongs to, for DISPLAY only.
 *
 * The shareable `/join/<code>` link needs to show a contestant which team they
 * are about to join before they commit. It deliberately does NOT join: that
 * stays a POST through `/api/team/join`, so a link preview, a prefetch, or a
 * crawler following the URL can never add someone to a team.
 *
 * Returns null for an unknown or expired code — the same answer the join path
 * gives, so a bad link cannot be told apart from a stale one by probing. What
 * it exposes for a VALID code is the team's name and size, which is already
 * public on the leaderboard.
 */
export async function lookupJoinCode(
  code: string,
): Promise<{ slug: string; name: string; memberCount: number } | null> {
  const normalized = code.trim().toLowerCase();
  if (!normalized) return null;
  if (!TEAM_WRITES_ENABLED) return null;

  const [codeRes] = await upstashPipeline([["GET", joinCodeKey(normalized)]]);
  // Error replies throw; the join page catches and shows its own
  // unreadable state instead of "this code has expired".
  if (codeRes.error) throw new Error(`Upstash GET join code failed: ${codeRes.error}`);
  const slug = typeof codeRes.result === "string" && codeRes.result ? codeRes.result : null;
  if (!slug) return null;

  const [nameRes, countRes] = assertPipelineOk(
    await upstashPipeline([
      ["HGET", teamKey(slug), "name"],
      ["SCARD", membersKey(slug)],
    ]),
    "lookupJoinCode team",
  );
  // A code whose team has since been disbanded is treated as expired rather
  // than rendering an empty card: leaveTeam deletes the team key and the code
  // together, but a partially-cleaned state must not become a dead-end page.
  const name = typeof nameRes.result === "string" && nameRes.result ? nameRes.result : null;
  if (!name) return null;
  return { slug, name, memberCount: typeof countRes.result === "number" ? countRes.result : 0 };
}
