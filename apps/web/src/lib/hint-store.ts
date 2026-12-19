import "server-only";
import { errorLabel } from "@/lib/error-label";
import { scoringEnded } from "@/lib/schedule-window";
// Re-exported, not redeclared: the admin UI is a Client Component and cannot
// import from this server-only module, so the values live in the
// dependency-free defaults file and both sides read the same constant.
export { HINT_COST, HINT_MIN_SOLVES, HINT_UNLOCK_AFTER_MIN } from "./hint-defaults";
import { HINT_COST, hintRepricedCopy } from "./hint-defaults";
import { hintBalance, type HintBalance } from "@/lib/hint-balance";
import { SCORE_LOWERING_KEY, SCORE_REV_KEY } from "@/lib/leaderboard/fold-cache";
import { HINTS_AVAILABLE, resolveHintConfig } from "@/lib/hint-config";
import { appsById, type AppId } from "@/lib/apps";
import {
  CLASSIC_CHALLENGES_KEY,
  CLASSIC_HIDDEN_LUA,
  CLASSIC_HINTS_KEY,
  CLASSIC_HINT_COSTS_KEY,
  classicSolvesKey,
} from "@/lib/classic-keys";
import { isModuleLive } from "@/lib/enabled-modules";
import { HINTS_SPENT_KEY, userHintCostsKey, userHintTimesKey } from "@/lib/team-keys";
import { upstashEval, upstashPipeline } from "@/lib/upstash";
import { listStories, readChallengeRecords } from "@/lib/classic-store";
import { isChallengeVisible } from "@/lib/classic-release";
import { getTeamClassicSolvedIds, storyLockLua, teamLockKeys } from "@/lib/classic-team";
import { storyPositions } from "@/lib/story-lock";
import {
  HINT_LEVELS_MAX,
  hintField,
  hintPrice,
  hintPurchaseKey,
  parseHintField,
  parseHintPurchaseKey,
} from "@/lib/hint-ladder";
// Moved to hint-config.ts (#553): the leaderboard's penalty fold imports them
// from there, because this store now imports the fold (through hint-balance)
// for the affordability gate. Re-exported so the store's callers are unchanged.
export { getHintNotice, getHintPenalties, HINTS_AVAILABLE, resolveHintConfig } from "@/lib/hint-config";

/**
 * Paid hints — for `classic`. **Secure Development has none**, and
 * cannot: no code path in this kit writes a `hints:<app>` field — not the
 * scorer (it has no concept of a hint at all: `grep -rni hint scorer/src/`
 * is empty), not the admin panel (`admin-secure-dev-tab.tsx` has no hint
 * field), not the rubrics — so `/challenges` offers it no hint button or
 * notice (#334). If hint text ever gains an author, that is the decision to
 * revisit, not this comment.
 *
 * Purchases are recorded under the site's ctf: namespace, which
 * the scorer never rewrites, so penalties survive re-scores:
 *   SADD ctf:user:<playerId>:hints "<app>/<challengeId>"   (what the user bought)
 *   HINCRBY ctf:hints:spent <playerId> HINT_COST           (running penalty total)
 * Displayed scores subtract the penalty as an overlay (see
 * leaderboard/hint-penalties.ts) — the scorer's leaderboard ZSET is never
 * decremented.
 *
 * Callers (the /api/hints route handlers) are responsible for authenticating
 * the session and deriving `login` server-side — nothing here trusts
 * client-supplied identity.
 */



// `HINTS_AVAILABLE` (capability: Upstash credentials present) and the policy
// reads built on it are in hint-config.ts — see the re-export above.

/** Default anti-burner gate: you must have solved at least this many
 *  challenges ON THE TARGET before you may buy that target's hints.
 *
 *  Why: a hint's PRICE lands on the account that reveals it, but the hint
 *  TEXT is trivially relayed — so a throwaway account can buy hints, eat a
 *  penalty nobody cares about, and pass the text to the real team. Pricing
 *  alone cannot stop that. Requiring earned progress can: a fresh account has
 *  no solves, so it can never reveal anything, and farming hints costs the
 *  same real work the event is scored on. 0 disables the gate. */


/** Default minutes after `scoringStartsAt` before ANY hint may be bought.
 *  0 = no time phase (the schedule is opt-in per event). Inert when no
 *  `scoringStartsAt` is configured — there is no phase without a start. */


const userHintsKey = (login: string) => `ctf:user:${login}:hints`;

/** Where a target's hint texts live. Classic hints sit in the site-owned
 *  `ctf:classic:hints` hash, written by classic-store's authoring path.
 *  There is no secure-development arm, because nothing writes one (#334).
 *  One reveal/charge/penalty machinery serves both — the default
 *  `hints:${target}` template is secure-dev's shape only, so classic needs
 *  an explicit arm or a reveal would silently read an empty hash. */
const hintHashKey = (target: HintTarget) => (target === "classic" ? CLASSIC_HINTS_KEY : `hints:${target}`);

/** Catalogue ids look like "Challenge-5-Admin-Section" — reject anything
 *  weirder before it reaches Redis. */
const CHALLENGE_ID_RE = /^[\w.-]{1,128}$/;

export function isAppId(value: string): value is AppId {
  return value in appsById;
}

/** Everything a hint can be bought against: a secure-development target, the
 *  classic board (whose hints are per-challenge but gated board-wide —
 *  categories are display groupings, not progress domains). */
export type HintTarget = AppId | "classic";

export function isHintTarget(value: string): value is HintTarget {
  return value === "classic" || isAppId(value);
}

