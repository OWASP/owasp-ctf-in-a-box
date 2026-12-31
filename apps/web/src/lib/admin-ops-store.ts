import "server-only";
import { assertPipelineOk, parseScanPage, upstashEval, upstashPipeline } from "@/lib/upstash";
import { ADMIN_AUDIT_KEY, AUDIT_CAP, resetEvent, scanDelByPrefix } from "@/lib/admin-store";
import { ADMIN_GRANTS_KEY, isAdminGrantee } from "@/lib/admin-grants";
import { ADMIN_CODE_PREFIX, ADMIN_GRANT_GEN_KEY } from "@/lib/admin-claim";
import { RESET_CODE_PREFIX } from "@/lib/password-reset";
import { AUTH_PREFIX } from "@/lib/auth-store/keys";
import type { AuditActor } from "@/lib/admin-audit-keys";
import { PLAYER_ID_RE, displayNameOf, getPlayerProfiles } from "@/lib/player";
import { rateLimitKeysFor } from "@/lib/rate-limit-store";
import { beginScoreLowering, endScoreLowering } from "@/lib/leaderboard/fold-cache";
import { sumAttempts } from "@/lib/attempt-row";
import { logActivity } from "@/lib/activity-log";
import { clearPlayerRecentSolves, snapshotPlayerFeedContext } from "@/lib/recent-solves";
import { errorLabel } from "@/lib/error-label";
import { OpsValidationError } from "@/lib/ops-errors";
import { auth } from "@/lib/auth";
import {
  type TakenLink,
  getGithubLink,
  isReleasedAndBlocked,
  releaseGithubLink,
  restoreGithubLink,
  takeGithubLink,
} from "@/lib/github-link";
import { holdScores, releaseScoreHold, restoreAfterFailedDelete } from "@/lib/score-hold";
import { currentUsername, hasPassword, renameUsername } from "@/lib/username-store";
import { unlinkGithubBlockReason } from "@/lib/unlink-github";
import { USERNAME_COPY } from "@/lib/username-rules";
import { resolveTeamMaxMembers } from "@/lib/team-store";
import { playersLabel } from "@/lib/team-limits";
import {
  HINTS_SPENT_KEY,
  membersKey,
  teamKey,
  userHintCostsKey,
  userHintTimesKey,
  userHintsKey,
  userKey,
} from "@/lib/team-keys";
import {
  QUIZ_ANSWERED_KEY,
  QUIZ_LAST_AT_KEY,
  QUIZ_POINTS_KEY,
  quizAnswersKey,
  quizAttemptsKey,
} from "@/lib/quiz-keys";
import {
  CLASSIC_SOLVECOUNT_KEY,
  CLASSIC_LAST_AT_KEY,
  CLASSIC_SOLVED_KEY,
  CLASSIC_POINTS_KEY,
  classicAttemptsKey,
  classicOpenedKey,
  classicSolvesKey,
} from "@/lib/classic-keys";

/**
 * Per-contestant and per-team support operations for a LIVE event.
 *
 * The master reset wipes the whole event, so without these operations the
 * answer to "one person is wedged, mid-event" would be either *do nothing*
 * or *wipe everyone*. Everything here is the missing middle: act on one
 * contestant, or one team, without touching anybody else.
 *
 * Every function takes `actor` and writes an audit line naming BOTH the actor
 * (their player id and name) and the target (a player id, or a team slug).
 * Support actions are precisely the ones that have to be explicable
 * afterwards — "who deleted that team, and when" is a question that gets
 * asked after an event, not during it.
 *
 * Callers gate on `requireAdmin`. Nothing here re-checks authorization: these
 * are the privileged primitives, and giving them a second, weaker opinion
 * about who may call them is how the two checks drift apart.
 */

export { OpsValidationError } from "@/lib/ops-errors";

/** Team slugs are produced by `slugify` in team-store: lowercase alphanumerics
 *  and single hyphens, 40 chars max. Validated here because these keys are
 *  built by interpolation, and an unvalidated slug is how a `*` reaches a
 *  pattern or a `:` invents a key namespace. */
const SLUG_RE = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,39}$/;

/** A player id as the stores key it: matched exactly, never lowercased or
 *  trimmed, because a near-miss names a different (or no) player. A GitHub
 *  login is refused here. */
export function requirePlayerId(value: unknown): string {
  if (typeof value !== "string" || !PLAYER_ID_RE.test(value)) {
    throw new OpsValidationError("id", "invalid player id");
  }
  return value;
}

function requireSlug(slug: string): string {
  const normalized = slug.trim().toLowerCase();
  if (!SLUG_RE.test(normalized)) {
    throw new OpsValidationError("slug", `'${slug}' is not a team slug`);
  }
  return normalized;
}

/** Best-effort: every caller has already committed its write, so a failed
 *  audit line is logged and the operation still reports what it did. A 503
 *  there would send the organizer to retry something that already happened. */
async function audit(action: string, actor: AuditActor, detail: Record<string, unknown>): Promise<void> {
  // The line's own fields win over a detail key of the same name (see
  // writeAdminAudit in admin-store.ts).
  const entry = { at: new Date().toISOString(), by: actor.id, name: actor.name, action };
  const line = JSON.stringify({ ...entry, ...detail, ...entry });
  try {
    assertPipelineOk(
      await upstashPipeline([
        ["LPUSH", ADMIN_AUDIT_KEY, line],
        ["LTRIM", ADMIN_AUDIT_KEY, 0, AUDIT_CAP - 1],
      ]),
      `audit ${action}`,
    );
  } catch (err) {
    console.error(`[admin-ops] audit write failed for ${action}`, errorLabel(err));
  }
}

// --- read -------------------------------------------------------------------

export type UserDetail = {
  id: string;
  /** Display name from the account store, or the short-id fallback when the
   *  player has no account row. */
  name: string;
  /** null when this player is on no team. `joinedAt` is when they joined THIS
   *  team, and is null for a record written before the field existed. */
  team: { slug: string; name: string; captain: string | null; isCaptain: boolean; joinedAt: string | null } | null;
  /** First time this player was ever on a team — the funnel's conversion moment.
   *  Survives leaving, being removed, and their team being
   *  disbanded; null for a contestant who converted before the field existed. */
  firstTeamAt: string | null;
  quiz: { answered: number; points: number; attempts: number };
  classic: { solved: number; points: number; attempts: number };
  /** Secure Development solves, counted from `ctf:solves:<target>`. */
  secureDev: { solves: number };
  hints: { bought: number; spent: number };
  /** The GitHub account linked to this player (`ctf:link:user:<id>`), or null.
   *  `linkedAt` is epoch ms, null for a link written without a time. */
  github: { login: string; linkedAt: number | null } | null;
  /** True when the player has a `github` account row, with or without a
   *  recorded link. A link refused at its callback leaves a row and no
   *  link, and only Unlink GitHub removes it. */
  githubAccount: boolean;
  /** True when no key anywhere mentions this player — a signed-in player
   *  with nothing yet, worth saying so plainly instead of rendering a page of
   *  zeroes. */
  known: boolean;
  /** A username and a credential password, so Support can disable Unlink
   *  GitHub before the confirm dialog. Null when that read failed: the rest
   *  of the card does not depend on these flags, and unlinkGithub rechecks. */
  hasUsername: boolean | null;
  hasPassword: boolean | null;
};

