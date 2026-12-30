// Gated Server Component: real gate (proxy.ts only does an optimistic cookie
// check — this getSession call is what actually matters). Loads the
// contestant's progress from the active leaderboard source and renders their
// dossier: identity, overall progress, per-app breakdown, and team control.

import { isLocked, storyPositions } from "@/lib/story-lock";
import { unlockingSolvedIds } from "@/lib/classic-team";
import { classicReachableDenominator } from "@/lib/leaderboard/denominators";
import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import Image from "next/image";
import Link from "next/link";
import PageHeader from "@/components/page-header";
import AppBreakdown from "@/components/app-breakdown";
import ProgressRow, { moduleUnit } from "@/components/progress/progress-row";
import ChallengeList from "@/components/progress/challenge-list";
import RemainingLine from "@/components/progress/remaining-line";
import { maxPointsAcrossModules, offBoardClassicPoints } from "@/app/(site)/profile/module-blocks";
import { visibleNow } from "@/lib/classic-release";
import { fillStyle } from "@/components/progress/progress-bar";
import ProfileStatTiles, { type StatTile } from "@/components/profile-stat-tiles";
import { loadTeamStanding } from "@/app/(site)/profile/team-standing";
import {
  buildModuleProgress,
  moduleItemsFor,
  moduleRow,
  remainingFor,
  type ProfileModuleInput,
} from "@/app/(site)/profile/module-blocks";
import TeamCard from "@/components/team-card";
import TeamProgress from "@/components/team-progress";
import type { AppId } from "@/lib/apps";
import { getEnabledApps, getEnabledAppsById, getEnabledTotals } from "@/lib/enabled-apps";
import { getPlayer } from "@/lib/player";
import { getGithubLink } from "@/lib/github-link";
import { errorLabel } from "@/lib/error-label";
import LinkGithubButton from "@/components/link-github-button";
import { configuredProviders } from "@/lib/sign-in-providers";
import AddPasswordForm from "@/components/add-password-form";
import { hasPassword } from "@/lib/username-store";
import { firstParam, linkNotice } from "@/app/(site)/profile/link-notice";
import { listStories,
  getClassicTotals,
  getTeamClassicTotalsBatch,
  getViewerClassic,
  listChallenges,
  type Challenge,
  type ClassicTotal,
  type ViewerClassic,
} from "@/lib/classic-store";
import { getViewerHints } from "@/lib/hint-store";
import type { AppProgress, LeaderboardEntry } from "@/lib/leaderboard/types";
import { getLeaderboardSource } from "@/lib/leaderboard/source";
import { challengeTotal, liveSourceTotal } from "@/lib/leaderboard/non-patched";
import { getQuizTotals, getViewerQuiz, listQuestions, type Question, type QuizTotal, type ViewerQuiz } from "@/lib/quiz-store";
import { getEnabledModuleIds } from "@/lib/enabled-modules";
import { getResolvedModules } from "@/lib/resolved-modules";
import { getViewerTeam, resolveTeamMaxMembers, TEAM_WRITES_ENABLED } from "@/lib/team-store";
import { teamKey } from "@/lib/team-keys";
import { getAdminSettings, effectiveRegistrationOpen } from "@/lib/admin-store";
import { upstashPipeline } from "@/lib/upstash";
import { getSite } from "@/lib/site";

// TeamCard needs the captain id (to gate captain-only controls) and the
// current join code (to display it), neither of which `TeamInfo` carries, so
// the two fields are read here from the team hash — one pipeline, both HGETs.
// The key comes from the shared `teamKey` builder (team-keys.ts, ADR 48), never
// an open-coded key string — that is how two readers of the same data drift
// apart, and team-keys.test.ts scans this file to keep it that way.
// Live mode only — the mock cookie has no captain/join-code concept.
async function getTeamMeta(slug: string): Promise<{ captain: string | null; joinCode: string | null }> {
  if (!TEAM_WRITES_ENABLED) return { captain: null, joinCode: null };
  try {
    const [captainRes, codeRes] = await upstashPipeline([
      ["HGET", teamKey(slug), "captain"],
      ["HGET", teamKey(slug), "joinCode"],
    ]);
    return {
      captain: typeof captainRes.result === "string" && captainRes.result ? captainRes.result : null,
      joinCode: typeof codeRes.result === "string" && codeRes.result ? codeRes.result : null,
    };
  } catch {
    return { captain: null, joinCode: null };
  }
}

