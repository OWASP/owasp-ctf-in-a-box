import { NextResponse } from "next/server";
import { getViewerClassic, listChallenges, listStories } from "@/lib/classic-store";
import { visibleNow } from "@/lib/classic-release";
import { isLocked, lockedLabel, storyPositions } from "@/lib/story-lock";
import { getTeamClassicSolvedIds, unlockingSolvedIds } from "@/lib/classic-team";
import { getPlayer, PLAYER_ID_RE } from "@/lib/player";
import { isModuleLive } from "@/lib/enabled-modules";
import { requireLaunchedApi } from "@/lib/launch";
import { getViewerQuiz, listQuestions } from "@/lib/quiz-store";
import { errorLabel } from "@/lib/error-label";

/** How many players one request may union — a team's roster, not a scrape. */
const MAX_PLAYERS = 8;

/** `hidden` marks a story step redacted for this viewer: placeholder label,
 *  0 points, never `done` — nothing about it per position (ADR 60). */
type Item = { id: string; label: string; points: number; done: boolean; earnedPoints?: number; hidden?: true };

/**
 * Per-item quiz/classic completion for a player id (an expanded leaderboard
 * row) or a roster (an expanded team row, whose completion is the members'
 * union — the same union the team's banked points already reflect).
 *
 * Public and read-only, like the leaderboard it serves: WHO has solved WHAT
 * is already on the board as counts, and every label here (a question's
 * prompt, a challenge's title) is on a public page. What must never leave
 * this route is grading material — items are built field by field from the
 * public records, and the viewer maps carry only ids and banked points.
 */
export async function GET(request: Request) {
  // #464 pre-launch lock: this returns challenge titles and points, which is
  // module content. The session is optional here (the board is public once
  // launched); it is read only so an admin's preview board still loads.
  const viewer = await getPlayer(request.headers).catch(() => null);
  const notLaunched = await requireLaunchedApi(viewer?.id);
  if (notLaunched) return notLaunched;

  const raw = new URL(request.url).searchParams.get("players") ?? "";
  const players = raw.split(",").map((p) => p.trim()).filter(Boolean);
  if (players.length === 0 || players.length > MAX_PLAYERS || !players.every((p) => PLAYER_ID_RE.test(p))) {
    return NextResponse.json({ error: "bad players" }, { status: 400 });
  }

  const [quizLive, classicLive] = await Promise.all([isModuleLive("quiz"), isModuleLive("classic")]);

  // A failed quiz read is contained to the quiz half: `quiz` stays null and
  // `quizUnavailable` says why, so the classic list below still ships and the
  // client can tell a failure from a module that is off.
  let quiz: Item[] | null = null;
  let quizUnavailable = false;
  if (quizLive) {
    try {
      const [questions, viewers] = await Promise.all([
        listQuestions(),
        Promise.all(players.map((p) => getViewerQuiz(p))),
      ]);
      quiz = questions.map((q) => {
        const hit = viewers.map((v) => v.answered[q.id]).find(Boolean);
        return { id: q.id, label: q.prompt, points: q.points, done: Boolean(hit), earnedPoints: hit?.points };
      });
    } catch (err) {
      console.error("board items: quiz read failed:", errorLabel(err));
      quizUnavailable = true;
    }
  }

  // The same containment for a failed Jeopardy read: `classic` stays null,
  // `classicUnavailable` says why, and the quiz list above still ships. The
  // story read is inside it, so a failure there never ships unredacted steps.
  let classic: Item[] | null = null;
  let classicHiddenSolved = 0;
  let classicUnavailable = false;
  if (classicLive) {
    try {
      const [storedChallenges, viewers, stories] = await Promise.all([
        listChallenges(),
        Promise.all(players.map((p) => getViewerClassic(p))),
        listStories(),
      ]);
      // A hidden challenge (disabled, or not yet released) does not exist here,
      // for the team that solved it too: left out before anything is built, so
      // the story chain below closes up around it.
      const challenges = visibleNow(storedChallenges);
      // #463: a story step is redacted to its position alone — label, points
      // AND id, since an id is derived from the title — unless it is open BOTH
      // for the queried players (the team whose row this is) AND for the
      // VIEWER's own team. This route is public, so the queried team alone
      // would let anyone read the leader's unlocked steps by expanding a row.
      const positions = storyPositions(stories, new Set(challenges.map((c) => c.id)));
      // What the team SOLVED (the union its points fold) is not what it has
      // UNLOCKED: a member's solve opens the next step only if they made it
      // while on their current team (#602, ADR 60), so a step carried in from
      // another team counts toward the points and the done marks, not the lock.
      const teamSolved = new Set(viewers.flatMap((v) => Object.keys(v.solved)));
      const [teamUnlocked, viewerSolved] =
        positions.size > 0
          ? await Promise.all([
              unlockingSolvedIds(players),
              viewer ? getTeamClassicSolvedIds(viewer.id) : Promise.resolve(new Set<string>()),
            ])
          : [new Set<string>(), new Set<string>()];
      classic = challenges.map((c) => {
        const pos = positions.get(c.id);
        if (pos && (isLocked(pos, teamUnlocked) || isLocked(pos, viewerSolved))) {
          // Nothing per position crosses (ADR 60): not which hidden steps the
          // team solved, not their points. Only the count below does, which
          // the row's own solved figure already implies.
          if (teamSolved.has(c.id)) classicHiddenSolved += 1;
          return { id: `locked:${pos.storyId}:${pos.position}`, label: lockedLabel(pos), points: 0, done: false, hidden: true };
        }
        const hit = viewers.map((v) => v.solved[c.id]).find(Boolean);
        return { id: c.id, label: c.title, points: c.points, done: Boolean(hit), earnedPoints: hit?.points };
      });
    } catch (err) {
      console.error("board items: classic read failed:", errorLabel(err));
      classicUnavailable = true;
    }
  }

  return NextResponse.json({
    quiz,
    classic,
    classicHiddenSolved,
    ...(quizUnavailable ? { quizUnavailable: true } : {}),
    ...(classicUnavailable ? { classicUnavailable: true } : {}),
  });
}