/** Username and password for the Unlink GitHub disable. A failed read
 *  returns null flags so lookupUser can still answer the rest of the card. */
async function unlinkSignIn(player: string): Promise<{ hasUsername: boolean | null; hasPassword: boolean | null }> {
  try {
    return {
      hasUsername: Boolean(await currentUsername(player)),
      hasPassword: await hasPassword(player),
    };
  } catch (err) {
    console.error("[admin-ops] lookup unlink eligibility failed", errorLabel(err));
    return { hasUsername: null, hasPassword: null };
  }
}

function hashLen(result: unknown): number {
  // Upstash returns a hash as a flat [field, value, field, value, ...] array.
  return Array.isArray(result) ? Math.floor(result.length / 2) : 0;
}

/** SCAN every `ctf:solves:<target>` hash and count fields belonging to
 *  `player`. Fields are `<playerId>:<challengeId>`; a player id holds no `:`
 *  (PLAYER_ID_RE), so the `"<playerId>:"` prefix match is exact. */
async function countSecureDevSolves(player: string): Promise<number> {
  let cursor = "0";
  let total = 0;
  const prefix = `${player}:`;
  do {
    const [scan] = await upstashPipeline([
      ["SCAN", cursor, "MATCH", "ctf:solves:*", "COUNT", 1000],
    ]);
    // Throws rather than ending the walk on a failed page. This
    // count is shown to an organizer deciding whether to wipe a contestant's
    // progress, so a truncated walk understates what is about to be deleted.
    const [next, keys] = parseScanPage(scan, "count secure-dev solves");
    cursor = next;
    if (keys.length) {
      // The HKEYS replies BECOME the count, so a failed one silently
      // understates what the organizer is about to delete.
      const replies = assertPipelineOk(
        await upstashPipeline(keys.map((k) => ["HKEYS", k])),
        "count secure-dev solves",
      );
      for (const reply of replies) {
        const fields = Array.isArray(reply.result) ? (reply.result as string[]) : [];
        total += fields.filter((f) => f.startsWith(prefix)).length;
      }
    }
  } while (cursor !== "0");
  return total;
}

/**
 * Everything the organizer needs to see about one contestant before deciding
 * what to do to them. Read-only, and the first thing a support flow needs.
 */
export async function lookupUser(rawId: unknown): Promise<UserDetail> {
  const player = requirePlayerId(rawId);

  // A per-command error throws: read past, it is a zero on the card.
  const [
    teamRes,
    quizAnswers,
    quizAttempts,
    quizPoints,
    quizAnswered,
    classicSolves,
    classicAttempts,
    classicPoints,
    classicSolved,
    hintsBought,
    hintsSpent,
  ] = assertPipelineOk(
    await upstashPipeline([
      ["HMGET", userKey(player), "team", "joinedAt", "firstTeamAt"],
      ["HGETALL", quizAnswersKey(player)],
      ["HGETALL", quizAttemptsKey(player)],
      ["HGET", QUIZ_POINTS_KEY, player],
      ["HGET", QUIZ_ANSWERED_KEY, player],
      ["HGETALL", classicSolvesKey(player)],
      ["HGETALL", classicAttemptsKey(player)],
      ["HGET", CLASSIC_POINTS_KEY, player],
      ["HGET", CLASSIC_SOLVED_KEY, player],
      ["SCARD", userHintsKey(player)],
      ["HGET", HINTS_SPENT_KEY, player],
    ]),
    "lookup user",
  );

  const [rawSlug, rawJoinedAt, rawFirstTeamAt] = Array.isArray(teamRes.result)
    ? (teamRes.result as (string | null)[])
    : [];
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  const slug = str(rawSlug);
  const firstTeamAt = str(rawFirstTeamAt);
  let team: UserDetail["team"] = null;
  if (slug) {
    const [nameRes, captainRes] = assertPipelineOk(
      await upstashPipeline([
        ["HGET", teamKey(slug), "name"],
        ["HGET", teamKey(slug), "captain"],
      ]),
      "lookup user team",
    );
    const captain = typeof captainRes.result === "string" ? captainRes.result : null;
    team = {
      slug,
      name: typeof nameRes.result === "string" && nameRes.result ? nameRes.result : slug,
      captain,
      isCaptain: captain === player,
      joinedAt: str(rawJoinedAt),
    };
  }

  const secureDevSolves = await countSecureDevSolves(player);
  const github = await getGithubLink(player);
  const { internalAdapter } = await auth.$context;
  const githubAccount = (await internalAdapter.findAccounts(player)).some((a) => a.providerId === "github");
  const profile = (await getPlayerProfiles([player])).get(player);
  const quizAnsweredCount = hashLen(quizAnswers.result);
  const classicSolvedCount = hashLen(classicSolves.result);
  const hintsBoughtCount = Number(hintsBought.result) || 0;
  const quizAttemptCount = sumAttempts(quizAttempts.result);
  const classicAttemptCount = sumAttempts(classicAttempts.result);
  const signIn = await unlinkSignIn(player);

  return {
    id: player,
    name: profile?.name ?? displayNameOf({ id: player }),
    team,
    firstTeamAt,
    quiz: {
      answered: Number(quizAnswered.result) || quizAnsweredCount,
      points: Number(quizPoints.result) || 0,
      attempts: quizAttemptCount,
    },
    classic: {
      solved: Number(classicSolved.result) || classicSolvedCount,
      points: Number(classicPoints.result) || 0,
      attempts: classicAttemptCount,
    },
    secureDev: { solves: secureDevSolves },
    hints: { bought: hintsBoughtCount, spent: Number(hintsSpent.result) || 0 },
    github,
    githubAccount,
    hasUsername: signIn.hasUsername,
    hasPassword: signIn.hasPassword,
    // "Known" means the box holds ANY record of this player — attempts
    // included, so a contestant who has tried and never solved is not
    // reported as having no data.
    known:
      slug !== null ||
      firstTeamAt !== null ||
      quizAnsweredCount > 0 ||
      classicSolvedCount > 0 ||
      quizAttemptCount > 0 ||
      classicAttemptCount > 0 ||
      secureDevSolves > 0 ||
      hintsBoughtCount > 0,
  };
}

// --- progress reset ---------------------------------------------------------

type ResetScope = {
  /** Fields removed, per area. */
  cleared: Record<string, number>;
  /** Things the operator must know that the operation itself cannot fix. */
  warnings: string[];
};

/** Deletes every `ctf:solves:<target>` field belonging to `player`, matched
 *  on the exact `"<playerId>:"` field prefix. Returns how
 *  many went. Each solve is appended to the caller's `solves` as soon as its
 *  delete is confirmed, so the caller still has them when a later target
 *  throws. Separate from the pipeline below because it has to SCAN first. */
