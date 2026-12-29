import { NextResponse } from "next/server";
import { adminSeesHidden } from "@/lib/classic-visibility";
import { isAdminPlayer } from "@/lib/admin-auth";
import { accountExists } from "@/lib/account-exists";
import { getPlayer } from "@/lib/player";
import { logActivity } from "@/lib/activity-log";
import { isModuleLive } from "@/lib/enabled-modules";
import { launchApiAccess } from "@/lib/launch";
import { CLASSIC_ID_RE, submitFlag } from "@/lib/classic-store";
import { captureRecentSolvesGeneration, recordRecentSolve } from "@/lib/recent-solves";
import { cooldownResponse } from "@/lib/cooldown-response";
import { notifyFirstBlood } from "@/lib/announce/notify";
import { hasTeam } from "@/lib/team-store";

/** Hard cap on a submitted flag's length, checked BEFORE the store ever sees
 *  it. A flag is never more than a short token in practice; this exists only
 *  to stop an oversized body from being pipelined into Redis/Lua at all. */
const FLAG_MAX_LEN = 512;

/**
 * Submits one flag against one classic challenge.
 *
 * `submitFlag` is authoritative on the pause/schedule gate, the already-
 * solved guard, the cooldown, and the grading itself (its Lua script
 * re-checks everything atomically) — this route never re-implements or
 * second-guesses that enforcement. It only derives the player id from the session
 * (never the request body — a body-supplied id would be an account-
 * impersonation hole) and maps the store's result to a status code:
 *   - classic module switched off in /admin -> 403 { error: "unavailable" }
 *   - unauthenticated, or a session user that is not a player -> 401
 *   - event not launched (and not an admin) -> 403 { error: "not-launched" }
 *   - malformed challengeId/flag -> 400
 *   - unknown/deleted challenge -> 404
 *   - cooldown refusal -> 429 { error: "cooldown", retryAt } + Retry-After
 *   - gate refusal (paused/ended/solved/locked/unavailable) -> 403
 *   - grading script failure -> 503
 *   - success -> 200
 *
 * The pre-launch lock (#464) runs after authentication (so an unauthenticated
 * caller still gets the more specific 401) and before `submitFlag` is ever
 * called — a refusal here can never follow a write that already happened.
 * See `requireLaunchedApi` (apps/web/src/lib/launch.ts).
 *
 * Validating `challengeId` against `CLASSIC_ID_RE` here, before the store
 * call, is what lets a store-reported `"invalid"` mean "unknown challenge"
 * (404) rather than "malformed" (400) — this route has already ruled out the
 * shape problem by the time it calls `submitFlag`.
 *
 * No response from this route can ever reveal the submitted flag or a stored
 * one: `SubmitResult` (classic-store's return type) never carries either, by
 * construction — there is no field here to leak.
 */