// Charge-if-new + return the hint in one atomic script: SADD's return value
// is the idempotency guard, so a double-click (or a race across two tabs)
// can never charge twice. `hint` is re-checked inside the script — a stale
// availability cache can't charge for a hint that no longer exists. The same
// script also serves ordered Jeopardy ladders: the rung is a field in the
// text/cost hashes and a purchase key in the user's set. Level 1 keeps the
// LEGACY bare id (so every pre-ladder hint, purchase and
// timestamp is level 1), later rungs use `<id>#<n>`. The script enforces
// ordering, the client-confirmed price and the charge atomically; the caller
// resolves a ladder only to render it, never as the authority.
//
// KEYS: [1]=user's hint set [2]=spend hash [3]=app hint catalogue
//       [4]=purchase times [5]=the shared score revision and
//       [6]=the score-lowering in-progress counter (#553, fold-cache.ts);
//       [7]=the admin settings hash (#566 live `paused` + `hintCost`);
//       [8]=the Jeopardy challenge records, for the visibility check ([14]);
//       [9]=the per-hint price hash (classic only; ignored when [15] is "");
//       [10]=per-purchase actual-cost hash;
//       [11..]=the story lock's (solves hash, user record) pair per teammate
//       (#463, #602), when any.
// ARGV: [1]=text field [2]=purchase key [3]=login [4]=fallback price
//       [5]=now (ISO) [6]="1" for a DRY RUN (#464: read, write nothing)
//       [7]=story prerequisite (#463), "" when none — open only if a TEAMMATE
//       holds it and solved it while on this team (#602; see storyLockLua in
//       classic-team.ts); checked before any charge.
//       [8]=the contestant's gross score (#553), "" when hints are free. The
//       charge is refused unless gross − the spend read HERE ≥ cost: the
//       gate's own read is a separate round-trip, so two parallel reveals
//       could both pass it on the same figure and both charge — this re-check
//       is what makes the limit atomic. A hint already in KEYS[1] is exempt
//       (a re-view charges nothing). Gross may be ~10 s stale (the fold's
//       memo) — stale can only mean points not yet counted, conservative,
//       EXCEPT when a score-lowering write landed meanwhile, which [9] catches.
//       The spend side is never stale: read here.
//       [9]=the score revision the gross in [8] was folded under (fold-cache.ts
//       bumps KEYS[5] before and after every score-lowering operation, on any
//       app task, and holds KEYS[6] up while one runs). If the revision has
//       moved, or an operation is running, the gross may be too high: the
//       script answers `stale` before reading the spend or charging, and the
//       caller re-reads and retries once. "" (no gross) skips the check.
//       [10]=the scheduled scoring END as epoch ms (#566), "" when none. The
//       gate checked the window one round-trip earlier; a reveal that passed
//       it just before the end (or the freeze) must still not charge after
//       it, so the script compares Redis's own clock (TIME) to this instant
//       and reads the live `paused` flag from KEYS[7] right before the
//       charge — the closure is enforced where the write happens. Answers
//       `closed` with the reason; an owned hint is exempt (a re-view charges
//       nothing, so there is nothing to close).
//       [11]=the viewer's team slug for the story lock (#602), "" for a team
//       of one.
//       [12]=the price the contestant confirmed, "" when the caller sent none.
//       A purchase is charged that price or not at all: a quote that differs
//       from the live price (an organizer repriced hints after the page
//       rendered) is answered `repriced` with the live price, before any
//       write and without the text. A later rung (ARGV[16] non-empty) also
//       requires a quote — no legacy client knows a ladder. An owned hint is
//       exempt (a re-view charges nothing).
//       [13]=the default hint cost, "" to fall back to [4].
//       [14]="1" when [1] is a Jeopardy challenge: its record in KEYS[8] is
//       read and a HIDDEN challenge's hint is refused as `missing`, the same
//       answer an unknown one gets, before anything else. An owned hint is
//       not exempt: a hidden challenge does not exist, for its buyers too.
//       [15]=cost-hash field ("" when this target has no per-hint prices),
//       which wins over the event-wide price: a rung with an explicit price
//       charges it; a blank one falls through to KEYS[7] `hintCost`.
//       [16]=the previous rung's purchase key ("" for level 1). Level N is
//       buyable only once N-1 is in KEYS[1], so the ladder cannot be skipped.
//       [17]="1" when this viewer already solved the challenge: a solved story
//       step stays open even if its prerequisite is now unsolved.
//
// THE PRICE is resolved here, most specific first: the rung's cost-hash
// field ([15]), then the settings hash's `hintCost` (KEYS[7]), then the
// default [13], then the caller's [4]. The caller's settings read is a
// round-trip old, and the quote check, the affordability check, the charge
// and the verdict must all use the price at the moment of the write. A
// `charged` verdict carries the price as its fourth element.
//
// Every non-preview verdict's third element is the spend TOTAL after the
// call (case-folded, see the script) — what `balance` is derived from.
// A charge/owned verdict's fourth element is the price this call resolved.
// Exported for the live suite only.
export const REVEAL_SCRIPT = `
${CLASSIC_HIDDEN_LUA}
-- Visibility comes first: a hint is refused like an unknown one when the
-- challenge record is gone or hidden, before the lock, the text or any write.
-- A deletion pipeline removes the record before the hint fields, so the
-- record must still exist at commit; a preview (dry run) skips this, like
-- the lock.
if ARGV[6] ~= '1' and ARGV[14] and ARGV[14] ~= '' then
  local rec = redis.call('HGET', KEYS[8], ARGV[14])
  if not rec or classicHidden(rec) then return {'missing'} end
end
-- The story lock (#463) comes next: a locked step's hint is never read. A
-- step this viewer already solved is never locked (matching isLocked).
if ARGV[6] ~= '1' and ARGV[7] and ARGV[7] ~= '' and ARGV[17] ~= '1' then
${storyLockLua(11, 7, 11)}
  if not open then return {'locked'} end
end
-- Existence is a FIELD check, not a read: the text is the protected thing,
-- and a buyer the checks below refuse must not have read it on the way —
-- not even into a Lua local (the contestant secrecy boundary). The admin
-- preview (dry run, #464) is the one path that reads before the checks: it
-- runs behind the admin gate and charges nothing.
if redis.call('HEXISTS', KEYS[3], ARGV[1]) == 0 then return {'missing'} end
-- The AUTHORITATIVE price: the rung's own cost hash field wins over the
-- event-wide fallback, resolved INSIDE the script so an organizer's edit
-- between the page's read and the charge cannot be missed.
local price
if ARGV[15] and ARGV[15] ~= '' then
  price = tonumber(redis.call('HGET', KEYS[9], ARGV[15]) or '')
end
if not price then price = tonumber(redis.call('HGET', KEYS[7], 'hintCost') or '') end
if not price and ARGV[13] and ARGV[13] ~= '' then price = tonumber(ARGV[13]) end
if not price then price = tonumber(ARGV[4]) end
price = price or 0
if ARGV[6] == '1' then
  return {'preview', redis.call('HGET', KEYS[3], ARGV[1]), '0', price}
end
-- The spend total, CASE-FOLDED: one person's purchases can sit under two
-- spellings of their login (a case-only rename), and a single-field read by
-- the session's spelling would undercount. Read once, before the owned
-- check, for both the affordability re-check and the total every verdict
-- returns.
local spent = 0
local all = redis.call('HGETALL', KEYS[2])
local me = string.lower(ARGV[3])
for i = 1, #all, 2 do
  if string.lower(all[i]) == me then spent = spent + (tonumber(all[i + 1]) or 0) end
end
-- An already-owned rung is a FREE re-view (#557). It returns before the
-- stale/quote/ordering checks: nothing is being bought, so a changed price or
-- score cannot refuse it. The visibility check above already ran, so a hidden
-- challenge's text is not re-served to a previous buyer.
if redis.call('SISMEMBER', KEYS[1], ARGV[2]) == 1 then
  return {'owned', redis.call('HGET', KEYS[3], ARGV[1]), spent}
end
-- The live event-wide switch: an organizer can disable hints after the gate
-- passed. An owned re-view above is free; a new purchase must not charge.
-- Absent is the configured default (on), so only an explicit '0' refuses.
if redis.call('HGET', KEYS[7], 'hintsEnabled') == '0' then return {'disabled'} end
-- Scoring window (#566), enforced at the charge boundary: the gate's own
-- check was a separate round-trip, so a reveal that passed it just before
-- the scheduled end (or the freeze) could still charge after it. Redis's
-- clock against ARGV[10] (the end, epoch ms) and the live freeze flag in the
-- settings hash (KEYS[7]) decide HERE. The end wins over the freeze.
if ARGV[10] and ARGV[10] ~= '' then
  local t = redis.call('TIME')
  local nowMs = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
  if nowMs > tonumber(ARGV[10]) then return {'closed', 'ended'} end
end
if redis.call('HGET', KEYS[7], 'paused') == '1' then return {'closed', 'paused'} end
-- The price on the contestant's confirm button: charge it or nothing.
-- A later rung requires the quote (zero is valid); older level-1 clients
-- still omit it. An owned re-view returned above before this check.
if ARGV[16] and ARGV[16] ~= '' and (not ARGV[12] or ARGV[12] == '') then
  return {'repriced', '', spent, price}
end
if ARGV[12] and ARGV[12] ~= '' and tonumber(ARGV[12]) ~= price then
  return {'repriced', '', spent, price}
end
-- The gate read no balance (ARGV[8] is empty) but the live price is positive:
-- the event price was zero at the gate's read and has since been raised, or it
-- moved away and back. Charge it unchecked is never right — ask again, and the
-- next request takes the paid gate. ARGV[4] is deliberately not consulted:
-- it is the earlier read, exactly the value this guard must not trust.
if price > 0 and (not ARGV[8] or ARGV[8] == '') then
  return {'repriced', '', spent, price}
end
-- A score-lowering operation on ANY app task bumps KEYS[5] before its first
-- write and after its last, and holds KEYS[6] up in between. An operation
-- running NOW refuses every purchase, even a free one (no gross or revision
-- to compare), so a reveal cannot interleave with a reset's multi-step
-- cleanup. When ARGV[8] carries a gross folded under ARGV[9], a moved
-- revision also refuses it. Refuse before reading the spend or charging, and
-- let the caller re-read and retry.
if (tonumber(redis.call('GET', KEYS[6]) or '0') or 0) > 0 then return {'stale'} end
if ARGV[9] and ARGV[9] ~= '' and (redis.call('GET', KEYS[5]) or '0') ~= ARGV[9] then
  return {'stale'}
end
-- Ordered ladder: level N exists only after N-1 was bought. The
-- previous key is the legacy bare key for level 2 and the canonical key
-- above it, so a legacy challenge-only purchase counts as hint 1.
if ARGV[16] and ARGV[16] ~= '' and redis.call('SISMEMBER', KEYS[1], ARGV[16]) == 0 then
  return {'order', '', spent}
end
if price > 0 and ARGV[8] and ARGV[8] ~= '' and tonumber(ARGV[8]) - spent < price then
  return {'insufficient', '', spent, price}
end
-- Every check that can refuse has passed: only now is the text read.
local hint = redis.call('HGET', KEYS[3], ARGV[1])
if redis.call('SADD', KEYS[1], ARGV[2]) == 1 then
  redis.call('HINCRBY', KEYS[2], ARGV[3], price)
  redis.call('HSETNX', KEYS[4], ARGV[2], ARGV[5])
  redis.call('HSET', KEYS[10], ARGV[2], price)
  return {'charged', hint, spent + price, price}
end
return {'owned', hint, spent}`;