async function clearSecureDevSolves(
  player: string,
  solves: { target: string; challengeId: string }[],
): Promise<number> {
  let cursor = "0";
  let removed = 0;
  const prefix = `${player}:`;
  do {
    const [scan] = await upstashPipeline([
      ["SCAN", cursor, "MATCH", "ctf:solves:*", "COUNT", 1000],
    ]);
    // Throws rather than ending the walk on a failed page. A
    // partial clear reported as a completed one is the worst of the five: the
    // organizer is told the contestant's progress is gone, and some of it is
    // still there to be scored.
    const [next, keys] = parseScanPage(scan, "clear secure-dev solves");
    cursor = next;
    for (const key of keys) {
      // Both commands are checked. A failed HKEYS reads as "this
      // contestant has nothing here" and skips the key; a failed HDEL leaves
      // the rows in place while `removed` counts them gone. Either way the
      // organizer is told a contestant's progress was cleared when some of it
      // is still there to be scored.
      const [reply] = assertPipelineOk(
        await upstashPipeline([["HKEYS", key]]),
        "clear secure-dev solves",
      );
      const fields = (Array.isArray(reply.result) ? (reply.result as string[]) : []).filter((f) =>
        f.startsWith(prefix),
      );
      if (fields.length) {
        assertPipelineOk(
          await upstashPipeline([["HDEL", key, ...fields]]),
          "clear secure-dev solves",
        );
        const target = key.slice("ctf:solves:".length);
        for (const f of fields) solves.push({ target, challengeId: f.slice(prefix.length) });
        removed += fields.length;
      }
    }
  } while (cursor !== "0");
  return removed;
}

// KEYS: [1]=solves(player) [2]=attempts(player) [3]=points [4]=solved
//       [5]=solvecount   [6]=lastAt   ARGV: [1]=player
//
// Classic's per-player shape — a solves hash keyed by challenge id, an
// attempts hash, a points aggregate and a solved aggregate both keyed by
// player, and a solvecount aggregate keyed by challenge id — is what this
// script takes; the keys are passed in rather than named here. Quiz has
// no per-challenge counter (its aggregates are QUIZ_POINTS_KEY/
// QUIZ_ANSWERED_KEY, both keyed by player) so it stays a plain pipeline below,
// not this script.
//
// The read (HKEYS) and every decrement it drives happen inside this ONE EVAL,
// so nothing can land between "read which challenges this player solved" and
// "decrement solvecount for each of them" — the exact window a separate
// read-then-delete pipeline leaves open (a solve landing in that window would
// get DELeted with no matching decrement, leaving solvecount permanently
// higher than the remaining rows). `player` arrives as ARGV, never spliced
// into the script text.
export const RESET_MODULE_SOLVES_SCRIPT = `
local ids = redis.call('HKEYS', KEYS[1])
local solvesRemoved = redis.call('DEL', KEYS[1])
local attemptsRemoved = redis.call('DEL', KEYS[2])
local pointsRemoved = redis.call('HDEL', KEYS[3], ARGV[1])
local solvedRemoved = redis.call('HDEL', KEYS[4], ARGV[1])
-- The award time goes with the totals it orders (#522): a reset contestant
-- keeping an old time would be ranked by a solve that no longer counts.
redis.call('HDEL', KEYS[6], ARGV[1])
for i = 1, #ids do
  redis.call('HINCRBY', KEYS[5], ids[i], -1)
end
return {solvesRemoved, attemptsRemoved, pointsRemoved, solvedRemoved, #ids}`;

type ModuleResetKeys = { solves: string; attempts: string; points: string; solved: string; solvecount: string; lastAt: string };
type ModuleResetResult = {
  solvesRemoved: number;
  attemptsRemoved: number;
  aggregatesRemoved: number;
  solveCountsDecremented: number;
};

/** Runs `RESET_MODULE_SOLVES_SCRIPT` for one player against one module's keys.
 *  Its own read decides its own decrements — nobody passes solved ids in as
 *  an argument, because an id supplied by the caller could be stale by the
 *  time the script runs. */
async function resetModuleSolves(player: string, keys: ModuleResetKeys): Promise<ModuleResetResult> {
  const result = await upstashEval(
    RESET_MODULE_SOLVES_SCRIPT,
    [keys.solves, keys.attempts, keys.points, keys.solved, keys.solvecount, keys.lastAt],
    [player],
  );
  const [solvesRemoved, attemptsRemoved, pointsRemoved, solvedRemoved, decremented] = Array.isArray(result)
    ? (result as number[])
    : [0, 0, 0, 0, 0];
  return {
    solvesRemoved: Number(solvesRemoved) || 0,
    attemptsRemoved: Number(attemptsRemoved) || 0,
    aggregatesRemoved: (Number(pointsRemoved) || 0) + (Number(solvedRemoved) || 0),
    solveCountsDecremented: Number(decremented) || 0,
  };
}

/**
 * Clears one contestant's progress, leaving the account and team membership
 * alone. The "they got into a state nobody can reproduce, put them back to
 * zero" lever.
 *
 * ABOUT SECURE DEVELOPMENT. Its solves ARE deleted here, because a reset that
 * silently skipped a third of someone's score would be worse than one that
 * warns. But they can come back: `scorer/src/store.js` writes them with
 * HSETNX specifically so replays no-op, and the sync poller re-submits from
 * the PR comments it reads. So the next time that contestant's PR is scored —
 * a push, or a re-run of the workflow — the same solves are written again.
 *
 * `resetEvent` has the same problem and solves it globally by freezing scoring
 * and bumping the `resetAt` epoch, which makes sync drop its cursor. There is
 * no per-player equivalent, so this returns a WARNING instead of pretending.
 * The organizer's move is to close the contestant's PR, or freeze scoring
 * first. Quiz and classic have no such issue: those writes originate in
 * the app, with no external re-ingestion path the way Secure Development's
 * scorer/sync pair has, so a delete is final.
 */
export async function resetUserProgress(rawId: unknown, actor: AuditActor): Promise<ResetScope> {
  const player = requirePlayerId(rawId);
  // Score-lowering bracket (#553, fold-cache.ts): BEFORE the first write,
  // raise the shared in-progress marker and bump the revision — a hint
  // charge on any app task is refused until this ends, however long it
  // takes, and a fold that read the old points finds its revision moved. It
  // THROWS if the marker cannot be set, and nothing is written in that
  // state. AFTER the last write — or after a stage threw with the earlier
  // ones standing — the finally closes it.
  await beginScoreLowering();
  try {
    const reset = await resetProgressOf(player, actor);
    if (reset.cleared.secureDevSolves > 0) reset.warnings.push(SECURE_DEV_RETURNS_WARNING);
    return reset;
  } finally {
    await endScoreLowering();
  }
}

/** A reset player's Secure Development solves come back when their PR is
 *  scored again. Not a delete's warning: the score hold refuses that PR. */
const SECURE_DEV_RETURNS_WARNING =
  "Secure Development solves are re-ingested from PR comments: the scorer writes them with HSETNX and the poller re-submits, so these return if this contestant's PR is scored again. Close the PR or freeze scoring to make it stick.";

/** The reset itself, without the score-lowering bracket: `resetUserProgress`
 *  and `deleteUser` each run it inside their own. */
