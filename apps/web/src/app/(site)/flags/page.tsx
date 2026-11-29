// Server Component: reads the session and the classic module's public-safe
// data (`listChallenges()` never returns a flag, in either form — see
// classic-store.ts), then derives each challenge's PER-VIEWER status
// server-side and hands a plain view model down to <ChallengeBoard>. Data (and
// auth) in, interactivity down — same split as quiz/page.tsx.
//
// Gated on the module registry rather than on auth: this route only exists at
// all when the classic module is enabled (module contract §5.4), so an event
// without it 404s here exactly like any other unknown route. Session is
// optional — a signed-out visitor can still see the challenges, same as the
// public leaderboard; only submitting requires auth, enforced by
// /api/classic/submit itself.

import type { Metadata } from "next";
import { teamSolveBoard } from "@/lib/team-solve-counts";
import PreviewBanner from "@/components/preview-banner";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import ModuleEmptyState from "@/components/module-empty-state";
import PageHeader from "@/components/page-header";
import ChallengeBoard, { type ClassicChallengeView } from "@/components/challenge-board";
import { deriveStatus } from "@/lib/derive-status";
import { isAdminPlayer } from "@/lib/admin-auth";
import { getPlayer } from "@/lib/player";
import { getAdminSettings } from "@/lib/admin-store";
import { listStories,
  CLASSIC_COOLDOWN_SEC,
  getViewerClassic,
  listCategories,
  listChallenges,
  type ViewerClassic,
} from "@/lib/classic-store";
import { isModuleLive } from "@/lib/enabled-modules";
import { redirectIfNotLaunched } from "@/lib/launch";
import { getTeamClassicSolvedIds } from "@/lib/classic-team";
import { isLocked, lockedLabel, storyPositions } from "@/lib/story-lock";
import StoryLanes, { type StoryLaneView, type StoryStepView } from "@/components/story-lanes";
import { getClassicHintIds } from "@/lib/hint-store";
import { visibleNow } from "@/lib/classic-release";
import { getResolvedModules } from "@/lib/resolved-modules";
import { redirectIfTeamless } from "@/lib/require-team";
import { errorLabel } from "@/lib/error-label";

const DEFAULT_TITLE = "Jeopardy";
const DEFAULT_BLURB = "Find the flag, submit the string, take the points.";

// `metadata` is a static export and cannot await Redis for the organizer's
// resolved title, so this is `generateMetadata` instead — see
// resolved-modules.ts for why every consumer of it renders dynamically.
export async function generateMetadata(): Promise<Metadata> {
  const mod = (await getResolvedModules()).find((m) => m.id === "classic");
  return {
    title: mod?.title ?? DEFAULT_TITLE,
    description: mod?.blurb ?? DEFAULT_BLURB,
  };
}