type RevealResult =
  // `dryRun`: an admin-preview reveal (#464) — nothing was charged or recorded.
  // `cost` is the price THIS reveal resolved and charged the Lua with, so a
  // caller reports the amount actually deducted — never a second
  // `resolveHintConfig()` read that an organizer could have changed in between.
  // `balance` (#553): the contestant's net score AFTER this reveal, clamped
  // at 0 like the board, when the affordability gate read one (a priced hint,
  // not a preview) — so the page can say what is left next to the cost. A
  // LOWER BOUND: gross is the fold's figure, and a solve landing between the
  // fold and the charge is not in it (score awards do not bump the score
  // revision — every solve would otherwise force concurrent buyers to retry).
  // Awards only add, so the figure is never overstated; the page refresh
  // after the reveal shows the live score.
  | { ok: true; hint: string; alreadyOwned: boolean; spent: number; cost: number; balance?: number; dryRun?: true }
  | {
      ok: false;
      error: string;
      missing?: boolean;
      forbidden?: boolean;
      /** The authoritative price the client must re-confirm (#557). */
      repriced?: true;
      cost?: number;
      /** Spend total at the refusal, when the script had already read it. */
      spent?: number;
    };

/** Solves `login` has recorded for `app`, counted straight off the scorer's
 *  `ctf:solves:<target>` hash (fields are `<author>:<challengeId>`). Compared
 *  case-insensitively because GitHub logins are, while the stored field keeps
 *  whatever casing the PR author used. */