async function resetProgressOf(player: string, actor: AuditActor): Promise<ResetScope> {
  // Capture team incarnation and classic/quiz solve ids before wiping them so
  // the projector feed can drop revoked solves (and free their dedup keys)
  // even if a later stage fails after earlier progress is already gone. A
  // failed read throws here, before any progress is deleted: a retry could
  // not find the ids once their solves are gone.
  const feedSnapshot = await snapshotPlayerFeedContext(player);
  // What the stages below confirmed as deleted: the feed keeps the rest. A
  // stage that threw counts as not deleted, so a lost reply, or a Classic
  // script that failed after its DEL, leaves rows of deleted solves behind.
  const secureDevSolves: { target: string; challengeId: string }[] = [];
  let classicCleared = false;
  let quizCleared = false;
  let cleared: ResetScope["cleared"];
  try {
    const secureDevRemoved = await clearSecureDevSolves(player, secureDevSolves);

    // MIND WHAT EACH AGGREGATE IS KEYED BY — they are not alike, and treating
    // them alike is a silent corruption.
    //
    //   ctf:quiz:points      HINCRBY <player>      per PLAYER
    //   ctf:quiz:answered    HINCRBY <player>      per PLAYER
    //   ctf:classic:points   HINCRBY <player>      per PLAYER
    //   ctf:classic:solved   HINCRBY <player>      per PLAYER
    //   ctf:classic:solvecount HINCRBY <challengeId>  per CHALLENGE  <-- !
    //
    // `solvecount` answers "how many people solved challenge X", so there is no
    // field for this player to delete. HDELing it by player
    // would remove nothing and leave every challenge still counting a
    // contestant whose solves are gone — the per-challenge stats would drift
    // up, permanently, once per reset. It has to be DECREMENTED, once per
    // challenge this player had solved — and the read of "which challenges" and
    // every decrement it drives happen inside `RESET_MODULE_SOLVES_SCRIPT`, one
    // atomic EVAL, so a solve landing between "read" and "decrement"
    // is impossible: there is no gap for it to land in.
    const classicReset = await resetModuleSolves(player, {
      solves: classicSolvesKey(player),
      attempts: classicAttemptsKey(player),
      points: CLASSIC_POINTS_KEY,
      solved: CLASSIC_SOLVED_KEY,
      solvecount: CLASSIC_SOLVECOUNT_KEY,
      lastAt: CLASSIC_LAST_AT_KEY,
    });
    classicCleared = true;

    const replies = await upstashPipeline([
      ["DEL", quizAnswersKey(player)],
      ["DEL", quizAttemptsKey(player)],
      ["HDEL", QUIZ_POINTS_KEY, player],
      ["HDEL", QUIZ_ANSWERED_KEY, player],
      ["DEL", userHintsKey(player)],
      ["DEL", userHintTimesKey(player)],
      ["DEL", userHintCostsKey(player)],
      ["HDEL", HINTS_SPENT_KEY, player],
      // Last, so the counts below keep their positions.
      ["HDEL", QUIZ_LAST_AT_KEY, player],
      // When this player first opened each challenge: it only times
      // their solves, so it goes with them. After the counted replies.
      ["DEL", classicOpenedKey(player)],
    ]);
    // Before the check below: the commands run independently, so the answers
    // can be gone when a later command failed.
    quizCleared = !replies[0].error;
    // Checked before anything is counted or audited: a failed DEL/HDEL left
    // that progress in place, so the reset must not report it cleared.
    assertPipelineOk(replies, "reset progress");
    const n = (i: number) => Number(replies[i]?.result) || 0;

    cleared = {
      quizAnswers: n(0),
      quizAttempts: n(1),
      quizAggregates: n(2) + n(3),
      classicSolves: classicReset.solvesRemoved,
      classicAttempts: classicReset.attemptsRemoved,
      classicAggregates: classicReset.aggregatesRemoved,
      classicSolveCountsDecremented: classicReset.solveCountsDecremented,
      hints: n(4) + n(5) + n(6) + n(7),
      secureDevSolves: secureDevRemoved,
    };
  } finally {
    await clearPlayerRecentSolves(
      feedSnapshot && {
        ...feedSnapshot,
        classicIds: classicCleared ? feedSnapshot.classicIds : [],
        quizIds: quizCleared ? feedSnapshot.quizIds : [],
      },
      secureDevSolves,
    );
  }

  await audit("ops:user-reset", actor, { player, cleared });
  return { cleared, warnings: [] };
}

// --- delete -----------------------------------------------------------------

/** The warning `deleteUser` returns when an admin grant appeared on the id
 *  while the delete ran. */
export const GRANT_CLAIMED_DURING_DELETE = "An admin grant was claimed during the delete and has been removed.";

/** The warning a retried `deleteUser` returns when it removes the grant an
 *  earlier, failed run left on the deleted account. */
export const ORPHAN_GRANT_REMOVED = "An admin grant left by an earlier failed delete has been removed.";

// KEYS: [1]=ctf:sd:held:by:<login> [2]=ctf:sd:held:authors  ARGV: [1]=login.
// The hash first: a DEL that errors stops the script, so the author stays
// indexed and sync can still find the entries.
/** Set by `deleteUser` before it deletes the account and removed only after
 *  the cleanup of the player's record is confirmed: a re-run finds the player by it
 *  once the account and every visible trace of their progress are gone. Under
 *  `ctf:admin:`, so a master reset keeps it; delete all accounts sweeps it. */
export const DELETING_PREFIX = "ctf:admin:deleting:";
const deletingKey = (player: string) => `${DELETING_PREFIX}${player}`;

export const CLEAR_HELD_SCRIPT = `redis.call('DEL', KEYS[1])
redis.call('SREM', KEYS[2], ARGV[1])
return 1`;

// KEYS: [1]=ctf:user:<id>  ARGV: [1]=player id
// The membership and the record in one step, against the team the record
// names NOW rather than the one deleteUser's lookup saw: a join, a switch or
// a captaincy handed over after that read is what this step acts on. Refuses
// the team's captain, which would leave a team nobody can administer.
// Answers {verdict, team or ""}. Exported for the live suite only.
export const DELETE_RECORD_SCRIPT = `
local team = redis.call('HGET', KEYS[1], 'team')
if team and team ~= '' then
  local t = 'ctf:team:' .. team
  if redis.call('HGET', t, 'captain') == ARGV[1] then return {'is-captain', team} end
  redis.call('SREM', t .. ':members', ARGV[1])
end
redis.call('DEL', KEYS[1])
if team then return {'ok', team} end
return {'ok', ''}`;

/**
 * Removes a contestant entirely: their progress, their hints, their team
 * membership, their `ctf:user:<id>` record, their rate-limit counters, the
 * scores sync is holding for their linked login (`ctf:sd:held:*`), their
 * GitHub link, and their account (the better-auth user row, its account rows
 * and its sessions, so the username is free again). The released login goes on
 * the re-link blocklist, so it cannot come back on a new account and collect
 * held scores until a master reset clears the list.
 *
 * Refused for an organizer (revoke the grant first: this also covers deleting
 * yourself and the last admin) and for a captain (see `forceTransferCaptain`).
 * Both refusals, and the "No such player." for an id with neither an account,
 * event state nor a grant, come before any write. A grant claimed after that
 * check is removed once the account row is gone, with a warning. A player
 * who becomes captain after the check is refused at the last step, once the
 * account is gone (`DELETE_RECORD_SCRIPT`): transfer the captaincy and re-run. A grant on
 * an id with no account row is not an organizer (nobody signs in as it): it is
 * what a run that failed at the grant removal leaves, and the retry removes
 * it, with its own warning.
 *
 * After the refusals and before any other write it adds a token to the score
 * hold (`ctf:score-hold:<id>`, score-hold.ts), which the scorer reads
 * atomically with its solve write, so a Secure Development score in flight is
 * never written into the cleared progress. The token stays once the account
 * row is gone; a delete that throws before that lifts only its own token. Deleting
 * every account (`deleteAllAccounts`) sets none: see its own comment.
 *
 * The account goes first, then the grant check, the held scores, the
 * progress and the record: a failed delete loses no progress or held score
 * while the account row stands. Re-runnable: every step tolerates what an
 * earlier, failed run already removed, so a delete that threw part way
 * completes on the next call. A marker (`ctf:admin:deleting:<id>`) set
 * before the account delete and removed once the record's cleanup has landed
 * lets a re-run find a
 * player whose account and counted progress are already gone. A re-run that
 * finds the account row clears
 * the held scores of the login the row carries once that login is blocked
 * and linked to nobody. One gap: a re-run after the account row is gone
 * cannot see the released login, so held scores left by a run that failed at
 * their clear stay until the next master reset; the login is blocked, so no
 * account can collect them. A cached session can keep working for up to the
 * cookie cache's lifetime.
 */
