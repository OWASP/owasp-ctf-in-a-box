import { NextResponse } from "next/server";
import { getPlayer } from "@/lib/player";
import { getViewerHints, resolveHintConfig } from "@/lib/hint-store";
import { listChallenges, listStories } from "@/lib/classic-store";
import { visibleNow } from "@/lib/classic-release";
import { getTeamClassicSolvedIds } from "@/lib/classic-team";
import { storyPositions } from "@/lib/story-lock";
import { errorLabel } from "@/lib/error-label";
import { requireLaunchedApi } from "@/lib/launch";

/** The viewer's bought Jeopardy hint texts, minus any for a challenge that is
 *  hidden now or story-locked for this viewer: on the contestant side it does
 *  not exist, for its buyers too. The spend and count are untouched. Fails
 *  CLOSED: when the challenge/story reads fail, no Jeopardy text is returned
 *  rather than one that might be hidden or locked. */
async function visibleClassicHints(
  playerId: string,
  texts: Record<string, string>,
  levels: Record<string, Record<number, string>>,
): Promise<{ classic: Record<string, string>; classicLevels: Record<string, Record<number, string>> }> {
  if (Object.keys(texts).length === 0 && Object.keys(levels).length === 0) return { classic: texts, classicLevels: levels };
  try {
    const [challenges, stories] = await Promise.all([listChallenges(), listStories()]);
    const visible = new Set(visibleNow(challenges).map((c) => c.id));
    const positions = storyPositions(stories, visible);
    const needsSolved = [...visible].some((id) => positions.get(id)?.prereq);
    const solved = needsSolved ? await getTeamClassicSolvedIds(playerId) : new Set<string>();
    const allowed = new Set([...visible].filter((id) => {
      const prereq = positions.get(id)?.prereq;
      // A solved step stays open even if its prerequisite is now unsolved,
      // matching the challenge page's isLocked exception.
      return solved.has(id) || !prereq || solved.has(prereq);
    }));
    return {
      classic: Object.fromEntries(Object.entries(texts).filter(([id]) => allowed.has(id))),
      classicLevels: Object.fromEntries(Object.entries(levels).filter(([id]) => allowed.has(id))),
    };
  } catch (err) {
    console.error("hints: challenge read failed, withholding Jeopardy hint text:", errorLabel(err));
    return { classic: {}, classicLevels: {} };
  }
}

/** The signed-in viewer's full hint state (all apps) — lets the challenges
 *  page pre-reveal everything already bought with a single fetch. */
export async function GET(request: Request) {
  const player = await getPlayer(request.headers);
  if (!player) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const playerId = player.id;
  // The pre-launch lock comes before any store read: an admin passes as a
  // preview, everyone else gets the same 403 `not-launched` the other module
  // routes give.
  const refused = await requireLaunchedApi(player.id);
  if (refused) return refused;

  const hints = await getViewerHints(playerId);
  const { enabled, cost } = await resolveHintConfig();
  const visibleClassic = await visibleClassicHints(playerId, hints.classic, hints.classicLevels);
  return NextResponse.json({
    enabled,
    cost,
    purchased: hints.purchased,
    classic: visibleClassic.classic,
    classicLevels: visibleClassic.classicLevels,
    spent: hints.spent,
    count: hints.count,
  });
}