async function countSolves(login: string, target: HintTarget): Promise<number> {
  // Classic: the anti-burner gate counts solves on the WHOLE board —
  // the per-player solves hash has one field per solved challenge (#190) —
  // NOT secure-dev's shared
  // `ctf:solves:<target>` hash the default arm below assumes.
  if (target === "classic") {
    const [res] = await upstashPipeline([["HLEN", classicSolvesKey(login)]]);
    return Number(res.result) || 0;
  }
  const [res] = await upstashPipeline([["HKEYS", `ctf:solves:${target}`]]);
  const fields = Array.isArray(res.result) ? (res.result as string[]) : [];
  const prefix = `${login.toLowerCase()}:`;
  return fields.filter((f) => f.toLowerCase().startsWith(prefix)).length;
}

type HintGate =
  /** `balance` is present when the affordability gate ran (a priced hint,
   *  not a preview): the figures `revealHint` reports the resulting score from. */
  | { allowed: true; balance?: HintBalance }
  | { allowed: false; reason: "disabled" }
  // #566: scoring is closed — the manual freeze, or a passed scheduled end
  // (`ended`). A paid reveal lowers the buyer's net, so it closes with
  // scoring exactly as a flag or quiz submit does.
  | { allowed: false; reason: "paused" | "ended" }
  /** The event's hint phase hasn't opened yet. */
  | { allowed: false; reason: "locked"; unlocksAt: string }
  /** Caller hasn't earned enough on this target yet (the anti-burner gate). */
  | { allowed: false; reason: "no-progress"; needed: number; have: number }
  /** Caller cannot pay the price (#553): `have` is their net score, clamped at 0. */
  | { allowed: false; reason: "insufficient"; needed: number; have: number }
  /** A score-lowering admin operation is running somewhere (#553): no gross
   *  can be vouched for until it ends. Closed, and not an affordability answer. */
  | { allowed: false; reason: "busy" }
  /** The balance could not be read at all — a fold or Redis failure (#553).
   *  Closed, like every hint read, but NOT reported as a balance: "you have
   *  0" would be an invented figure. The caller says "try again". */
  | { allowed: false; reason: "unavailable" };

/** The affordability refusal (#553), worded once: the gate and the script's
 *  atomic re-check both end here. */
const notEnough = (needed: number, have: number) => `Not enough points: this hint costs ${needed} and you have ${have}`;

/** The scoring-window refusals (#566/#567), worded once: the gate and the
 *  script's charge-boundary re-check both end here. A pause is temporary,
 *  the end is final — never "until it resumes" for an event that is over. */
const HINTS_PAUSED_MESSAGE = "Scoring is paused right now — hints can't be bought until it resumes";
const HINTS_ENDED_MESSAGE = "Scoring has closed — the event has ended, so hints can no longer be bought";
/** The admin settings hash the script reads the live `paused` flag from
 *  (KEYS[7]). The same key `admin-store.ts` exports as ADMIN_SETTINGS_KEY —
 *  spelled here because this module must stay importable with admin-store
 *  mocked down to `getAdminSettings` (the store's tests do exactly that).
 *  hint-store.test.ts pins the two spellings against each other. */
export const HINT_SETTINGS_KEY = "ctf:admin:settings";

/** Whether `login` already bought a purchase key — the same set membership
 *  the reveal script's SADD guard decides on. Redis trouble reads as NOT
 *  owned (closed: the caller then refuses on price), with the error logged. */
async function ownsPurchase(login: string, key: string): Promise<boolean> {
  try {
    const [res] = await upstashPipeline([["SISMEMBER", userHintsKey(login), key]]);
    if (res.error !== undefined) throw new Error(res.error);
    return Number(res.result) === 1;
  } catch (err) {
    console.error("hint gate: ownership lookup failed:", errorLabel(err));
    return false;
  }
}

/** The authoritative price of one classic rung, plus whether the text exists.
 *  A per-rung price wins over the event-wide fallback (`hintPrice`), and the
 *  reveal script re-reads the same hash field before charging — this read
 *  only feeds the gate and the page. */
async function classicHintPrice(
  id: string,
  level: number,
  fallback: number,
): Promise<{ present: boolean; price: number; explicit: boolean }> {
  const field = hintField(id, level);
  // Presence is a FIELD check: the text is the protected thing and this runs
  // before the purchase checks, so it must never be read here. Fails CLOSED:
  // either a rejected pipeline or a per-command error throws, so `revealHint`
  // refuses with "try again" and never evals the charge script — without the
  // server verifying the hint and its authoritative price, no purchase is safe.
  const [existsRes, costRes] = await upstashPipeline([
    ["HEXISTS", CLASSIC_HINTS_KEY, field],
    ["HGET", CLASSIC_HINT_COSTS_KEY, field],
  ]);
  if (existsRes.error !== undefined) throw new Error(existsRes.error);
  if (costRes.error !== undefined) throw new Error(costRes.error);
  if (Number(existsRes.result) !== 1) return { present: false, price: fallback, explicit: false };
  const raw = Number(costRes.result);
  const explicit = typeof costRes.result === "string" && Number.isInteger(raw) && raw >= 0;
  return { present: true, price: explicit ? raw : fallback, explicit };
}

/** Decides whether `login` may buy a hint on `app` right now. Every gate is
 *  evaluated at READ time (no scheduler on the box), matching how the freeze
 *  and registration windows work. `cost` is the price of the specific rung
 *  (the caller resolves a ladder price before asking); `ownedKey` names the
 *  exact purchase record, so an already-owned rung is exempt from the
 *  affordability gate — a re-view charges nothing. */