export async function deleteUser(
  rawId: unknown,
  actor: AuditActor,
): Promise<{ cleared: Record<string, number>; warnings: string[]; leftTeam: string | null }> {
  const player = requirePlayerId(rawId);

  const detail = await lookupUser(player);
  const { internalAdapter } = await auth.$context;
  const granted = await isAdminGrantee(player);
  const row = (await internalAdapter.findUserById(player)) as { login?: unknown } | null;
  const hasAccount = Boolean(row);
  // A delete that failed after the account went can leave state the lookup
  // does not count (an aggregate field): its marker is what finds it.
  const [marker] = assertPipelineOk(await upstashPipeline([["EXISTS", deletingKey(player)]]), "delete user marker");
  const unfinished = Number(marker.result) === 1;
  // A grant on an id whose account row is gone is what a delete that failed
  // at its grant removal leaves, and nobody can sign in as it: the retry goes
  // on to remove it. A grant with the row in place is a live organizer.
  const orphanGrant = granted && !hasAccount;
  if (granted && hasAccount) {
    throw new OpsValidationError("id", `${detail.name} is an organizer. Revoke their admin access first.`);
  }
  if (detail.team?.isCaptain) {
    throw new OpsValidationError(
      "id",
      `${detail.name} is captain of "${detail.team.name}". Transfer the captaincy or disband the team first.`,
    );
  }
  if (!detail.known && !hasAccount && !orphanGrant && !unfinished) {
    throw new OpsValidationError("id", "No such player.");
  }

  // The lookup above already read the link, before any write: a failed read
  // aborted with nothing written. A re-run of a delete that failed after its
  // link release finds no link; the account row still carries the login, and
  // a login that is blocked and linked to nobody is the one that release left.
  let heldLogin = detail.github?.login.toLowerCase() ?? null;
  const rowLogin = typeof row?.login === "string" ? row.login.toLowerCase() : "";
  if (!heldLogin && rowLogin && (await isReleasedAndBlocked(rowLogin))) heldLogin = rowLogin;

  // The score hold goes first, before any write: from here the scorer
  // answers this player's in-flight score "pending" (503, sync retries) while
  // the account row exists and "deleted" (422, final) once it is gone, so no
  // score lands while the delete runs or after it. The token
  // exists before the hold so a hold of unknown outcome (a timeout) is still
  // lifted by the restore below; SREM of a non-member is harmless.
  const token = crypto.randomUUID();
  // Set once the re-read confirms the row is gone: hold plus no row is the
  // finished state, so a later throw has nothing to restore.
  let rowGone = false;
  try {
    await holdScores(player, token);
    // The link goes, blocked, before any progress write: from here sync reads
    // the login as unlinked and holds its scores instead of scoring them into
    // the reset below, and a failure later leaves an account a retry deletes,
    // never an account whose login re-links.
    const blockedLogin = await releaseGithubLink(player, { block: true });

    // One score-lowering bracket around the whole delete, so the in-progress
    // flag stays up through the tail writes (membership, account record) and
    // closes after the last write, on the failure path too.
    await beginScoreLowering();
    try {
      // The account goes before any progress or held score: a delete that
      // fails here leaves all of them as they were, with the row in place
      // (the catch below lifts this call's token) or gone (the scorer answers
      // "deleted"), and a re-run completes it.
      assertPipelineOk(await upstashPipeline([["SET", deletingKey(player), "1"]]), "delete user marker");
      await internalAdapter.deleteUserSessions(player);
      await internalAdapter.deleteAccounts(player);
      await internalAdapter.deleteUser(player);
      // better-auth's single-row delete swallows a failed read of the row and
      // then deletes nothing, so the re-read (which throws on a Redis error)
      // is what tells a delete from a no-op.
      if (await internalAdapter.findUserById(player)) {
        throw new Error("delete user: the account row is still there");
      }
      rowGone = true;
      // CLAIM_SCRIPT refuses an id with no account row, so from the re-read
      // above no claim can bind this id. A grant found here was claimed
      // between the organizer check and the row delete, and is removed with
      // nothing left to race it: a grant on a deleted id would keep /admin
      // open to a cookie-cached session.
      const [grant] = assertPipelineOk(
        await upstashPipeline([["SREM", ADMIN_GRANTS_KEY, player]]),
        "delete user admin grant",
      );
      const grantRemoved = Number(grant.result) === 1;
      // Held scores go only once the row is confirmed gone: sync has moved
      // its cursor past those comments, so for a player who stays they are
      // the only copy. Before the progress reset, because a re-run cannot see
      // the released login. One script, hash before index, so a failed DEL
      // can never leave a hash that sync cannot find.
      if (heldLogin) {
        await upstashEval(CLEAR_HELD_SCRIPT, [`ctf:sd:held:by:${heldLogin}`, "ctf:sd:held:authors"], [heldLogin]);
      }

      // The reset without resetUserProgress's "scored again" warning: the
      // hold refuses this player's PR, so their solves do not come back.
      const reset = await resetProgressOf(player, actor);
      // The membership and the record go together, against the team the
      // record names at this moment (DELETE_RECORD_SCRIPT). A player who
      // became captain since the lookup is refused here, with the account
      // already gone: the record and the marker stay, so once the captaincy
      // is transferred a re-run finds the player and finishes.
      const verdict = await upstashEval(DELETE_RECORD_SCRIPT, [userKey(player)], [player]);
      const [status, team] = Array.isArray(verdict) ? (verdict as unknown[]).map(String) : [String(verdict), ""];
      if (status === "is-captain") {
        throw new OpsValidationError(
          "id",
          `${detail.name} became captain of "${team}" while the delete ran. Their account and progress are gone; transfer the captaincy, then delete again to finish.`,
        );
      }
      if (status !== "ok") throw new Error(`unexpected verdict from the delete record script: ${status}`);
      const leftTeam = team || null;
      const cmds: (string | number)[][] = rateLimitKeysFor(player).map((key) => ["DEL", key]);
      // Checked: a refused DEL reported as a delete leaves a counter in place.
      if (cmds.length > 0) assertPipelineOk(await upstashPipeline(cmds), "delete user");
      // Its own request, after the batch is confirmed: commands in one
      // pipeline run independently, so a marker DEL in the batch would land
      // even when an earlier cleanup command failed, and the re-run that must
      // finish it would find nothing.
      assertPipelineOk(await upstashPipeline([["DEL", deletingKey(player)]]), "delete user marker");

      const warnings = [...reset.warnings];
      const grantWarning = orphanGrant ? ORPHAN_GRANT_REMOVED : GRANT_CLAIMED_DURING_DELETE;
      if (grantRemoved) warnings.push(grantWarning);

      await audit("ops:user-delete", actor, {
        player,
        leftTeam,
        blockedLogin,
        grantRemoved,
        ...(grantRemoved ? { warning: grantWarning } : {}),
      });
      return { cleared: reset.cleared, warnings, leftTeam };
    } finally {
      await endScoreLowering();
    }
  } catch (err) {
    // The account row may still be there: lift this call's token from the
    // hold. The script does that only while the row exists, so a delete
    // that finished concurrently keeps the hold; scores write again only
    // once no other delete or unlink of this player holds a token in it. A failed
    // restore leaves this token, which holds the player's scores (503, sync
    // retries) until a re-run of the delete SUCCEEDS; the original error is
    // what the caller sees.
    if (!rowGone) {
      try {
        const outcome = await restoreAfterFailedDelete(player, token);
        if (outcome === "in-flight") {
          console.error(`[admin-ops] delete ${player} failed; another token remains on the score hold (a delete or unlink running, or failed without lifting it)`);
        }
      } catch (restoreErr) {
        console.error(
          `[admin-ops] delete ${player} failed and lifting its score hold failed too; scores for this player wait until a re-run of the delete succeeds`,
          errorLabel(restoreErr),
        );
      }
    }
    throw err;
  }
}