export async function generateMetadata(): Promise<Metadata> {
  const event = await getSite();
  return {
    title: "Profile",
    // Generic on purpose — "challenges" is secure-development's own noun, and
    // this page must read cleanly on a quiz-only event too. Mirrors
    // leaderboard/page.tsx's equally module-agnostic description.
    description: `Your personal progress in ${event.name}.`,
  };
}

/** A failed quiz read on this page: logged, and read as null so the page
 *  renders with the quiz marked unavailable. */
function quizReadFailed(err: unknown): null {
  console.error(`profile: quiz read failed: ${errorLabel(err)}`);
  return null;
}

/** A failed Jeopardy read on this page, contained the same way. */
function classicReadFailed(err: unknown): null {
  console.error(`profile: classic read failed: ${errorLabel(err)}`);
  return null;
}

/** A failed hint read: the net score cannot be known without the spend, so
 *  it is withheld rather than shown with no penalty subtracted. */
function hintsReadFailed(err: unknown): null {
  console.error(`profile: hint read failed: ${errorLabel(err)}`);
  return null;
}

/** The viewer's own progress page: the shared leaderboard pipeline for the
 *  totals, plus the per-item reads no list row carries — the viewer's solve
 *  records and their team's story locks — which set the classic reachable
 *  denominator and keep locked steps' titles and points off the page. */