export async function hintGate(
  login: string,
  target: HintTarget,
  opts: { dryRun?: boolean; id?: string; cost?: number; ownedKey?: string } = {},
): Promise<HintGate> {
  // Per-target module gate: a target whose module is off has nothing to
  // sell, so the gate refuses. The module READ itself is not the closed
  // side of that — `isModuleLive`/`getEnabledModuleIds` fail OPEN to this
  // deployment's default set on a settings-read failure, same as every
  // other module consumer; only a module that answers "off" is refused
  // here. (The quiz has no hints by design — a question's hint is its
  // choices.)
  const targetModule = target === "classic" ? "classic" : "secure-development";
  if (!(await isModuleLive(targetModule))) {
    return { allowed: false, reason: "disabled" };
  }

  const { enabled, cost, minSolves, unlockAfterMin, scoringStartsAt, paused, scoringEndsAt } =
    await resolveHintConfig();
  if (!enabled) return { allowed: false, reason: "disabled" };
  const price = opts.cost ?? cost;
  // A preview (#464: an admin before launch) is not buying anything, so the
  // time and anti-burner gates — both about when a PURCHASE is fair — do not
  // apply to it. Module-live and hints-enabled still do.
  if (opts.dryRun) return { allowed: true };

  // Scoring window (#566). A purchase lowers the buyer's net, so it is a
  // scoring action and closes with scoring: the manual freeze, and the
  // scheduled END once it has passed (`ended`, so the contestant reads
  // "over", not "try again later" — #567). NOT the not-launched case: the
  // route's launch lock (#464) owns that, and an unset start is also every
  // pre-launch admin preview's state. Before the time/progress/affordability
  // gates on purpose — a closed event answers "closed", not "solve more" or
  // "not enough", and no fold is read for a refusal the schedule already
  // made. The one exemption is a hint this login already owns: a re-view
  // charges nothing, so there is nothing to freeze.
  // The end wins over the freeze (CodeRabbit #568): both at once is still
  // the end of the event, and "until it resumes" would be a false promise.
  const closedBecause = scoringEnded(Date.now(), scoringEndsAt) ? "ended" : paused ? "paused" : null;
  if (closedBecause) {
    const owned = opts.ownedKey ?? (opts.id ? hintPurchaseKey(target, opts.id, 1) : null);
    if (owned && (await ownsPurchase(login, owned))) return { allowed: true };
    return { allowed: false, reason: closedBecause };
  }

  // Time phase: only meaningful once the organizer has set a scoring start.
  if (unlockAfterMin > 0 && scoringStartsAt) {
    const startMs = Date.parse(scoringStartsAt);
    if (Number.isFinite(startMs)) {
      const opensMs = startMs + unlockAfterMin * 60_000;
      if (Date.now() < opensMs) {
        return { allowed: false, reason: "locked", unlocksAt: new Date(opensMs).toISOString() };
      }
    }
  }

  // Progress gate. Redis trouble fails CLOSED here (unlike the scoring freeze,
  // which must never drop live submissions): a hint is a paid reveal, so the
  // safe failure is "no hint", not "free hint for an unverified account".
  if (minSolves > 0) {
    let have: number;
    try {
      have = await countSolves(login, target);
    } catch (err) {
      console.error("hint gate: solve lookup failed:", errorLabel(err));
      return { allowed: false, reason: "no-progress", needed: minSolves, have: 0 };
    }
    if (have < minSolves) return { allowed: false, reason: "no-progress", needed: minSolves, have };
  }

  // Affordability (#553). The board floors a net score at 0, so without this
  // a contestant at 5 pts could buy a 10-pt hint and have the difference
  // quietly forgiven. `hintBalance` is the folded all-module total net of
  // spend — the figure the leaderboard shows — with the spend read fresh.
  // Fails CLOSED like the progress gate: an unreadable balance is "no hint",
  // never "free hint". After the progress gate on purpose: a burner is told
  // about solves, not points, and the fold is not read for a refusal the
  // cheaper gate already made. An owned rung is exempt when the caller names
  // it — a re-view charges nothing (the script's `owned` branch), so the
  // price is not its business; checked only on a short balance, so the common
  // path costs no extra round-trip.
  if (price > 0) {
    let balance: HintBalance;
    try {
      balance = await hintBalance(login);
    } catch (err) {
      // A reset or module switch mid-flight on some app task: not a balance
      // answer, and the contestant is told what is going on. By NAME — the
      // tests reload modules, and a class identity does not survive that.
      if (err instanceof Error && err.name === "ScoreLoweringInProgress") return { allowed: false, reason: "busy" };
      // Closed — but as "could not check", not as a balance of 0: the
      // contestant may well have the points, the server just cannot verify it.
      console.error("hint gate: balance lookup failed:", errorLabel(err));
      return { allowed: false, reason: "unavailable" };
    }
    // An explicit rung price is re-checked by REVEAL_SCRIPT against the live
    // price, which can move between this read and the charge; refusing here
    // would use the earlier figure. The event-price path keeps this gate
    // because the script receives no confirmed rung price for it.
    if (balance.net < price && opts.cost === undefined) {
      const key = opts.ownedKey ?? (opts.id ? `${target}/${opts.id}` : null);
      if (key && (await ownsPurchase(login, key))) return { allowed: true, balance };
      return { allowed: false, reason: "insufficient", needed: price, have: Math.max(0, balance.net) };
    }
    return { allowed: true, balance };
  }

  return { allowed: true };
}

type ClassicLock = { prereq: string; lockKeys: string[]; lockTeam: string; selfSolved: boolean };

const NO_CLASSIC_LOCK: ClassicLock = { prereq: "", lockKeys: [], lockTeam: "", selfSolved: false };

/** Resolves classic visibility and story-lock state before `classicHintPrice`
 *  and `hintGate` run, so hidden, story-locked, and unknown ids all answer
 *  `missing` without leaking existence or price through an affordability refusal. */
async function resolveClassicAccess(
  login: string,
  id: string,
): Promise<{ ok: true; lock: ClassicLock } | { ok: false; result: RevealResult }> {
  try {
    const [stories, records] = await Promise.all([listStories(), readChallengeRecords()]);
    const nowMs = Date.now();
    const record = records.find((c) => c.id === id);
    if (!record || !isChallengeVisible(record, nowMs)) {
      return { ok: false, result: { ok: false, missing: true, error: "No hint available for this challenge" } };
    }
    const visible = new Set(records.filter((c) => isChallengeVisible(c, nowMs)).map((c) => c.id));
    const pos = storyPositions(stories, visible).get(id);
    if (!pos?.prereq) return { ok: true, lock: NO_CLASSIC_LOCK };
    const [solved, lock] = await Promise.all([getTeamClassicSolvedIds(login), teamLockKeys(login)]);
    const selfSolved = solved.has(id);
    if (!selfSolved && !solved.has(pos.prereq)) {
      return { ok: false, result: { ok: false, missing: true, error: "No hint available for this challenge" } };
    }
    return { ok: true, lock: { prereq: pos.prereq, lockKeys: lock.keys, lockTeam: lock.team, selfSolved } };
  } catch (err) {
    console.error("Hint reveal: story lock lookup failed (failing closed):", errorLabel(err));
    return { ok: false, result: { ok: false, error: "Hint reveal failed. Try again" } };
  }
}