// --- delete all accounts ----------------------------------------------------

export const DELETE_ALL_ACCOUNTS_CONFIRM = "delete all accounts";

/** Account namespaces `deleteAllAccounts` sweeps after the master reset, as
 *  [label, SCAN pattern]. None of them matches `ctf:admin:claim:spent` (the
 *  spent bootstrap code stays spent), the audit list or the settings. The
 *  GitHub links go before the reset (`LINK_PATTERN`), and the re-link
 *  blocklist goes with the reset itself (RESET_PREFIXES). */
const LINK_PATTERN = "ctf:link:*";
const ACCOUNT_PREFIXES: readonly [string, string][] = [
  ["auth", `${AUTH_PREFIX}:*`],
  ["adminCodes", `${ADMIN_CODE_PREFIX}*`],
  ["resetCodes", `${RESET_CODE_PREFIX}*`],
  ["deleting", `${DELETING_PREFIX}*`],
];

/**
 * Empties the box of people: every GitHub link, the master reset (which
 * takes the re-link blocklist too), then every account, session, outstanding
 * admin or reset code, and every admin grant, the acting admin's included.
 * Content, settings, the audit list and the spent bootstrap code stay.
 * Afterwards `/admin` is closed until someone claims it with a fresh claim
 * code: `requireAdmin` reads the grants, so a cached session that survives the
 * sweep is still refused.
 *
 * It sets no score hold. The reset writes its `resetAt` epoch before it
 * sweeps a solve, and the scorer's solve script reads that epoch in the same
 * EVAL as its write and refuses a score timed before it (422 pre-reset). So a
 * score in flight, with or without a login and whatever the links do
 * meanwhile, either lands before the epoch and the reset sweeps it, or is
 * refused with nothing written. The link sweep first makes sync hold every
 * linked login's later scores rather than resolve them to a deleted player.
 *
 * Requires the exact typed confirmation. Fails closed: any failed step throws
 * with what came before it standing, and re-running finishes the sweep. If the
 * link sweep lands and the reset then throws, every login is unlinked but not
 * blocked: sync holds their scores, a player can link again from a session
 * still in the cookie cache, and the re-run deletes it all.
 */
export async function deleteAllAccounts(
  confirm: unknown,
  actor: AuditActor,
): Promise<{ cleared: Record<string, number> }> {
  if (confirm !== DELETE_ALL_ACCOUNTS_CONFIRM) {
    throw new OpsValidationError("confirm", `Type ${DELETE_ALL_ACCOUNTS_CONFIRM} to confirm.`);
  }
  // Links first: sync then holds every linked login's scores rather than
  // scoring them into the freshly reset event.
  const links = await scanDelByPrefix(LINK_PATTERN);
  const { cleared: resetCleared } = await resetEvent(actor);
  const cleared: Record<string, number> = { ...resetCleared, links };
  for (const [label, pattern] of ACCOUNT_PREFIXES) {
    cleared[label] = await scanDelByPrefix(pattern);
  }
  const [grants] = assertPipelineOk(
    await upstashPipeline([["DEL", ADMIN_GRANTS_KEY, ADMIN_GRANT_GEN_KEY]]),
    "delete admin grants",
  );
  cleared.adminGrantKeys = Number(grants.result) || 0;
  await audit("ops:delete-all-accounts", actor, { cleared });
  return { cleared };
}

// --- team operations --------------------------------------------------------

// Captain-guarded actions in team-store check `HGET captain == caller` INSIDE
// the script. The admin overrides deliberately do NOT take a caller into the
// guard — an organizer is allowed to act on a team they are not on. What the
// scripts still do is check the team EXISTS and that the target is a member,
// in the same atomic step as the write, so an admin override cannot be the one
// path that races with a contestant clicking Leave.

// KEYS: [1]=team [2]=members [3]=user  ARGV: [1]=player id [2]=slug
// Exported for the live suite only.
export const FORCE_REMOVE_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 'no-team' end
if redis.call('HGET', KEYS[1], 'captain') == ARGV[1] then return 'is-captain' end
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 0 then return 'not-member' end
redis.call('SREM', KEYS[2], ARGV[1])
if redis.call('HGET', KEYS[3], 'team') == ARGV[2] then redis.call('HDEL', KEYS[3], 'team', 'joinedAt') end
return 'ok'`;

/** Removes a member from a team without needing the captain to do it — the
 *  captain-only path is blocked exactly when the captain is unreachable, which
 *  is when support is needed. Refuses the captain: removing them would leave a
 *  team nobody can administer. */
export async function forceRemoveFromTeam(
  rawSlug: string,
  rawId: unknown,
  actor: AuditActor,
): Promise<{ ok: true } | never> {
  const slug = requireSlug(rawSlug);
  const player = requirePlayerId(rawId);
  const verdict = await upstashEval(
    FORCE_REMOVE_SCRIPT,
    [teamKey(slug), membersKey(slug), userKey(player)],
    [player, slug],
  );
  if (verdict === "no-team") throw new OpsValidationError("slug", `No team "${slug}"`);
  if (verdict === "is-captain") {
    throw new OpsValidationError("id", `That player is the captain — transfer the captaincy first`);
  }
  if (verdict === "not-member") {
    throw new OpsValidationError("id", `That player is not on "${slug}"`);
  }
  await audit("ops:team-remove-member", actor, { slug, player });
  return { ok: true };
}

// KEYS: [1]=team [2]=members  ARGV: [1]=newCaptain
// Exported for the live suite only.
export const FORCE_TRANSFER_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 'no-team' end
if redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 0 then return 'not-member' end
redis.call('HSET', KEYS[1], 'captain', ARGV[1])
return 'ok'`;

/**
 * Hands a team to a new captain without the old one's consent.
 *
 * The most likely live-event ticket, because a captainless team is stuck
 * completely: it cannot rename, remove a member, regenerate its code, or
 * disband — every one of those paths is captain-only. The new captain must
 * already be a member, so this cannot conjure a team for an outsider.
 */