export default async function FlagsPage() {
  if (!(await isModuleLive("classic"))) notFound();

  const player = await getPlayer(await headers());
  const playerId = player?.id;
  // #464 pre-launch lock: before ANY content load below. A refused viewer
  // (not launched, not an admin) goes to the landing page.
  const launch = await redirectIfNotLaunched(playerId);
  // Drives the empty state's authoring route only — same check `/admin` and
  // every `/api/admin/*` route gate on, so a link is never offered to someone
  // the admin page would then 403 at. Mirrors quiz/page.tsx.
  const viewerIsAdmin = await isAdminPlayer(playerId);

  // Solves only count for a team (issue #153), and the submit route refuses a
  // teamless login. Sending them to set a team up first means nobody learns
  // that by submitting a flag and watching it not count. Before the loads
  // below, so a redirect never follows work that was thrown away.
  await redirectIfTeamless(playerId, { isAdmin: viewerIsAdmin });

  // A failed challenge, viewer, story or category read renders the page with
  // an "unavailable" card in place of the board. Never an empty board (that
  // reads as "no challenges yet"), never challenges without the viewer's
  // solves (that would offer solved flags again as open), never the board
  // without its stories ("no stories" would put every locked step on it), and
  // never tiles without the category headings they are grouped under.
  const [classicData, solveBoard, settings, modules, storedHintIds] = await Promise.all([
    Promise.all([
      // A hidden challenge (disabled, or not yet released) does not exist
      // here: it is left out before anything is built from the list, so no
      // tile, lane step, count, first blood or hint marker can carry it, and a
      // story's chain closes up around it. An admin preview shows what
      // contestants will see.
      listChallenges().then(visibleNow),
      playerId ? getViewerClassic(playerId) : Promise.resolve<ViewerClassic>({ solved: {}, attempts: {} }),
      listStories(),
      listCategories(),
    ]).catch((err: unknown) => {
      console.error("flags page: challenge/viewer/story/category read failed:", errorLabel(err));
      return null;
    }),
    // Team counts (#595) and first blood (#188), from one read of the
    // members' solve rows. Null when that read failed: neither is shown.
    teamSolveBoard("classic"),
    // Fails OPEN: a Redis blip here must
    // not take the whole public board down over a cooldown override, so a
    // rejected settings read falls back to `null` (-> the module default
    // below) rather than failing the page.
    getAdminSettings().catch(() => null),
    getResolvedModules(),
    getClassicHintIds(),
  ]);
  const noViewer: ViewerClassic = { solved: {}, attempts: {} };
  const [challenges, viewerClassic, stories, categories] = classicData ?? [[], noViewer, [], []];
  const visibleIds = new Set(challenges.map((c) => c.id));
  const hintIds = storedHintIds.filter((id) => visibleIds.has(id));
  // The team's solves decide which story steps are open; only read when a
  // story exists, and "nothing solved" for a signed-out visitor.
  // A failed read here gets the same "unavailable" card as the board's own
  // reads: never "nothing solved", which would show the team's open steps
  // as locked.
  const teamSolvedOrNull =
    stories.length > 0 && playerId
      ? await getTeamClassicSolvedIds(playerId).catch((err: unknown) => {
          console.error("flags page: team progress read failed:", errorLabel(err));
          return null;
        })
      : new Set<string>();
  const boardUnavailable = classicData === null || teamSolvedOrNull === null;
  const teamSolved = teamSolvedOrNull ?? new Set<string>();

  const mod = modules.find((m) => m.id === "classic");
  const moduleTitle = mod?.title ?? DEFAULT_TITLE;
  // The organizer-editable blurb, which is the MODULE's own description of
  // itself and belongs in the page's lede — see quiz/page.tsx's identical
  // note on why this must never be read off the registry default directly.
  const blurb = mod?.blurb ?? DEFAULT_BLURB;

  const cooldownMs = (settings?.classicCooldownSec ?? CLASSIC_COOLDOWN_SEC) * 1000;

  // Built field by field from the public `Challenge` shape plus this
  // challenge's solve count and this viewer's derived status — never a
  // spread of a raw store record, which is how a flag would leak.
  const viewChallenges: ClassicChallengeView[] = challenges.map((c) => ({
    id: c.id,
    title: c.title,
    category: c.category,
    description: c.description,
    points: c.points,
    // Teams, not players (#595): scoring is per team. Null when unread.
    teamsSolved: solveBoard ? (solveBoard.counts.get(c.id) ?? 0) : null,
    // #188: the first solver's display name, display only. Carried on every view,
    // but a LOCKED story step's view is never rendered: its lane entry is
    // built from its position alone, below, and it is kept out of the grid
    // and the run rail.
    firstBlood: solveBoard?.firstBlood.get(c.id)?.name ?? null,
    // Listed explicitly, like every field above it — this map is deliberately
    // NOT a spread of the store record, because a spread is how a flag leaks.
    caseSensitive: c.caseSensitive,
    ...deriveStatus(viewerClassic.solved[c.id], viewerClassic.attempts[c.id], cooldownMs),
  }));

  // #463: story lanes, and the category grid WITHOUT any story step (each
  // challenge has exactly one place on the board). A locked step's view is
  // just its position — the challenge's own fields never reach the render.
  const positions = storyPositions(stories, visibleIds);
  const byId = new Map(viewChallenges.map((c) => [c.id, c]));
  const storyLanes: StoryLaneView[] = stories
    .map((st) => ({
      id: st.id,
      title: st.title,
      intro: st.intro,
      steps: st.steps
        .filter((id) => byId.has(id))
        .map((id): StoryStepView => {
          const pos = positions.get(id)!;
          // An admin preview (#464) sees every step open, to test the story.
          if (!launch.preview && isLocked(pos, teamSolved)) return { locked: true, key: `${st.id}:${pos.position}`, label: lockedLabel(pos) };
          const c = byId.get(id)!;
          return {
            locked: false,
            id,
            title: c.title,
            category: c.category,
            points: c.points,
            solved: c.status === "solved",
            position: pos.position,
            total: pos.total,
            teamsSolved: c.teamsSolved,
            firstBlood: c.firstBlood ?? null,
          };
        }),
    }))
    .filter((lane) => lane.steps.length > 0);
  const boardChallenges = viewChallenges.filter((c) => !positions.has(c.id));

  // Per-VIEWER state, so it sits above the board rather than in the header.
  // Signed in, the board's "Your run" rail carries the solved and point
  // totals — a sentence restating the same numbers directly above it was the
  // same fact twice (the duplication quiz/page.tsx also removed). Only the
  // signed-out prompt has no rail to defer to.
  const progress = playerId ? null : "Sign in to submit flags.";

  return (
    <div className="flex flex-col gap-8">
      {/* #464: an admin browsing before launch sees what contestants will. */}
      {launch.preview && <PreviewBanner />}
      {/* The eyebrow names WHAT THE PAGE LISTS, the title names the module —
          eyebrow={moduleTitle} rendered the same words twice, stacked
          ("QUIZ" over "Quiz"), which read as a template slip rather than a
          kicker (issue #200, tier 4). Same pattern as /challenges' own
          "Targets" eyebrow, and it stays accurate whatever the organizer
          renames the module to. */}
      <PageHeader eyebrow="Flag board" title={moduleTitle} description={blurb} />
      {/* The progress line sits OUTSIDE the empty-state branch on purpose —
          see quiz/page.tsx's identical note. Nesting it inside a
          `challenges.length > 0` branch would quietly take the "Sign in with
          GitHub" prompt away from a signed-out visitor looking at a board
          whose challenges haven't been authored yet. */}
      <div className="flex flex-col gap-4">
        {progress && <p className="text-sm text-zinc-400">{progress}</p>}
        {boardUnavailable ? (
          <ModuleEmptyState message="The challenges are unavailable right now. Try again shortly." authoring={null} />
        ) : challenges.length === 0 ? (
          <ModuleEmptyState
            message={
              viewerIsAdmin
                ? "No challenges yet. Add the first one from the admin panel."
                : "No challenges are available yet. Check back soon."
            }
            authoring={viewerIsAdmin ? { href: "/admin?tab=classic", label: "Author challenges" } : null}
          />
        ) : (
          <>
          <StoryLanes stories={storyLanes} basePath="/flags" />
          <ChallengeBoard
            categories={categories}
            challenges={boardChallenges}
            runExtras={viewChallenges.filter((c) => positions.has(c.id) && storyLanes.some((l) => l.steps.some((st) => !st.locked && st.id === c.id)))}
            authenticated={Boolean(playerId)}
            hintIds={hintIds}
            basePath="/flags"
          />
          </>
        )}
      </div>
    </div>
  );
}