export async function revealHint(
  login: string,
  target: string,
  id: string,
  opts: { dryRun?: boolean; level?: number; quotedCost?: number } = {},
): Promise<RevealResult> {
  const dryRun = opts.dryRun === true;
  const level = opts.level ?? 1;
  const quoted = opts.quotedCost === undefined ? "" : String(opts.quotedCost);
  // Fails CLOSED: unlike the scoring freeze, a settings-read error here must
  // never let a purchase through unpriced/ungated — `resolveHintConfig`'s
  // `getAdminSettings` throws on any read failure (transport or per-command),
  // which propagates out of this function uncaught, so no charge is ever
  // attempted. See docs/reviewing.md's fail-direction table.
  const { enabled, cost, scoringEndsAt } = await resolveHintConfig();
  if (!enabled) return { ok: false, error: "Hints are not enabled" };
  if (!isHintTarget(target)) return { ok: false, error: "Unknown app" };
  if (!CHALLENGE_ID_RE.test(id)) return { ok: false, error: "Invalid challenge id" };
  if (!Number.isInteger(level) || level < 1 || level > HINT_LEVELS_MAX) {
    return { ok: false, missing: true, error: "No hint available for this challenge" };
  }
  // Ladders are a Jeopardy feature; ai and secure-development keep
  // their single hint, so a level above 1 is indistinguishable from a guess.
  if (target !== "classic" && level !== 1) {
    return { ok: false, missing: true, error: "No hint available for this challenge" };
  }

  let price = cost;
  // Only an explicit rung price is authoritative enough to override the gate's
  // own fresh settings read. A rung without one falls back to the event price,
  // and passing the earlier read here would freeze affordability at a price
  // the organizer may have since lowered. The script resolves the live price
  // itself for the charge; the gate must judge the same one.
  let gateCost: number | undefined;
  let classicLock: ClassicLock = NO_CLASSIC_LOCK;
  if (target === "classic") {
    if (!dryRun) {
      const access = await resolveClassicAccess(login, id);
      if (!access.ok) return access.result;
      classicLock = access.lock;
    }
    let resolved: { present: boolean; price: number; explicit: boolean };
    try {
      resolved = await classicHintPrice(id, level, cost);
    } catch (err) {
      console.error("Hint reveal: hint lookup failed:", errorLabel(err));
      return { ok: false, error: "Hint reveal failed. Try again" };
    }
    if (!resolved.present) {
      return { ok: false, missing: true, error: "No hint available for this challenge" };
    }
    price = resolved.price;
    if (resolved.explicit) gateCost = resolved.price;
  }
  // The scheduled end as the script will compare it (#566): epoch ms, or
  // null when none is set / it does not parse (no end = no end, as
  // `outsideWindow` reads it).
  const endsAtParsed = scoringEndsAt ? Date.parse(scoringEndsAt) : NaN;
  const endsAtMs = Number.isFinite(endsAtParsed) ? endsAtParsed : null;

  // One attempt = gate, story lock, script. Re-run ONCE when the script
  // answers `stale` (a score-lowering write on some app task landed between
  // the gate's fold and the charge): the second attempt folds afresh under
  // the new revision. Twice stale is an event in the middle of a reset — tell
  // the contestant to try again rather than spin.
  return attemptReveal(login, target, id, level, price, gateCost, dryRun, endsAtMs, quoted, classicLock, false);
}

/** The refusal for a purchase whose confirmed price is no longer the price:
 *  nothing charged, and the current price to confirm again. */
function repricedResult(price: number, spent?: number): RevealResult {
  return {
    ok: false,
    repriced: true,
    cost: price,
    ...(spent !== undefined ? { spent } : {}),
    error: hintRepricedCopy(price),
  };
}