export async function forceTransferCaptain(
  rawSlug: string,
  rawId: unknown,
  actor: AuditActor,
): Promise<{ ok: true } | never> {
  const slug = requireSlug(rawSlug);
  const player = requirePlayerId(rawId);
  const verdict = await upstashEval(
    FORCE_TRANSFER_SCRIPT,
    [teamKey(slug), membersKey(slug)],
    [player],
  );
  if (verdict === "no-team") throw new OpsValidationError("slug", `No team "${slug}"`);
  if (verdict === "not-member") {
    throw new OpsValidationError("id", `That player is not on "${slug}" — add them first`);
  }
  await audit("ops:team-transfer-captain", actor, { slug, player });
  return { ok: true };
}

// KEYS: [1]=team [2]=members [3]=user
// ARGV: [1]=player id [2]=slug [3]=cap, "" for none [4]=now (ISO)
// Puts a player on a team, moving them off their current one if they have
// one: the organizer's way back for a player who left after registration
// closed, or a move between teams. The same checks a join makes, in
// the same atomic step as the write: the team exists, the cap (unless the
// organizer overrode it), and a captain of a team with other members must
// hand it over first, as Leave requires. Leaving the old team deletes it,
// and its join code, when it empties, as LEAVE_SCRIPT does. `joinedAt` is
// the move's time, so earlier solves do not open the new team's story steps
// (ADR 60). Answers {verdict, previous team or ""}.
// Exported for the live suite only.
export const FORCE_ADD_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return {'no-team', ''} end
local cur = redis.call('HGET', KEYS[3], 'team')
local listed = redis.call('SISMEMBER', KEYS[2], ARGV[1]) == 1
if cur == ARGV[2] and listed then return {'already-member', cur} end
if not listed and ARGV[3] ~= '' and redis.call('SCARD', KEYS[2]) >= tonumber(ARGV[3]) then return {'full', ''} end
local from = ''
if cur and cur ~= '' and cur ~= ARGV[2] then
  local oldTeam = 'ctf:team:' .. cur
  local oldMembers = oldTeam .. ':members'
  if redis.call('HGET', oldTeam, 'captain') == ARGV[1] and redis.call('SCARD', oldMembers) > 1 then
    return {'is-captain', cur}
  end
  redis.call('SREM', oldMembers, ARGV[1])
  if redis.call('SCARD', oldMembers) == 0 then
    local code = redis.call('HGET', oldTeam, 'joinCode')
    redis.call('DEL', oldTeam, oldMembers)
    if code then redis.call('DEL', 'ctf:joincode:' .. code) end
  end
  from = cur
end
redis.call('SADD', KEYS[2], ARGV[1])
redis.call('HSET', KEYS[3], 'team', ARGV[2], 'joinedAt', ARGV[4])
redis.call('HSETNX', KEYS[3], 'firstTeamAt', ARGV[4])
return {'ok', from}`;

/**
 * Puts a player on a team, or moves them to it, whatever the registration
 * state. Enforces the team-size cap unless `overrideCap` is set.
 * Audited, and written to the activity log as a team join.
 */
export async function forceAddToTeam(
  rawSlug: string,
  rawId: unknown,
  actor: AuditActor,
  opts: { overrideCap?: boolean } = {},
): Promise<{ ok: true; id: string; name: string; from: string | null }> {
  const slug = requireSlug(rawSlug);
  const player = requirePlayerId(rawId);
  // An id with no account row would put a record on the team that no session
  // ever reads, so it is refused before anything is written.
  const profile = (await getPlayerProfiles([player])).get(player);
  if (!profile) throw new OpsValidationError("id", "No player with that id, so there is nobody to add");
  const cap = opts.overrideCap ? null : await resolveTeamMaxMembers();
  const verdict = await upstashEval(
    FORCE_ADD_SCRIPT,
    [teamKey(slug), membersKey(slug), userKey(player)],
    [player, slug, cap === null ? "" : String(cap), new Date().toISOString()],
  );
  const [status, other] = Array.isArray(verdict) ? (verdict as unknown[]).map(String) : [String(verdict), ""];
  const name = profile.name;
  if (status === "no-team") throw new OpsValidationError("slug", `No team "${slug}"`);
  if (status === "already-member") throw new OpsValidationError("id", `${name} is already on "${slug}"`);
  if (status === "full") {
    // The script answers "full" only when it was handed a cap, so `cap` is set.
    throw new OpsValidationError("slug", `"${slug}" is full (${playersLabel(cap ?? 0)}). Tick override to add them anyway`);
  }
  if (status === "is-captain") {
    throw new OpsValidationError("id", `${name} captains "${other}", which has other members. Transfer that captaincy first`);
  }
  if (status !== "ok") throw new Error(`unexpected verdict from the add script: ${status}`);
  const from = other || null;
  await audit("ops:team-add-member", actor, { slug, player, from, overrideCap: opts.overrideCap === true });
  await logActivity("team-join", { id: player, name }, slug);
  return { ok: true, id: player, name, from };
}

// KEYS: [1]=team [2]=members  ARGV: [1]=slug
// The members are read INSIDE the script that clears their pointers and
// deletes the team, so a join cannot land between the read and the delete
// and leave a player on a deleted team. A member whose record already names
// another team keeps it, as FORCE_REMOVE_SCRIPT does, and is not counted:
// the answer is {verdict, released}, the members whose pointer it cleared,
// which is what the audit and the panel's "N released" report. Exported for
// the live suite only.
//
// Every read that can fail (SMEMBERS, the join code, each member's `team`)
// runs BEFORE the first write: Redis does not undo a script's earlier writes
// when a later command errors, so a WRONGTYPE on the team or on one member's
// record must stop the script while nothing has changed. The writes that
// follow touch only keys the reads already proved readable as their type.
export const FORCE_DISBAND_SCRIPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return {'no-team', 0} end
local members = redis.call('SMEMBERS', KEYS[2])
local code = redis.call('HGET', KEYS[1], 'joinCode')
local clear = {}
for _, member in ipairs(members) do
  local user = 'ctf:user:' .. member
  if redis.call('HGET', user, 'team') == ARGV[1] then clear[#clear + 1] = user end
end
for _, user in ipairs(clear) do redis.call('HDEL', user, 'team', 'joinedAt') end
redis.call('DEL', KEYS[1], KEYS[2])
if code then redis.call('DEL', 'ctf:joincode:' .. string.lower(code)) end
return {'ok', #clear}`;

/**
 * Disbands a team: clears every member's `team` pointer, drops the member set,
 * the team hash and its join code, in one atomic script.
 *
 * Progress is NOT touched — solves and answers are per player, so a disbanded
 * team's players keep everything they earned and can regroup. Deleting their
 * work because their team was wrong would turn an admin convenience into a
 * scoring incident.
 *
 * `joinedAt` describes the CURRENT membership, so it goes with it;
 * `firstTeamAt` survives, since this contestant did once convert. The join
 * code's reverse index goes too, or `/join/<code>` shows a card for a ghost.
 * A Redis error throws from the script with nothing written: the action is
 * refused, never half-applied and reported as done.
 */
export async function forceDisbandTeam(
  rawSlug: string,
  actor: AuditActor,
): Promise<{ ok: true; members: number } | never> {
  const slug = requireSlug(rawSlug);
  const reply = await upstashEval(FORCE_DISBAND_SCRIPT, [teamKey(slug), membersKey(slug)], [slug]);
  const [verdict, count] = Array.isArray(reply) ? reply : [];
  if (verdict === "no-team") throw new OpsValidationError("slug", `No team "${slug}"`);
  if (verdict !== "ok" || typeof count !== "number") {
    throw new Error(`unexpected reply from the disband script: ${JSON.stringify(reply)}`);
  }
  await audit("ops:team-disband", actor, { slug, members: count });
  return { ok: true, members: count };
}

