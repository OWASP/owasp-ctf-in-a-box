import { NextResponse } from "next/server";
import { accountExists } from "@/lib/account-exists";
import { getPlayer } from "@/lib/player";
import { logActivity } from "@/lib/activity-log";
import { notifyFirstBlood } from "@/lib/announce/notify";
import { isModuleLive } from "@/lib/enabled-modules";
import { launchApiAccess } from "@/lib/launch";
import { answerQuestion, QUIZ_ID_RE } from "@/lib/quiz-store";
import { captureRecentSolvesGeneration, recordRecentSolve } from "@/lib/recent-solves";
import { cooldownResponse } from "@/lib/cooldown-response";
import { hasTeam } from "@/lib/team-store";

/** Validating against `quiz-store`'s own exported `QUIZ_ID_RE` (rather than
 *  a local copy) rejects a malformed request here, before it ever reaches
 *  `answerQuestion`, and keeps a single source of truth for the pattern —
 *  a local copy could silently desync if the store's ever changed. Because
 *  of that upfront check, any `"invalid"` reason the store itself returns
 *  can only mean the question id doesn't exist (GRADE_SCRIPT's "missing"
 *  branch) — not a shape problem this route already ruled out — which is
 *  what lets this route tell "malformed" (400) apart from "unknown
 *  question" (404) even though the store reports both under the same
 *  reason string. */
function isChoiceList(v: unknown): v is string[] {
  return Array.isArray(v) && v.length > 0 && v.every((c) => typeof c === "string" && QUIZ_ID_RE.test(c));
}

/**
 * Submits a graded answer for one quiz question.
 *
 * `answerQuestion` is authoritative on the attempt cap, cooldown, and
 * grading (its Lua script re-checks everything atomically) — this route
 * never re-implements or second-guesses that enforcement. It only derives
 * the player id from the session (never the request body) and maps the store's
 * result to a status code:
 *   - quiz module switched off in /admin -> 403 { error: "unavailable" }
 *   - unauthenticated, or a session user that is not a player -> 401
 *   - event not launched (and not an admin) -> 403 { error: "not-launched" }
 *   - malformed questionId/choices -> 400
 *   - unknown/missing question -> 404
 *   - cooldown refusal -> 429 { error: "cooldown", retryAt } + Retry-After
 *   - gate refusal (paused/ended/answered/exhausted/unavailable) -> 403
 *   - grading script failure -> 503
 *   - success -> 200
 *
 * The pre-launch lock (#464) runs after authentication (so an unauthenticated
 * caller still gets the more specific 401) and before `answerQuestion` is
 * ever called — a refusal here can never follow a write that already
 * happened. See `requireLaunchedApi` (apps/web/src/lib/launch.ts).
 *
 * No response from this route can ever reveal the correct choice ids:
 * `AnswerResult` (quiz-store's return type) never carries them, by
 * construction — there is no field here to leak.
 */
export async function POST(request: Request) {
  // Module switch (#495). Switching the quiz off in /admin 404s its board, and
  // this route refuses too, or an answer from a tab opened before the toggle
  // (or a plain curl) would still bank points that reappear on re-enable. It
  // runs FIRST, before the session is read (a switched-off module is not a
  // way to probe a cookie) — and so before `answerQuestion`: a refusal can never follow a
  // write. An admin preview is refused too: there is no board to preview.
  // `isModuleLive` never throws; on a settings-read failure it answers from
  // this deployment's default module set (fail-open to the default, like
  // every module consumer). That default is SCORE_IMAGE-derived and never
  // includes quiz, so a grade during such a blip is refused and retried —
  // the same answer the board page gives on that request.
  if (!(await isModuleLive("quiz"))) {
    return NextResponse.json({ error: "unavailable" }, { status: 403 });
  }

  const player = await getPlayer(request.headers);
  if (!player) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const playerId = player.id;

  // #464 pre-launch lock. Its own refusal — 403 `not-launched` — never a
  // wrong-answer shape. An admin before launch passes as a PREVIEW, and their
  // answer is graded as a dry run: the same script, writing nothing.
  const { refused, preview } = await launchApiAccess(playerId);
  if (refused) return refused;

  // Scoring is per team, and a teamless login's banked points fold into no
  // team total (issue #153). Refused here, AFTER the launch lock (a pre-launch lockout
  // is the more fundamental "not yet") and BEFORE `answerQuestion`, so the
  // refusal can never follow a write that already happened — the same ordering
  // rule the launch check above follows. `hasTeam` fails OPEN, so a Redis blip
  // lets the answer through rather than dropping it.
  // A preview (#464) skips the team check: a dry run banks nothing to fold
  // into a team, and organizers usually have none.
  if (!preview && !(await hasTeam(playerId))) {
    return NextResponse.json({ error: "no-team" }, { status: 403 });
  }

  const body = await request.json().catch(() => ({}));
  const questionId = typeof body.questionId === "string" ? body.questionId : "";
  const choices = body.choices;
  if (!QUIZ_ID_RE.test(questionId) || !isChoiceList(choices)) {
    return NextResponse.json({ error: "invalid request" }, { status: 400 });
  }

  // The account check sits right before the write, after the body is read:
  // a deleted player's cached session passes getPlayer, and a slow body
  // must not widen the gap between the check and the write.
  if (!(await accountExists(player.id))) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  // Captured before grading: a master reset during grading must reject the
  // eventual feed write rather than let this pre-reset solve into the new event.
  const feedGeneration = preview ? null : await captureRecentSolvesGeneration();
  const result = await answerQuestion(playerId, questionId, choices, { dryRun: preview });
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
    // re-submission banked nothing. The question id, never the choices; both
    // writers are fail-open, so neither can fail an answer that already landed.
    if (!result.already) {
      await Promise.all([
        logActivity("quiz-solve", player, questionId),
        recordRecentSolve({
          module: "quiz",
          challengeId: questionId,
          points: result.points,
          playerId,
          generation: feedGeneration,
        }),
      ]);
    }
    // First blood (#590): non-blocking, fresh solves only — same contract
    // as classic/submit's hook.
    if (!result.already) {
      void notifyFirstBlood({ module: "quiz", challengeId: questionId, playerId, points: result.points });
    }
    // `already` (this login had banked this question before — see
    // AnswerResult) rides along so the client can say so, instead of
    // reading the accompanying `points: 0` as an award of nothing.
    return result.already
      ? NextResponse.json({ correct: true, points: result.points, already: true })
      : NextResponse.json({ correct: true, points: result.points });
  }

  if (result.reason === "invalid") {
    return NextResponse.json({ error: "question not found" }, { status: 404 });
  }
  if (result.reason === "error") {
    return NextResponse.json({ error: "quiz grading failed" }, { status: 503 });
  }
  if (result.reason === "cooldown") {
    return cooldownResponse(result.retryAt);
  }
  // paused | ended | answered | exhausted | unavailable
  return NextResponse.json({ error: result.reason }, { status: 403 });
}