export async function POST(request: Request) {
  // Module switch (#495). Switching classic off in /admin 404s its board, and
  // this route refuses too, or an answer from a tab opened before the toggle
  // (or a plain curl) would still bank points that reappear on re-enable. It
  // runs FIRST, before the session is read (a switched-off module is not a
  // way to probe a cookie) — and so before `submitFlag`: a refusal can never follow a
  // write. An admin preview is refused too: there is no board to preview.
  // `isModuleLive` never throws; on a settings-read failure it answers from
  // this deployment's default module set (fail-open to the default, like
  // every module consumer). That default is SCORE_IMAGE-derived and never
  // includes classic, so a grade during such a blip is refused and retried —
  // the same answer the board page gives on that request.
  if (!(await isModuleLive("classic"))) {
    return NextResponse.json({ error: "unavailable" }, { status: 403 });
  }

  const player = await getPlayer(request.headers);
  if (!player) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const playerId = player.id;

  // #464 pre-launch lock. Its own refusal — 403 `not-launched` — never a
  // wrong-answer shape. An admin before launch passes as a PREVIEW, and their
  // flag is graded as a dry run: the same script, writing nothing.
  const { refused, preview } = await launchApiAccess(playerId);
  if (refused) return refused;

  // Scoring is per team, and a teamless login's banked points fold into no
  // team total (issue #153). Refused here, AFTER the launch lock (a pre-launch lockout
  // is the more fundamental "not yet") and BEFORE `submitFlag`, so the refusal
  // can never follow a write that already happened — the same ordering rule
  // the launch check above follows. `hasTeam` fails OPEN, so a Redis blip lets
  // the flag through rather than dropping it.
  //
  // This runs before the body is even parsed, so a teamless caller cannot use
  // the response to distinguish a correct flag from a wrong one.
  // A preview (#464) skips the team check: a dry run banks nothing to fold
  // into a team, and organizers usually have none.
  //
  // An admin on a challenge contestants cannot see (disabled, or not yet
  // released) is graded as a dry run too, team or not: the page lets them
  // test it, and nothing may be recorded for them. That needs the id, so for
  // an admin alone the body is read before their team check; everyone else
  // is refused first, with the body unread.
  const admin = !preview && (await isAdminPlayer(playerId).catch(() => false));
  if (!preview && !admin && !(await hasTeam(playerId))) {
    return NextResponse.json({ error: "no-team" }, { status: 403 });
  }

  const body = await request.json().catch(() => ({}));
  const challengeId = typeof body.challengeId === "string" ? body.challengeId : "";
  const flag = typeof body.flag === "string" ? body.flag : "";
  const dryRun = preview || (admin && CLASSIC_ID_RE.test(challengeId) && (await adminSeesHidden(playerId, challengeId)));

  if (!dryRun && admin && !(await hasTeam(playerId))) {
    return NextResponse.json({ error: "no-team" }, { status: 403 });
  }

  if (!CLASSIC_ID_RE.test(challengeId) || !flag.trim() || flag.length > FLAG_MAX_LEN) {
    return NextResponse.json({ error: "invalid request" }, { status: 400 });
  }

  // The account check sits right before the write, after the body is read:
  // a deleted player's cached session passes getPlayer, and a slow body
  // must not widen the gap between the check and the write.
  if (!(await accountExists(player.id))) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  // Captured before grading: a master reset during grading must reject the
  // eventual feed write rather than let this pre-reset solve into the new event.
  const feedGeneration = dryRun ? null : await captureRecentSolvesGeneration();
  const result = await submitFlag(playerId, challengeId, flag, { dryRun });
  if (result.ok) {
    // An admin preview (#464): graded by the same script, nothing recorded —
    // and nothing logged either, so the activity feed never shows a solve
    // that did not happen. `dryRun` rides along so the UI can say so.
    if (result.dryRun) {
      return result.correct
        ? NextResponse.json({ correct: true, points: result.points, dryRun: true })
        : NextResponse.json({ correct: false, dryRun: true });
    }
    if (!result.correct) return NextResponse.json({ correct: false });
    // Activity log and projector feed: fresh solves only — an idempotent
    // re-submission banked nothing and would double-count the event. The id,
    // never the flag; both writers are fail-open, so neither can fail a solve
    // that already landed.
    if (!result.already) {
      await Promise.all([
        logActivity("classic-solve", player, challengeId),
        recordRecentSolve({
          module: "classic",
          challengeId,
          points: result.points,
          playerId,
          generation: feedGeneration,
        }),
      ]);
    }
    // First blood (#590): non-blocking by contract — notifyFirstBlood never
    // throws, and this solve has already banked, so a Discord hiccup can
    // never surface here. Fresh solves only, same guard as logActivity.
    if (!result.already) {
      void notifyFirstBlood({ module: "classic", challengeId, playerId, points: result.points });
    }
    // `already` (this login had banked this flag before — see SubmitResult)
    // rides along so the client can say so, instead of reading the
    // accompanying `points: 0` as an award of nothing.
    return result.already
      ? NextResponse.json({ correct: true, points: result.points, already: true })
      : NextResponse.json({ correct: true, points: result.points });
  }

  if (result.reason === "invalid") {
    return NextResponse.json({ error: "challenge not found" }, { status: 404 });
  }
  if (result.reason === "error") {
    return NextResponse.json({ error: "classic grading failed" }, { status: 503 });
  }
  if (result.reason === "cooldown") {
    return cooldownResponse(result.retryAt);
  }
  // paused | ended | solved | locked | unavailable
  return NextResponse.json({ error: result.reason }, { status: 403 });
}