/**
 * Renames a player's account username. The new name is held to the sign-up
 * rule and the unique index; nothing else about the player changes (scores,
 * team and links are keyed on the id). `from` is the old normalized username,
 * null for an account that never picked one. The player's cached session can
 * show the old name for a few minutes.
 */
export async function renameUser(
  rawId: unknown,
  rawName: unknown,
  actor: AuditActor,
): Promise<{ from: string | null; to: string }> {
  const player = requirePlayerId(rawId);
  if (typeof rawName !== "string") throw new OpsValidationError("username", USERNAME_COPY);
  const from = await currentUsername(player);
  const result = await renameUsername(player, rawName);
  if (result === "taken") throw new OpsValidationError("username", "That username is taken.");
  if (result === "invalid") throw new OpsValidationError("username", USERNAME_COPY);
  if (result === "missing") throw new OpsValidationError("username", "No such player.");
  const to = rawName.trim();
  await audit("ops:user-rename", actor, { player, from, to });
  return { from, to };
}

/** The refusal `unlinkGithub` returns when the scored link it took cannot be
 *  put back because the login was blocked while it ran. */
export const BLOCKED_DURING_UNLINK =
  "This GitHub login was blocked while the unlink ran, so its link was not restored. It stays blocked until a master reset.";

/**
 * Removes a player's GitHub link: the link keys, then their `github` account
 * rows, with no re-link block, so the login is free to link again. Sync reads
 * a released login as unlinked and holds its scores.
 *
 * Refused when no usable sign-in method would remain: GitHub is the one
 * OAuth provider, so that is a password with a username, read before any
 * write; a failed read throws. Refused while the link has scored (any Secure
 * Development solve: the score is attributed through it).
 *
 * The whole unlink runs under the player's score hold (`ctf:score-hold:<id>`,
 * score-hold.ts), the one the scorer reads atomically with its solve write:
 * the hold goes on before the link is taken and comes off, this call's token
 * only, after the last write. A score sync resolved through the link before
 * the take is either written before the hold (so the solve count sees it) or
 * answered 503 while the hold is on, and sync's retry resolves the login
 * again: unlinked, it is held; put back, it scores. One that reaches the
 * scorer after the hold is lifted is answered 503 too: sync sends the login it
 * resolved, and the scorer writes only while that link still names the
 * player. A solve found puts the link back exactly as it was (time included)
 * and refuses, and a failed count does the same before it throws. A link that
 * cannot be put back throws and is logged; one whose player was deleted
 * meanwhile is not put back, and its login is blocked; one whose login was
 * blocked meanwhile is not put back either, and stays blocked.
 *
 * The link keys go before the account rows, so a failure between the two
 * leaves GitHub rows with no link, which a retry deletes. Whether Secure
 * Development is on is the caller's check.
 */
export async function unlinkGithub(rawId: unknown, actor: AuditActor): Promise<{ login: string | null }> {
  const player = requirePlayerId(rawId);
  const link = await getGithubLink(player);
  const { internalAdapter } = await auth.$context;
  const accounts = await internalAdapter.findAccounts(player);
  const github = accounts.filter((a) => a.providerId === "github");
  // Link keys with no account rows behind them: nothing signs in through
  // this link, so the sign-in copy would send the admin the wrong way.
  if (accounts.length === 0 || (!link && github.length === 0)) {
    throw new OpsValidationError("id", "No GitHub account is linked.");
  }

  const passwordAccount = accounts.some((a) => a.providerId === "credential");
  const usernameSet = Boolean(await currentUsername(player));
  const blocked = unlinkGithubBlockReason(usernameSet, passwordAccount);
  if (blocked) throw new OpsValidationError("id", blocked);

  // The token exists before the hold so a hold of unknown outcome (a
  // timeout) is still lifted below; SREM of a non-member is harmless.
  const token = crypto.randomUUID();
  try {
    await holdScores(player, token);
    const taken = link ? await takeGithubLink(player) : null;
    if (taken) {
      let solves: number;
      try {
        solves = await countSecureDevSolves(player);
      } catch (err) {
        await putBack(player, taken);
        throw err;
      }
      if (solves > 0) {
        await putBack(player, taken);
        throw new OpsValidationError("id", "This GitHub link has scored and cannot be removed.");
      }
    }
    await clearGithubIdentity(player);
    for (const account of github) await internalAdapter.deleteAccount(account.id);
    const login = taken?.login ?? null;
    await audit("ops:github-unlink", actor, { player, login });
    return { login };
  } finally {
    // A failed lift leaves this token, and every score for the player answers
    // 503 until it is removed by hand (docs/troubleshooting.md); the unlink's
    // own outcome is what the caller sees.
    try {
      await releaseScoreHold(player, token);
    } catch (err) {
      console.error(`[admin-ops] unlink ${player}: lifting its score hold failed; scores for this player wait until the token is removed`, errorLabel(err));
    }
  }
}

/** The only host a GitHub avatar URL on a user row can name. */
const GITHUB_AVATAR_HOST = "avatars.githubusercontent.com";

function isGithubAvatar(image: unknown): boolean {
  if (typeof image !== "string") return false;
  try {
    return new URL(image).hostname === GITHUB_AVATAR_HOST;
  } catch {
    return false;
  }
}

/**
 * Clears the GitHub identity an unlink leaves on the user row: `login`, and
 * an avatar URL a GitHub sign-in stored. `login` must go, not just the link
 * keys: the user-update hook (linkOnUserWrite) re-links whatever `login` a
 * row carries on its next write, and admin search, the profile avatar and
 * displayNameOf all read it. It runs before the account rows are deleted, so
 * a failure here leaves the github rows for a retry to find. The write goes
 * through the auth adapter, which keeps the row's indexes right; a row
 * already gone (deleted mid-unlink) has nothing to clear.
 */
async function clearGithubIdentity(player: string): Promise<void> {
  const { internalAdapter } = await auth.$context;
  const user = (await internalAdapter.findUserById(player)) as { login?: unknown; image?: unknown } | null;
  if (!user) return;
  const avatar = isGithubAvatar(user.image);
  if (user.login == null && !avatar) return;
  await internalAdapter.updateUser(player, { login: null, ...(avatar ? { image: null } : {}) } as never);
}

/** Restores a link `unlinkGithub` took, logging (without the login or id) a
 *  restore that fails: a scored login left unlinked is one another account
 *  can link. A player deleted while the unlink ran gets no link back (the
 *  restore blocks the login instead) and the unlink refuses. */
async function putBack(player: string, taken: TakenLink): Promise<void> {
  let outcome: "restored" | "deleted" | "blocked";
  try {
    outcome = await restoreGithubLink(player, taken);
  } catch (err) {
    console.error(`[admin-ops] could not restore a scored GitHub link: ${errorLabel(err)}`);
    throw err;
  }
  if (outcome === "deleted") {
    console.error("[admin-ops] a player was deleted while their GitHub unlink ran; the login is blocked instead of restored");
    throw new OpsValidationError("id", "This player was deleted while the unlink ran.");
  }
  if (outcome === "blocked") {
    console.error("[admin-ops] a GitHub login was blocked while its unlink ran; the link is not restored");
    throw new OpsValidationError("id", BLOCKED_DURING_UNLINK);
  }
}