async function attemptReveal(
  login: string,
  target: HintTarget,
  id: string,
  level: number,
  price: number,
  gateCost: number | undefined,
  dryRun: boolean,
  endsAtMs: number | null,
  quoted: string,
  classicLock: ClassicLock,
  retried: boolean,
): Promise<RevealResult> {
  const purchase = hintPurchaseKey(target, id, level);
  let attemptLock = classicLock;
  // Gate BEFORE the charge script. Enforced here (not just in the route) so
  // every caller goes through it — the UI hides locked hints, but the API is
  // the boundary that actually decides.
  const gate = await hintGate(login, target, { dryRun, cost: gateCost, ownedKey: purchase });
  if (!gate.allowed) {
    // #566/#567: a closed event, worded apart — a pause is temporary, the
    // end is final — and `forbidden` so the route answers 403 like a submit.
    if (gate.reason === "paused") return { ok: false, forbidden: true, error: HINTS_PAUSED_MESSAGE };
    if (gate.reason === "ended") return { ok: false, forbidden: true, error: HINTS_ENDED_MESSAGE };
    if (gate.reason === "locked") {
      return { ok: false, forbidden: true, error: `Hints unlock at ${gate.unlocksAt}` };
    }
    if (gate.reason === "no-progress") {
      return {
        ok: false,
        forbidden: true,
        error: `Solve ${gate.needed} challenge${gate.needed === 1 ? "" : "s"} on this target before buying its hints (you have ${gate.have})`,
      };
    }
    if (gate.reason === "insufficient") {
      // A stale quote is answered with the current price first: the
      // contestant confirmed a different figure, and "not enough points" at
      // a price they never saw is no answer. The next request, quoting the
      // new price, gets the affordability refusal if it still applies.
      if (quoted !== "" && Number(quoted) !== gate.needed) return repricedResult(gate.needed);
      return { ok: false, forbidden: true, error: notEnough(gate.needed, gate.have) };
    }
    if (gate.reason === "busy") {
      return { ok: false, error: "Scores are being updated. Try again in a moment" };
    }
    if (gate.reason === "unavailable") {
      return { ok: false, error: "Couldn't check your score right now. Try again" };
    }
    return { ok: false, error: "Hints are not enabled" };
  }

  // The early access check before the gate prevents existence and price
  // disclosure, but the gate's round trips leave a window for a story edit.
  // Re-read after the gate, immediately before the script, so the prerequisite
  // sent to Lua is current; a retry therefore re-resolves too.
  if (target === "classic" && !dryRun) {
    const access = await resolveClassicAccess(login, id);
    if (!access.ok) return access.result;
    attemptLock = access.lock;
  }

  const { prereq, lockKeys, lockTeam, selfSolved } = attemptLock;

  const field = target === "classic" ? hintField(id, level) : id;
  const previous = level > 1 ? hintPurchaseKey(target, id, level - 1) : "";
  // Only classic has per-hint prices; an empty cost field tells the script to
  // use the event-wide fallback (and skips a cost-hash read for ai).
  const costField = target === "classic" ? field : "";

  let verdict: unknown;
  try {
    verdict = await upstashEval(
      REVEAL_SCRIPT,
      [
        userHintsKey(login),
        HINTS_SPENT_KEY,
        hintHashKey(target),
        userHintTimesKey(login),
        SCORE_REV_KEY,
        SCORE_LOWERING_KEY,
        // KEYS[7]: the settings hash, for the live `paused` flag and the
        // event-wide price at the charge boundary (#566).
        HINT_SETTINGS_KEY,
        // KEYS[8]: the Jeopardy records, for the visibility check (ARGV[14]).
        CLASSIC_CHALLENGES_KEY,
        // KEYS[9]: per-rung prices; KEYS[10]: what each purchase actually
        // charged, which the metrics tab sums per level.
        CLASSIC_HINT_COSTS_KEY,
        userHintCostsKey(login),
        ...lockKeys,
      ],
      [
        field,
        purchase,
        login,
        price,
        new Date().toISOString(),
        dryRun ? "1" : "0",
        prereq,
        // ARGV[8]: the gross the gate read, for the script's atomic re-check;
        // ARGV[9]: the score revision it was folded under. Absent (free hint
        // / preview) the script skips both.
        gate.balance ? gate.balance.gross : "",
        gate.balance ? gate.balance.rev : "",
        // ARGV[10]: the scheduled end as epoch ms, compared to Redis's clock
        // right before the charge (#566). "" when no end is set.
        endsAtMs === null ? "" : String(endsAtMs),
        // ARGV[11]: the viewer's team slug for the story lock, "" for a team
        // of one (#602).
        lockTeam,
        // ARGV[12]: the price the contestant confirmed, "" when none was sent.
        quoted,
        // ARGV[13]: the default price, for a settings hash with none.
        String(HINT_COST),
        // ARGV[14]: check the Jeopardy challenge's visibility (the challenge id, or "" for non-classic).
        target === "classic" ? id : "",
        // ARGV[15]: the rung's cost-hash field, "" for targets without
        // per-hint prices; ARGV[16]: the previous rung, "" for level 1;
        // ARGV[17]: this viewer already solved the challenge.
        costField,
        previous,
        selfSolved ? "1" : "0",
      ],
    );
  } catch (err) {
    console.error("Hint reveal failed:", errorLabel(err));
    return { ok: false, error: "Hint reveal failed. Try again" };
  }

  const [status, hint, spent, chargedPrice] = Array.isArray(verdict) ? (verdict as unknown[]) : [];
  const scriptPrice = Number(chargedPrice);
  const effectivePrice = Number.isFinite(scriptPrice) && scriptPrice >= 0 ? scriptPrice : price;
  if (status === "missing") {
    return { ok: false, missing: true, error: "No hint available for this challenge" };
  }
  // Exactly a missing hint (CodeRabbit #470): a distinct refusal would
  // confirm that a guessed id is a locked story step.
  if (status === "locked") {
    return { ok: false, missing: true, error: "No hint available for this challenge" };
  }
  // The score revision moved between the gate's fold and the charge (ARGV[9]):
  // the gross may be too high. Fold again under the new revision, once.
  if (status === "stale") {
    if (!retried) {
      return attemptReveal(login, target, id, level, price, gateCost, dryRun, endsAtMs, quoted, classicLock, true);
    }
    return { ok: false, error: "Your score changed while buying this hint. Try again" };
  }
  // Skipping a rung is refused atomically: hint N only follows N-1.
  if (status === "order") {
    return { ok: false, forbidden: true, error: "Buy the previous hint first" };
  }
  // The contestant confirmed a price that no longer matches the authoritative
  // one (#557). Nothing was charged and the text was not read.
  if (status === "repriced") {
    return repricedResult(effectivePrice, Number(spent) || undefined);
  }
  // The script's charge-boundary window check (#566): the gate passed a
  // round-trip ago, the end (or the freeze) landed since. Same two messages
  // the gate gives; nothing was written.
  if (status === "closed") {
    return { ok: false, forbidden: true, error: hint === "ended" ? HINTS_ENDED_MESSAGE : HINTS_PAUSED_MESSAGE };
  }
  if (status === "disabled") return { ok: false, error: "Hints are not enabled" };
  // The script's own re-check lost a race to a parallel purchase (ARGV[8]):
  // the same refusal the gate gives, from the spend the script actually saw.
  if (status === "insufficient") {
    const have = gate.balance ? Math.max(0, gate.balance.gross - (Number(spent) || 0)) : 0;
    return { ok: false, forbidden: true, error: notEnough(effectivePrice, have) };
  }
  if (status === "preview" && typeof hint === "string") {
    return { ok: true, hint, alreadyOwned: false, spent: 0, cost: effectivePrice, dryRun: true };
  }
  if ((status === "charged" || status === "owned") && typeof hint === "string") {
    const alreadyOwned = status === "owned";
    // The resulting score (#553): the gate's gross less the spend total the
    // SCRIPT saw after this reveal (post-charge, case-folded) — not the gate's
    // own earlier read, which a parallel reveal may have outdated. Clamped
    // like the board. Absent when no balance was read (a free hint), and for
    // an owned re-view: the script returns before its revision check, so the
    // gate's gross may already be stale.
    const balance = gate.balance && !alreadyOwned ? Math.max(0, gate.balance.gross - (Number(spent) || 0)) : undefined;
    return {
      ok: true,
      hint,
      alreadyOwned,
      spent: Number(spent) || 0,
      // What the script charged, read at the write; the caller's resolved
      // figure when the verdict does not carry one (an owned re-view).
      // A re-view reports the configured price for compatibility with the
      // single-hint API, but the caller only acknowledges a deduction when
      // `alreadyOwned` is false.
      cost: effectivePrice,
      ...(balance !== undefined ? { balance } : {}),
    };
  }
  return { ok: false, error: "Hint reveal failed. Try again" };
}