export default async function ProfilePage({
  searchParams,
}: {
  /** The GitHub link round-trip returns here: `error` is better-auth's code,
   *  `linked=github` marks a return from a link the player started. */
  searchParams?: Promise<{ error?: string | string[]; linked?: string | string[] }>;
} = {}) {
  const player = await getPlayer(await headers());
  if (!player) redirect("/");
  if (!player.username) redirect("/welcome?next=/profile");
  const playerId = player.id;
  const avatar = player.image ?? (player.githubLogin ? `https://avatars.githubusercontent.com/${player.githubLogin}` : null);

  const liveModules = await getEnabledModuleIds();
  const quizEnabled = liveModules.has("quiz");
  const classicEnabled = liveModules.has("classic");
  const secureDevEnabled = liveModules.has("secure-development");

  // A failed read omits the GitHub block rather than 500ing the whole page.
  const params = await searchParams;
  let githubLink: Awaited<ReturnType<typeof getGithubLink>> | undefined;
  if (secureDevEnabled) {
    try {
      githubLink = await getGithubLink(playerId);
    } catch (err) {
      console.error(`profile: github link read failed: ${errorLabel(err)}`);
    }
  }
  // A failed read hides the card: offering to add a password the account may
  // already have would only end in a refusal.
  let canAddPassword = false;
  try {
    canAddPassword = !(await hasPassword(playerId));
  } catch (err) {
    console.error(`profile: password read failed: ${errorLabel(err)}`);
  }
  const linkMessage =
    githubLink === undefined ? null : linkNotice(firstParam(params?.error), firstParam(params?.linked), githubLink !== null);

  // Quiz/classic totals and item lists are per-player and cheap to fetch
  // here regardless of board size (two HGETALLs each — see getQuizTotals /
  // getClassicTotals), but only when the module is enabled:
  // this must never read `ctf:quiz:*` when quiz is off, nor `ctf:classic:*`
  // when classic is. `resolvedModules`
  // (organizer-renamed titles) is what drives the per-module breakdown below
  // off the enabled-module LIST rather than a per-module branch — see the
  // module block loop.
  const [
    profile,
    storeTeam,
    viewerHints,
    quizTotals,
    quizQuestions,
    classicTotals,
    classicChallenges,
    viewerQuiz,
    viewerClassic,
    resolvedModules,
    maxMembers,
    adminSettings,
    enabledAppsById,
    enabledTotals,
    enabledApps,
  ] =
    await Promise.all([
      getLeaderboardSource().then((source) => source.getUser(playerId)),
      getViewerTeam(playerId),
      getViewerHints(playerId).catch(hintsReadFailed),
      // A failed counter read leaves the quiz unavailable and its points out
      // of the total, as the public board does with the same failure
      // (module-contributions), so the two still agree.
      quizEnabled ? getQuizTotals().catch(quizReadFailed) : Promise.resolve(new Map<string, QuizTotal>()),
      quizEnabled ? listQuestions().catch(quizReadFailed) : Promise.resolve([] as Question[]),
      // Same containment as the quiz pair above: a failed counter read leaves
      // Jeopardy points out of the total, as the public board does.
      classicEnabled ? getClassicTotals().catch(classicReadFailed) : Promise.resolve(new Map<string, ClassicTotal>()),
      // Visible challenges only: a hidden one (disabled, or not yet released)
      // is out of the list, every denominator and the points ceiling. Points
      // banked on it stay, named by the "no longer on the board" line below.
      classicEnabled ? listChallenges().then(visibleNow).catch(classicReadFailed) : Promise.resolve([] as Challenge[]),
      // The viewer's OWN per-item progress, for the blocks' Show-N lists —
      // the same reads the boards themselves make, module-gated identically.
      quizEnabled ? getViewerQuiz(playerId).catch(quizReadFailed) : Promise.resolve<ViewerQuiz>({ answered: {}, attempts: {} }),
      classicEnabled
        ? getViewerClassic(playerId).catch(classicReadFailed)
        : Promise.resolve<ViewerClassic>({ solved: {}, attempts: {} }),
      getResolvedModules(),
      // The SAME resolver joinTeam uses. Reading TEAM_MAX_MEMBERS here instead
      // would advertise a limit the join path does not enforce — the split
      // ADR 31 records from the hint toggle. It rides along in this existing
      // Promise.all, so it costs no extra round-trip.
      resolveTeamMaxMembers(),
      // For the team card's registration-closed explanation. Same
      // read-and-explain the /join/<code> page does: the team routes are the
      // enforcement, this is so a teamless contestant sent here after
      // registration closed reads why, instead of forms that refuse them.
      // Fail-open like the routes' own reads: an error means "open".
      getAdminSettings().catch(() => null),
      getEnabledAppsById(),
      getEnabledTotals(),
      getEnabledApps(),
    ]);

  // Live/mock team membership from the store wins; fall back to whatever the
  // leaderboard source reports (only the mock fixture populates it today).
  const team =
    storeTeam ??
    (profile?.team ? { slug: profile.team, name: profile.teamName ?? profile.team, members: [] } : null);
  const effectiveTeam = team?.slug ?? null;
  const teamMeta = team ? await getTeamMeta(team.slug) : { captain: null, joinCode: null };

  // The team's scoring picture, from the SAME pipeline (and the same overlay
  // order) the public leaderboard runs, so the panel and the board can never
  // disagree about the team's total. A failed read drops the panel, never the
  // page — this is a progress display, not a gate.
  const { standing: teamStanding, memberEntries: teamMemberEntries } = await loadTeamStanding(team);
  const isCaptain = teamMeta.captain !== null && teamMeta.captain === playerId;
  // Both derived through the SAME helper the public leaderboard row uses, so
  // a contestant's own dossier and their board row can't disagree about what
  // "non-patched" counts. This page used to compute it off `profile.total` —
  // the number of challenges with a scored result — which made a contestant
  // with nothing submitted read `0 non-patched / 0 total` on an event with a
  // full catalogue to work through.
  const patchedCount = profile?.patched ?? 0;
  const challengeCount = challengeTotal(enabledTotals.challenges, liveSourceTotal(profile, enabledAppsById));
  // Hint spend is deducted and the app-side modules' points are added, in that
  // order, as overlays — the exact same math (and order) as the leaderboard's
  // withHintPenalties (subtract, floor at 0) followed by
  // withModuleContributions (add quiz and classic points on top) — so the
  // profile matches the contestant's public row.
  const quizTotal = quizTotals?.get(playerId);
  const quizPoints = quizTotal?.points ?? 0;
  const classicTotal = classicTotals?.get(playerId);
  const classicPoints = classicTotal?.points ?? 0;
  // Net-of-hints TOTAL: the penalty subtracts from the all-module sum,
  // floored at 0 — the same math (and the same single application) as the
  // board's withHintPenalties, which now runs as the pipeline's LAST stage.
  // Netting scorer points alone (the old form) made hints free whenever the
  // spend exceeded scorer points — every classic- or quiz-heavy
  // contestant.
  // Null when the hint spend could not be read: the header then draws no bar
  // or "of M" label, and the points tile shows a dash.
  const netPoints =
    viewerHints === null ? null : Math.max(0, (profile?.points ?? 0) + quizPoints + classicPoints - viewerHints.spent);
  // The bar's denominator covers every enabled module, because its numerator
  // does: netPoints already includes quiz and classic. Dividing an all-module
  // numerator by secure-development's maxPoints alone (the old behaviour) let
  // the two drift — a quiz-heavy contestant's bar understated them against a
  // ceiling they weren't playing toward (issue #200, 2.4). Clamped because a
  // deleted question/challenge deliberately leaves banked points in place, so
  // the numerator can legitimately exceed a shrunken denominator.
  // A failed catalogue or viewer read leaves the quiz unavailable rather than
  // empty: its block, item list, stat tile, "still winnable" share and the
  // header's all-module ceiling are all withheld, so no figure divides by a
  // catalogue this page could not read.
  const quizUnavailable = quizEnabled && (quizTotals === null || quizQuestions === null || viewerQuiz === null);
  const quizMaxPoints = (quizQuestions ?? []).reduce((sum, q) => sum + (Number(q.points) || 0), 0);
  // Only the apps the event actually enabled — same filter the per-app grid
  // used before this task, kept so a target an organizer turned off never
  // shows up in the breakdown just because a stale scored row mentions it.
  const appsRecord: Partial<Record<AppId, AppProgress>> = {};
  for (const app of profile?.apps ?? []) {
    if (enabledAppsById[app.app]) appsRecord[app.app] = app;
  }

  // Everything the per-module builders read, in one place — the page fetches,
  // module-blocks.ts does the arithmetic. A module's slice is undefined
  // exactly when that module is disabled, which is what keeps a disabled
  // module out of every derived figure below.
  // #463: story steps still locked for this viewer's team never reach the
  // page — not their title, points or category (review C1). A failed
  // challenge, viewer, story or team read leaves Jeopardy unavailable, the
  // quiz's rule: its block, list, tile, "still winnable" share and the
  // header ceiling are withheld, so nothing divides by an unread catalogue
  // and no locked step can surface through a missing story list.
  let classicUnavailable =
    classicEnabled && (classicTotals === null || classicChallenges === null || viewerClassic === null);
  const classicLocked: Set<string> = new Set();
  let classicReachableTotal = 0;
  let classicReachableMaxPoints = 0;
  // Hoisted because the `moduleInput` literal sits outside this block, and
  // because a disabled classic module must read 0 rather than an
  // uninitialised name.
  let classicLockedCount = 0;
  if (classicEnabled && !classicUnavailable && classicChallenges !== null && viewerClassic !== null) {
    try {
      const stories = await listStories();
      const viewerSolved = viewerClassic.solved;
      // Two sets, two jobs (ADR 60). What OPENS a step is solve-time
      // membership: `unlockingSolvedIds` over the roster this page already
      // resolved counts a member's solve only if their user record still names
      // the team asked about and the solve is no older than their `joinedAt`
      // (the rule `getTeamClassicSolvedIds` applies; with team writes off the
      // cookie team names no record, so it is asked as a team of one). What
      // the CEILING counts is the historical fold: solve records — a teammate's
      // banked solve, including one carried in from another team — keep its
      // points in the total even where it opens nothing. Both halves come from
      // the SAME team read (the roster and the fold below), or they drift apart:
      // pairing a team-wide id set with only the viewer's own records puts a
      // teammate's solve of a since-deleted challenge in the count with no
      // points behind it (issue #570). A solo contestant (no team) is a team of
      // one: their own solves unlock the next step the same way a team's do.
      const roster = [...new Set([playerId, ...(storeTeam?.members ?? [])])];
      const scope = TEAM_WRITES_ENABLED && storeTeam?.slug ? storeTeam.slug : null;
      const solvedRecords: Record<string, { points?: number }> = {};
      const [teamClassic, teamSolved] = await Promise.all([
        storeTeam ? getTeamClassicTotalsBatch([roster]) : Promise.resolve(undefined),
        // No story means nothing to lock: skip the eligibility read entirely.
        stories.length > 0 ? unlockingSolvedIds(roster, scope) : Promise.resolve(new Set<string>()),
      ]);
      if (storeTeam) {
        // Folded through the same `getTeamClassicTotalsBatch` the leaderboard
        // rows use, so the profile and the board can't disagree about what the
        // team solved or what its solves are worth.
        for (const [id, points] of Object.entries(teamClassic?.[0]?.itemPoints ?? {})) {
          solvedRecords[id] = { points };
        }
      } else {
        // No team: no fold read is needed for the records half — they are the
        // same per-player hash this page already read for the Show-N lists, so a
        // challenge they solved and an organizer has since deleted keeps its
        // banked points in the ceiling.
        for (const [id, solve] of Object.entries(viewerSolved)) {
          solvedRecords[id] = { points: solve.points };
        }
      }
      const reachable = classicReachableDenominator(classicChallenges, stories, teamSolved, solvedRecords);
      classicReachableTotal = reachable.total;
      classicReachableMaxPoints = reachable.max;
      classicLockedCount = reachable.locked;
      // Build the locked set for moduleItemsFor filtering (locked live steps
      // only): every step ADR 60 eligibility keeps locked, even one the fold
      // holds a banked solve for. A solve carried in from another team keeps
      // its points in the counts and ceiling above, but it must not surface
      // the step's title — hiding a locked step never drops its records.
      if (stories.length > 0) {
        const positions = storyPositions(stories, new Set(classicChallenges.map((c) => c.id)));
        for (const pos of positions.values()) {
          if (isLocked(pos, teamSolved)) {
            classicLocked.add(pos.id);
          }
        }
      }
    } catch (err) {
      classicReadFailed(err);
      classicUnavailable = true;
    }
  }

  const moduleInput: ProfileModuleInput = {
    profile,
    appsRecord,
    challengeCount,
    enabledMaxPoints: enabledTotals.maxPoints,
    secureDev: secureDevEnabled,
    quiz: quizEnabled
      ? {
          total: quizTotal,
          questions: quizQuestions ?? [],
          maxPoints: quizMaxPoints,
          viewer: viewerQuiz ?? { answered: {}, attempts: {} },
          ...(quizUnavailable ? { unavailable: true as const } : {}),
        }
      : undefined,
    classic: classicEnabled
      ? classicUnavailable
        ? { total: classicTotal, challenges: [], maxPoints: 0, viewer: { solved: {}, attempts: {} }, unavailable: true as const }
        : { total: classicTotal, challenges: classicChallenges ?? [], maxPoints: classicReachableMaxPoints, viewer: viewerClassic ?? { solved: {}, attempts: {} }, locked: classicLocked, reachableTotal: classicReachableTotal, lockedCount: classicLockedCount }
      : undefined,
  };

  // The same union the module rows use, so the header cannot disagree with the
  // rows beneath it: points banked on a challenge an organizer has since
  // deleted still count, and a live-catalogue ceiling alone renders
  // "870 of 850 pts available" (issue #330).
  // Null while the quiz or Jeopardy is unavailable: the ceiling is unknown,
  // and the header then draws neither the bar nor its "of M" label.
  const maxPointsAllModulesOrNull = maxPointsAcrossModules(moduleInput, profile?.points ?? 0);
  const maxPointsAllModules = maxPointsAllModulesOrNull ?? 0;
  // Sources without per-challenge point data (lambda/upstash) report
  // maxPoints 0 — fall back to patched/total so the bar still means something.
  const progressPct =
    maxPointsAllModules > 0
      ? Math.min(100, ((netPoints ?? 0) / maxPointsAllModules) * 100)
      : challengeCount > 0
        ? (patchedCount / challengeCount) * 100
        : 0;
  // Whichever numerator actually drove progressPct above — points when the
  // bar has point data, the patched count when it fell back — so the fill
  // floor triggers exactly when there is genuine nonzero progress to show.
  const progressValue = maxPointsAllModules > 0 ? (netPoints ?? 0) : patchedCount;

  const moduleProgress = buildModuleProgress(moduleInput);
  const classicOffBoard = offBoardClassicPoints(moduleInput);
  // `ModuleDetail`/`AppBreakdown` (the same renderers the leaderboard uses)
  // take a `LeaderboardEntry`; this page only ever has a `UserProfile`, which
  // has no `modules` map, so a minimal stand-in is built here rather than
  // adding a second breakdown renderer for one page.
  const moduleEntry: LeaderboardEntry = {
    rank: 0,
    playerId,
    name: player.name,
    image: player.image,
    team: effectiveTeam,
    points: netPoints ?? 0,
    patched: profile?.patched ?? 0,
    failed: profile?.failed ?? 0,
    total: profile?.total ?? 0,
    apps: appsRecord,
    updatedAt: profile?.updatedAt ?? null,
  };
  const unavailableModule = (id: string): boolean =>
    (id === "quiz" && quizUnavailable) || (id === "classic" && classicUnavailable);
  const moduleBlocks = resolvedModules.filter((m) => moduleProgress[m.id] || unavailableModule(m.id));
  // Header tiles, in enabled-module order. Each denominator is clamped to its
  // own numerator for the same reason every other one on this page is: a
  // deleted item leaves banked points and the count behind it.
  const statTiles: StatTile[] = [
    // Clamped for the same reason the module row's denominator is: a removed
    // target leaves the banked patch count above a shrunken catalogue.
    secureDevEnabled && {
      unit: moduleUnit("secure-development"),
      done: patchedCount,
      total: Math.max(challengeCount, patchedCount),
      accent: "#22c55e",
    },
    quizEnabled && !quizUnavailable && quizQuestions !== null && quizQuestions.length > 0 && {
      unit: moduleUnit("quiz"),
      done: quizTotal?.answered ?? 0,
      total: Math.max(quizQuestions.length, quizTotal?.answered ?? 0),
    },
    classicEnabled && !classicUnavailable && classicChallenges !== null && classicChallenges.length > 0 && {
      unit: moduleUnit("classic"),
      done: classicTotal?.solved ?? 0,
      total: Math.max(classicReachableTotal, classicTotal?.solved ?? 0),
    },
  ].filter((t): t is StatTile => Boolean(t));
  const remainingModules = remainingFor(resolvedModules, moduleInput);

  return (
    <div className="flex flex-col gap-8">
      {/* "target" is secure-development's own noun (and trips the shared
          secure-dev vocabulary guard on a quiz-only event) — kept generic so
          this reads the same regardless of which modules are enabled. */}
      <PageHeader eyebrow="Agent dossier" title={player.name} description="Your personal progress this event." />

      {githubLink === undefined ? null : githubLink ? (
        <p className="text-sm text-zinc-300">
          GitHub: <bdi>@{githubLink.login}</bdi>
        </p>
      ) : (
        <div className="flex flex-col gap-3">
          {linkMessage && (
            <p role="alert" className="rounded-md border border-[#d4a017]/40 bg-[#d4a017]/10 px-4 py-2 text-sm text-white">
              {linkMessage}
            </p>
          )}
          <p role="status" className="rounded-md border border-[#d4a017]/40 bg-[#d4a017]/10 px-4 py-2 text-sm text-white">
            Secure Development is on. Your PRs won&apos;t score until you link your GitHub account.
          </p>
          {configuredProviders().includes("github") ? (
            <LinkGithubButton />
          ) : (
            <p className="text-sm text-zinc-400">GitHub linking is not set up on this box. Ask the organizer.</p>
          )}
        </div>
      )}

      {canAddPassword && (
        <section aria-labelledby="add-password" className="ds-card flex flex-col gap-3 rounded-lg border border-white/[0.06] bg-[#16162a] p-5">
          <h2 id="add-password" className="font-mono text-sm text-white">
            Add a password
          </h2>
          <p className="text-sm text-zinc-400">
            Sign in with your username and a password as well as GitHub. You can&apos;t change it here afterwards.
          </p>
          <AddPasswordForm />
        </section>
      )}

      <div className="ds-card flex flex-col gap-4 rounded-lg border border-white/[0.06] bg-[#16162a] p-5 sm:flex-row sm:items-center">
        {avatar && (
          <Image
            src={avatar}
            alt=""
            width={64}
            height={64}
            className="flex-none rounded-full border border-white/10"
            unoptimized
          />
        )}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-2">
            <p className="font-mono text-lg text-white">{player.name}</p>
            {effectiveTeam && (
              <span className="rounded border border-white/10 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-zinc-400">
                {effectiveTeam}
              </span>
            )}
          </div>
          {maxPointsAllModulesOrNull === null || netPoints === null ? (
            <p className="mt-3 text-xs text-muted">Event progress is unavailable right now.</p>
          ) : (
            <>
              <div className="mt-3 h-1.5 w-full max-w-md overflow-hidden rounded-full bg-white/[0.06]">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-[#2563eb] to-[#14b8a6]"
                  style={fillStyle(progressPct, progressValue)}
                />
              </div>
              {/* The bar says WHAT it measures — an unlabeled bar reads as
                  decoration, and its denominator (every enabled module's points)
                  is not guessable. Falls back to the same done/total pair the
                  percentage itself falls back to. */}
              <p className="mt-1.5 font-mono text-[11px] tabular-nums text-muted">
                {maxPointsAllModules > 0
                  ? `${(netPoints ?? 0).toLocaleString("en-US")} of ${maxPointsAllModules.toLocaleString("en-US")} pts available`
                  : challengeCount > 0
                    ? `${patchedCount} of ${challengeCount} done`
                    : null}
              </p>
            </>
          )}
        </div>
        {/* One done/available stat per enabled module, each in its own
            vocabulary — see profile-stat-tiles.tsx for what it replaced. */}
        <ProfileStatTiles netPoints={netPoints} hints={viewerHints} tiles={statTiles} />
      </div>

      {/* `#team` is the target `redirectIfTeamless` sends a teamless
          contestant to (lib/require-team.ts). Without it they land at the top
          of a page of stats with no indication of why they were moved.
          `scroll-mt-*` keeps the card clear of the sticky header. */}
      <div id="team" className="scroll-mt-24 flex flex-col gap-4">
        <TeamCard
          team={team}
          writesEnabled={TEAM_WRITES_ENABLED}
          maxMembers={maxMembers}
          isCaptain={isCaptain}
          captain={teamMeta.captain}
          memberNames={Object.fromEntries(teamMemberEntries.map((m) => [m.playerId, m.name]))}
          joinCode={teamMeta.joinCode}
          registrationOpen={adminSettings === null ? true : effectiveRegistrationOpen(adminSettings)}
          secureDevEnabled={secureDevEnabled}
        />
        {teamStanding && teamMemberEntries.length > 0 && (
          <TeamProgress
            standing={teamStanding}
            memberEntries={teamMemberEntries}
            viewerId={playerId}
          />
        )}
      </div>

      {/* Each enabled module's own contribution — driven off `moduleBlocks`
          (`resolvedModules` filtered to the ones with progress to show), NOT
          a per-module branch, so a third module needs no edit here. Reuses
          `ModuleDetail` (secure-development renders through `AppBreakdown`,
          same as an expanded leaderboard row) rather than a second
          breakdown renderer for this page. */}
      {moduleBlocks.length === 0 ? (
        <div className="ds-card rounded-lg border border-white/[0.06] bg-[#16162a] px-5 py-10 text-center">
          <p className="text-sm text-zinc-400">
            {secureDevEnabled
              ? "No scored PRs yet. Submit a patch to start earning points."
              : "No points yet — dive in below to get started."}
          </p>
          <Link href="/how-to-play" className="mt-3 inline-block text-sm ds-link">
            How to play →
          </Link>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {moduleBlocks.map((m) => {
            if (unavailableModule(m.id)) {
              return (
                <div key={m.id} data-testid="module-block" className="ds-card rounded-lg border border-white/[0.06] bg-[#16162a] p-4">
                  <p className="text-sm font-semibold text-white">{m.title}</p>
                  <p className="mt-1 text-sm text-muted">Progress is unavailable right now. Try again shortly.</p>
                </div>
              );
            }
            const summary = moduleRow(moduleProgress[m.id]!, moduleInput);
            const list = moduleItemsFor(m.id, moduleInput);
            const isSecureDev = moduleProgress[m.id]!.detail.kind === "secure-development";
            const isClassic = m.id === "classic";
            const lockedCount = isClassic ? (summary.locked ?? 0) : 0;
            // One row shape at every level: the module row opens into its
            // targets (secure-development) or straight into its own grouped
            // list. The title is redundant on a single-module event, but the
            // row still needs a label for its bar, so the module's own name
            // stands in rather than the row losing its accessible name.
            return (
              <div key={m.id} data-testid="module-block" className="ds-card rounded-lg border border-white/[0.06] bg-[#16162a] p-4">
                <ProgressRow label={m.title} level="module" {...summary}>
                  {isSecureDev ? (
                    <AppBreakdown entry={moduleEntry} showPoints enabledApps={enabledApps} catalog={profile?.catalog} />
                  ) : list ? (
                    <ChallengeList items={list.items} unit={summary.unit} doneWord={list.doneWord} />
                  ) : undefined}
                </ProgressRow>
                {isClassic && lockedCount > 0 && (
                  <p className="mt-2 text-xs text-muted">
                    Totals count unlocked challenges only — story steps add to the total as your team unlocks them.
                    <span className="ml-2">· {lockedCount} {lockedCount === 1 ? "step" : "steps"} locked</span>
                  </p>
                )}
                {isClassic && classicOffBoard > 0 && (
                  <p className="mt-2 text-xs text-muted">
                    +{classicOffBoard.toLocaleString("en-US")} pts from challenges no longer on the board
                  </p>
                )}
              </div>
            );
          })}
          {/* The one line here that is not a restatement: what is still
              winnable, and where most of it is. Everything above answers
              "how am I doing"; a contestant mid-event is asking "where do I
              go next". */}
          <RemainingLine modules={remainingModules} />
        </div>
      )}
    </div>
  );
}