type ViewerHints = {
  /** Bought hints with their texts, grouped by app and keyed by challenge id. */
  purchased: Partial<Record<AppId, Record<string, string>>>;
  /** Bought CLASSIC level-1 hints, keyed by challenge id (#190). Kept for
   *  callers that predate ladders; `classicLevels` carries every rung. */
  classic: Record<string, string>;
  /** Bought CLASSIC hints by challenge id and level. */
  classicLevels: Record<string, Record<number, string>>;
  /** Total penalty points. */
  spent: number;
  /** Hints bought (purchases, not points). */
  count: number;
};

function emptyViewerHints(): ViewerHints {
  return {
    purchased: Object.create(null) as ViewerHints["purchased"],
    classic: Object.create(null) as ViewerHints["classic"],
    classicLevels: Object.create(null) as ViewerHints["classicLevels"],
    spent: 0,
    count: 0,
  };
}

export async function getViewerHints(login: string): Promise<ViewerHints> {
  // Cheap capability check first — no credentials means no settings read.
  if (!HINTS_AVAILABLE) return emptyViewerHints();
  if (!(await resolveHintConfig()).enabled) return emptyViewerHints();

  const [members, spentRes] = await upstashPipeline([
    ["SMEMBERS", userHintsKey(login)],
    ["HGET", HINTS_SPENT_KEY, login],
  ]);
  // A per-command error throws like a transport failure: read as data it
  // would be "owns nothing, spent 0", which offers an owner their own hint
  // as unbought and overstates their net score.
  const failed = members.error ?? spentRes.error;
  if (failed) throw new Error(`viewer hint read failed: ${failed}`);
  const owned = (Array.isArray(members.result) ? (members.result as string[]) : []).flatMap((member) => {
    const parsed = parseHintPurchaseKey(member);
    if (!parsed || !isHintTarget(parsed.target)) return [];
    return [{ target: parsed.target, id: parsed.id, level: parsed.level }];
  });
  const spent = Number(spentRes.result) || 0;

  const purchased = Object.create(null) as ViewerHints["purchased"];
  const classic = Object.create(null) as ViewerHints["classic"];
  const classicLevels = Object.create(null) as ViewerHints["classicLevels"];
  if (owned.length > 0) {
    const replies = await upstashPipeline(
      owned.map(({ target, id, level }) => [
        "HGET",
        hintHashKey(target),
        target === "classic" ? hintField(id, level) : id,
      ]),
    );
    const textError = replies.find((r) => r.error)?.error;
    if (textError) throw new Error(`viewer hint text read failed: ${textError}`);
    const texts = replies.map(({ result }) => (typeof result === "string" && result ? result : null));
    owned.forEach(({ target, id, level }, i) => {
      const text = texts[i];
      // A hint deleted after purchase just drops out of the reveal list.
      if (!text) return;
      if (target === "classic") {
        let levels = Object.hasOwn(classicLevels, id) ? classicLevels[id] : undefined;
        if (!levels) {
          levels = Object.create(null) as Record<number, string>;
          classicLevels[id] = levels;
        }
        levels[level] = text;
        if (level === 1) classic[id] = text;
      } else {
        let byId = Object.hasOwn(purchased, target) ? purchased[target] : undefined;
        if (!byId) {
          byId = Object.create(null) as Record<string, string>;
          purchased[target] = byId;
        }
        byId[id] = text;
      }
    });
  }

  return {
    purchased,
    classic,
    classicLevels,
    spent,
    count: owned.length,
  };
}

/** The ordered ladder's rungs and current prices, with no text — the page
 *  renders owned texts from `getViewerHints` and never receives an unpurchased
 *  one. Degrades to [] exactly like `getClassicHintIds`, so a Redis blip costs
 *  the hint layer, never the challenge. */
export async function getClassicHintLadder(
  id: string,
  fallbackCost: number,
): Promise<{ level: number; price: number }[]> {
  if (!HINTS_AVAILABLE) return [];
  try {
    // Existence and price are FIELD reads: the ladder must never pull an
    // unpurchased rung's text into this process just to learn it exists.
    const fields = Array.from({ length: HINT_LEVELS_MAX }, (_, i) => hintField(id, i + 1));
    const reads = await upstashPipeline(
      fields.flatMap((field) => [
        ["HEXISTS", CLASSIC_HINTS_KEY, field],
        ["HMGET", CLASSIC_HINT_COSTS_KEY, field],
      ]),
    );
    const rungs: { level: number; price: number }[] = [];
    for (let level = 1; level <= HINT_LEVELS_MAX; level += 1) {
      const exists = reads[(level - 1) * 2];
      const costRead = reads[(level - 1) * 2 + 1];
      if (exists.error !== undefined) throw new Error(exists.error);
      if (costRead.error !== undefined) throw new Error(costRead.error);
      if (Number(exists.result) !== 1) break;
      const entry = Array.isArray(costRead.result) ? costRead.result[0] : null;
      const raw = typeof entry === "number" ? entry : typeof entry === "string" ? Number(entry) : NaN;
      const cost = Number.isInteger(raw) && raw >= 0 ? raw : null;
      rungs.push({ level, price: hintPrice(cost, fallbackCost) });
    }
    return rungs;
  } catch (err) {
    console.error("Classic hint ladder fetch failed:", errorLabel(err));
    return [];
  }
}
/** Which classic challenge ids have a hint — public shape (no text), for the
 *  board's 💡 markers and the challenge page's purchase affordance. Degrades
 *  to [] on any failure so the board renders without the hint layer. */
export async function getClassicHintIds(): Promise<string[]> {
  if (!HINTS_AVAILABLE) return [];
  if (!(await isModuleLive("classic"))) return [];
  try {
    if (!(await resolveHintConfig()).enabled) return [];
    const [res] = await upstashPipeline([["HKEYS", CLASSIC_HINTS_KEY]]);
    const ids = new Set<string>();
    if (Array.isArray(res.result)) {
      for (const field of res.result) {
        if (typeof field !== "string") continue;
        const parsed = parseHintField(field);
        if (parsed) ids.add(parsed.id);
      }
    }
    return [...ids];
  } catch (err) {
    // The try now covers resolveHintConfig (→ getAdminSettings) as well as
    // the HKEYS read: a transient settings-read error used to reject
    // OUTSIDE this catch, which rejected the whole Promise.all callers run
    // it under (the /flags page) and 500'd the public board instead
    // of degrading like every other read here.
    console.error("Classic hint availability fetch failed:", errorLabel(err));
    return [];
  }
}
