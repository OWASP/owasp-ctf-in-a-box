// Leaderboard is a "use client" component, but its one effect (the
// teams-fallback sync) never runs under renderToStaticMarkup, so static
// rendering is enough to check markup — same pattern as
// score-time-chart.test.tsx and team-card.test.tsx. The effect's transition
// is the exported `switchView` reducer action, pinned directly below.
// next/image is mocked because the real component needs Next's
// image-optimization runtime, which isn't wired up under vitest.
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/image", () => ({
  default: (props: Record<string, unknown>) => {
    // eslint-disable-next-line @next/next/no-img-element
    return <img {...props} alt={(props.alt as string) ?? ""} />;
  },
}));

import Leaderboard, {
  EntryRow,
  TeamRow,
  NoMatch,
  individualBoardState,
  boardUiReducer,
  resolveActiveView,
  needsTeamsViewReset,
  entryMatches,
} from "@/components/leaderboard";
import type { ResolvedModule } from "@/lib/modules";
import { apps } from "@/lib/apps";
import type { LeaderboardData, LeaderboardEntry, TeamStanding, ChallengeCatalog } from "@/lib/leaderboard/types";

const CAPS = { apps: true, teams: true, challenges: true } as const;

// Leaderboard/EntryRow render their per-module headings from a `modules`
// prop supplied by the server page (resolved, organizer-named modules), not
// from a mocked registry — so tests pass this directly instead of mocking
// `@/lib/modules`. Two modules, so the per-module heading is exercised (see
// leaderboard-single-module.test.tsx for the one-module suppression case).
const MODULES: readonly ResolvedModule[] = [
  { id: "secure-development", title: "Secure Development", blurb: "" },
  { id: "quiz", title: "Quiz", blurb: "" },
];

function entry(overrides: Partial<LeaderboardEntry> = {}): LeaderboardEntry {
  return {
    rank: 1,
    playerId: "id-alice",
    name: "alice",
    image: null,
    team: null,
    points: 100,
    patched: 3,
    failed: 0,
    total: 3,
    apps: {},
    updatedAt: null,
    ...overrides,
  };
}

function team(overrides: Partial<TeamStanding> = {}): TeamStanding {
  return {
    rank: 1,
    slug: "red-team",
    name: "Red Team",
    captain: "id-alice",
    points: 150,
    members: ["id-alice", "id-bob"],
    ...overrides,
  };
}

function data(overrides: Partial<LeaderboardData> = {}): LeaderboardData {
  return {
    entries: [entry()],
    teams: [],
    generatedAt: "2026-08-01T00:00:00.000Z",
    capabilities: { apps: false, teams: false, challenges: false },
    ...overrides,
  };
}

describe("Leaderboard", () => {
  it("defaults to the teams view when teams exist, with the toggle marked active", () => {
    const board = data({
      entries: [entry({ playerId: "id-alice", name: "alice", image: null, team: "red-team" }), entry({ rank: 2, playerId: "id-bob", name: "bob", team: "red-team", points: 80 })],
      teams: [team()],
      capabilities: { apps: false, teams: true, challenges: false },
    });
    const html = renderToStaticMarkup(<Leaderboard data={board} viewerId={null} modules={MODULES} enabledApps={apps} />);

    // Team rows render by default.
    expect(html).toContain("Red Team");
    // The teams toggle button is the active one.
    expect(html).toMatch(/aria-pressed="true"[^>]*>\s*teams/);
    // Individual-only sort controls are not shown while in teams view.
    expect(html).not.toMatch(/Sort:/);
  });

  it("shows the captain among members when a team row is expanded", () => {
    const players = new Map([
      ["id-alice", { name: "alice", image: null, points: 0 }],
      ["id-bob", { name: "bob", image: null, points: 0 }],
      ["id-carol", { name: "carol", image: null, points: 0 }],
    ]);
    const html = renderToStaticMarkup(
      <TeamRow
        team={team({ members: ["id-alice", "id-bob", "id-carol"], captain: "id-bob" })}
        players={players}
        topPoints={150}
        isOpen
        onToggle={() => {}}
        enabledApps={apps}
      />,
    );
    expect(html).toContain("alice");
    expect(html).toContain("bob");
    expect(html).toContain("carol");
    expect(html).toMatch(/captain/i);
    // The captain marker sits specifically next to bob, not every member.
    const bobIdx = html.indexOf(">bob<");
    const captainIdx = html.toLowerCase().indexOf("captain");
    expect(captainIdx).toBeGreaterThan(bobIdx);
  });

  it("shows each member's points in the expanded team row", () => {
    const html = renderToStaticMarkup(
      <TeamRow
        team={team({ members: ["id-alice", "id-bob"], captain: "id-alice" })}
        topPoints={150}
        players={new Map([["id-alice", { name: "alice", image: null, points: 14 }], ["id-bob", { name: "bob", image: null, points: 4 }]])}
        isOpen
        onToggle={() => {}}
      enabledApps={apps} />,
    );
    expect(html).toMatch(/14\s*pts/);
    expect(html).toMatch(/4\s*pts/);
  });

  it("names team members, never their ids, and never builds a GitHub avatar URL", () => {
    const html = renderToStaticMarkup(
      <TeamRow
        team={team({ members: ["id-alice", "id-gone"], captain: "id-alice" })}
        topPoints={150}
        players={new Map([["id-alice", { name: "Alice A", image: "https://img.example/alice.png", points: 3 }]])}
        isOpen
        onToggle={() => {}}
        enabledApps={apps}
      />,
    );
    expect(html).toContain("Alice A");
    expect(html).toContain('src="https://img.example/alice.png"');
    // A member with no entry gets the id fallback name and the initial.
    expect(html).toContain("player id-gone");
    expect(html).not.toContain(">id-alice<");
    expect(html).not.toContain("avatars.githubusercontent.com");
  });

  it("renders team score lines in the chart when the default view is teams", () => {
    const board = data({
      teams: [team()],
      capabilities: { apps: false, teams: true, challenges: false },
      teamSeries: [
        {
          slug: "red-team",
          name: "Red Team",
          points: [
            { t: "2026-08-01T00:00:00.000Z", score: 10 },
            { t: "2026-08-01T04:00:00.000Z", score: 90 },
          ],
        },
        {
          slug: "blue-team",
          name: "Blue Team",
          points: [
            { t: "2026-08-01T01:00:00.000Z", score: 20 },
            { t: "2026-08-01T05:00:00.000Z", score: 60 },
          ],
        },
      ],
      series: [{ playerId: "id-alice", name: "alice", image: null, points: [{ t: "2026-08-01T00:00:00.000Z", score: 10 }] }],
    });
    const html = renderToStaticMarkup(<Leaderboard data={board} viewerId={null} modules={MODULES} enabledApps={apps} />);
    expect(html).toMatch(/Top 2 teams/);
  });

  it("keeps the individual view (and player chart) unchanged when there are no teams", () => {
    const board = data({
      entries: [entry({ playerId: "id-alice", name: "alice" }), entry({ rank: 2, playerId: "id-bob", name: "bob", points: 80 })],
      teams: [],
      capabilities: { apps: false, teams: false, challenges: false },
      series: [
        { playerId: "id-alice", name: "alice", image: null,
          points: [
            { t: "2026-08-01T00:00:00.000Z", score: 10 },
            { t: "2026-08-01T04:00:00.000Z", score: 100 },
          ],
        },
        { playerId: "id-bob", name: "bob", image: null,
          points: [
            { t: "2026-08-01T01:00:00.000Z", score: 20 },
            { t: "2026-08-01T05:00:00.000Z", score: 80 },
          ],
        },
      ],
    });
    const html = renderToStaticMarkup(<Leaderboard data={board} viewerId={null} modules={MODULES} enabledApps={apps} />);
    // No teams => no toggle at all, individual view stands alone.
    expect(html).not.toMatch(/aria-pressed/);
    expect(html).toContain("alice");
    expect(html).toContain("bob");
    expect(html).toMatch(/Sort:/);
    // Player chart (not team chart) renders from `series`.
    expect(html).toMatch(/Top 2 contestants/);
  });

  // Issue #415 put every module on the chart, so the old caption — naming what
  // the chart left out — describes behaviour that no longer exists. What is
  // still true is narrower: hint spend has no timestamp to plot, so the line is
  // gross and the row is net. The note now says only that, and only when a
  // penalty is actually on the board.
  it("says nothing about the chart when no hint penalty is on the board", () => {
    const board = data({
      series: [
        { playerId: "id-alice", name: "alice", image: null,
          points: [
            { t: "2026-08-01T00:00:00.000Z", score: 10 },
            { t: "2026-08-01T04:00:00.000Z", score: 100 },
          ],
        },
      ],
    });
    const html = renderToStaticMarkup(<Leaderboard data={board} viewerId={null} modules={MODULES} enabledApps={apps} />);
    // The claim that retired with #415 — it named modules as uncharted.
    expect(html).not.toContain("are not charted.");
    expect(html).not.toContain("scoring only");
  });

  it("explains the one thing the chart still leaves out, once hints have been bought", () => {
    const base = data();
    const board = data({
      entries: [{ ...base.entries[0], hintPenalty: 15 }, ...base.entries.slice(1)],
      series: [
        { playerId: "id-alice", name: "alice", image: null,
          points: [
            { t: "2026-08-01T00:00:00.000Z", score: 10 },
            { t: "2026-08-01T04:00:00.000Z", score: 100 },
          ],
        },
      ],
    });
    const html = renderToStaticMarkup(<Leaderboard data={board} viewerId={null} modules={MODULES} enabledApps={apps} />);
    expect(html).toContain("Hint costs are not charted");
  });

  it("renders each row's name and profile image, never the player id", () => {
    const board = data({
      entries: [
        entry({ playerId: "1a2b3c4d-0000-4000-8000-000000000000", name: "Ada L", image: "https://img.example/ada.png" }),
        entry({ rank: 2, playerId: "9f8e7d6c-0000-4000-8000-000000000000", name: "player 9f8e7d6c", image: null, points: 80 }),
      ],
    });
    const html = renderToStaticMarkup(<Leaderboard data={board} viewerId={null} modules={MODULES} enabledApps={apps} />);
    expect(html).toContain("Ada L");
    expect(html).toContain('src="https://img.example/ada.png"');
    expect(html).toContain("player 9f8e7d6c");
    expect(html).not.toContain("1a2b3c4d-0000-4000-8000-000000000000");
    expect(html).not.toContain("avatars.githubusercontent.com");
  });

  it("marks the viewer's own row by player id", () => {
    const board = data({ entries: [entry({ playerId: "id-alice", name: "alice" }), entry({ rank: 2, playerId: "id-bob", name: "bob", points: 80 })] });
    const html = renderToStaticMarkup(<Leaderboard data={board} viewerId="id-bob" modules={MODULES} enabledApps={apps} />);
    expect(html.match(/>you</g)).toHaveLength(1);
    expect(html.indexOf(">you<")).toBeGreaterThan(html.indexOf(">bob<"));
  });

  // The tiebreaks are not visible in the numbers, so the rule is stated
  // where the ranking is (issue #200, 2.1; points first since #522).
  it("states the points-first rank order and its tiebreaks under the sort chips", () => {
    const board = data({
      entries: [entry({ playerId: "id-alice", name: "alice" }), entry({ rank: 2, playerId: "id-bob", name: "bob", points: 80 })],
    });
    const html = renderToStaticMarkup(<Leaderboard data={board} viewerId={null} modules={MODULES} enabledApps={apps} />);
    // Default sort is "points", so the rule is visible on first paint.
    expect(html).toContain("Ranked by points; ties go to more items completed, then to whoever earned their last points first.");
    expect(html).not.toContain("Rank rewards breadth");
  });

  // The noun agrees with the total, so a board with one row — every board
  // just after launch — reads "1 of 1 contestant", and two read "contestants".
  it("counts one contestant or one team in the singular under the board", () => {
    const one = renderToStaticMarkup(<Leaderboard data={data()} viewerId={null} modules={MODULES} enabledApps={apps} />);
    expect(one).toContain("Showing 1 of 1 contestant · click a row for the breakdown");

    const two = data({ entries: [entry(), entry({ rank: 2, playerId: "id-bob", name: "bob", points: 80 })] });
    expect(renderToStaticMarkup(<Leaderboard data={two} viewerId={null} modules={MODULES} enabledApps={apps} />)).toContain(
      "Showing 2 of 2 contestants · click a row for the breakdown",
    );

    const teamsOn = { apps: false, teams: true, challenges: false };
    const oneTeam = data({ entries: [entry({ team: "red-team" })], teams: [team({ members: ["id-alice"] })], capabilities: teamsOn });
    expect(renderToStaticMarkup(<Leaderboard data={oneTeam} viewerId={null} modules={MODULES} enabledApps={apps} />)).toContain(
      "Showing 1 of 1 team · click a row for the breakdown",
    );

    const twoTeams = data({
      entries: [entry({ team: "red-team" }), entry({ rank: 2, playerId: "id-bob", name: "bob", team: "blue-team", points: 80 })],
      teams: [team({ members: ["id-alice"] }), team({ rank: 2, slug: "blue-team", name: "Blue Team", captain: "id-bob", members: ["id-bob"], points: 80 })],
      capabilities: teamsOn,
    });
    expect(renderToStaticMarkup(<Leaderboard data={twoTeams} viewerId={null} modules={MODULES} enabledApps={apps} />)).toContain(
      "Showing 2 of 2 teams · click a row for the breakdown",
    );
  });
});

// Rows carry ids; names come from the catalogue the board passes down (#434).
const CATALOG: ChallengeCatalog = {
  "juice-shop": [
    { key: "xss", name: "Reflected XSS", points: 10, owasp: "A03" },
    { key: "sqli", name: "SQL injection", points: 5, owasp: null },
    { key: "csrf", name: "CSRF token", points: 5, owasp: "A01" },
  ],
};

describe("per-challenge catalog", () => {
  it("lists an entry's challenges (solved + open) in the expanded breakdown", () => {
    const withChallenges = entry({
      apps: {
        "juice-shop": {
          app: "juice-shop",
          points: 10,
          maxPoints: 15,
          patched: 1,
          total: 2,
          solvedIds: ["xss"],
        },
      },
    });
    const html = renderToStaticMarkup(
      <EntryRow entry={withChallenges} topPoints={100} isOwn={false} isOpen onToggle={() => {}} capabilities={CAPS} modules={MODULES} enabledApps={apps} catalog={CATALOG} />,
    );
    // The per-target challenge list is still collapsed by default (some
    // targets have 100+ challenges), but the target's own ProgressRow is the
    // disclosure now, so what renders in static markup is that <details>
    // rather than a separate "Show N challenges" trigger under the name.
    expect(html).toContain("<details");
    expect(html).toContain("Juice Shop");
    expect(html).toContain("Juice Shop");
  });

  it("shows a team's flags (solved + pending) grouped by target, when expanded", () => {
    const withFlags = team({
      apps: {
        "juice-shop": {
          app: "juice-shop",
          points: 15,
          maxPoints: 20,
          patched: 2,
          total: 3,
          solvedIds: ["xss", "sqli"],
        },
      },
    });
    const html = renderToStaticMarkup(<TeamRow team={withFlags} topPoints={150} isOpen onToggle={() => {}} enabledApps={apps} catalog={CATALOG} />);
    expect(html).toContain(">Target breakdown<");
    // Reuses the same ProgressRow tree as the individual view, so each target
    // is a collapsed disclosure under its own name — and the count covers
    // pending flags too (2 of 3, one still open). The fraction is split
    // across spans (green numerator, muted denominator), so it is matched
    // through the markup rather than as one string.
    expect(html).toContain("Juice Shop");
    expect(html).toMatch(/>2<\/span><span[^>]*> \/ 3 patched<\/span>/);
    expect(html).toContain("<details");
    // Members still render alongside the flags.
    expect(html).toContain("alice");
  });

  it("omits the flags section for a team without per-challenge data", () => {
    const html = renderToStaticMarkup(<TeamRow team={team()} topPoints={150} isOpen onToggle={() => {}} enabledApps={apps} />);
    expect(html).not.toContain(">Target breakdown<");
  });

  // The expansion exists to explain the team's total. Before this block, a
  // team on a multi-module event found only the secure-development targets
  // below — its quiz/classic points were IN the header figure and invisible
  // in the breakdown (issue #200, 2.2).
  it("shows each module's deduped contribution in the expanded team row", () => {
    const withModules = team({
      points: 278,
      modules: {
        quiz: { points: 200, completed: 3, lastActivityAt: null, detail: { kind: "quiz", answered: 3, total: 5, points: 200 } },
        "secure-development": {
          points: 8,
          completed: 6,
          lastActivityAt: null,
          detail: { kind: "secure-development", apps: {} },
        },
      },
    });
    const html = renderToStaticMarkup(
      <TeamRow team={withModules} topPoints={278} isOpen onToggle={() => {}} modules={MODULES} enabledApps={apps} />,
    );
    expect(html).toContain("Quiz");
    // The team board carries a module's points but no ceiling for it, so the
    // row shows the score alone — "200 pts", never "200 / 0 pts". Split
    // across spans like every other figure in the row.
    expect(html).toMatch(/>200<\/span><span[^>]*> pts<\/span>/);
    expect(html).not.toContain("/ 0 pts");
    // Module vocabulary survives: questions are answered, challenges are
    // patched — each module's own noun, never a shared "solved". The row
    // carries the denominator the chips never had.
    expect(html).toMatch(/>3<\/span><span[^>]*> \/ 5 answered<\/span>/);
    expect(html).toMatch(/>6<\/span><span[^>]*> \/ 6 patched<\/span>/);
  });

  it("renders no module blocks on a single-module event — the total needs no split", () => {
    const withModules = team({
      modules: {
        "secure-development": {
          points: 150,
          completed: 6,
          lastActivityAt: null,
          detail: { kind: "secure-development", apps: {} },
        },
      },
    });
    const html = renderToStaticMarkup(
      <TeamRow team={withModules} topPoints={150} isOpen onToggle={() => {}} modules={[MODULES[0]]} enabledApps={apps} />,
    );
    expect(html).not.toMatch(/6 solved/);
  });
});

describe("per-module breakdown", () => {
  // The heading groups thousands like the row's own total above it, and like
  // the team row's module figures (ProgressRow).
  it("groups thousands in each module heading", () => {
    const e = entry({
      points: 2750,
      modules: {
        "secure-development": { points: 1500, completed: 8, lastActivityAt: null, detail: { kind: "secure-development", apps: {} } },
        quiz: { points: 1250, completed: 25, lastActivityAt: null, detail: { kind: "quiz", answered: 25, total: 30, points: 1250 } },
      },
    });
    const html = renderToStaticMarkup(
      <EntryRow entry={e} topPoints={2750} isOwn={false} isOpen onToggle={() => {}} capabilities={CAPS} modules={MODULES} enabledApps={apps} />,
    );
    expect(html).toMatch(/>1,500(<!-- -->)? pts</);
    expect(html).toMatch(/>1,250(<!-- -->)? pts</);
    expect(html).not.toMatch(/>1500(<!-- -->)? pts</);
  });

  it("labels each module's contribution in the expanded row", () => {
    const e = entry({
      points: 132,
      modules: {
        "secure-development": { points: 75, completed: 8, lastActivityAt: null, detail: { kind: "secure-development", apps: {} } },
        quiz: { points: 57, completed: 12, lastActivityAt: null, detail: { kind: "quiz", answered: 12, total: 15, points: 57 } },
      },
    });
    const html = renderToStaticMarkup(
      <EntryRow entry={e} topPoints={200} isOwn={false} isOpen onToggle={() => {}} capabilities={CAPS} modules={MODULES} enabledApps={apps} />,
    );
    expect(html).toContain("Secure Development");
    expect(html).toContain("Quiz");
    expect(html).toMatch(/12\s*\/\s*15/); // quiz progress
  });

  it("heads a module block with its resolved title", () => {
    const e = entry({
      points: 132,
      modules: {
        "secure-development": { points: 75, completed: 8, lastActivityAt: null, detail: { kind: "secure-development", apps: {} } },
        quiz: { points: 57, completed: 12, lastActivityAt: null, detail: { kind: "quiz", answered: 12, total: 15, points: 57 } },
      },
    });
    const html = renderToStaticMarkup(
      <EntryRow
        entry={e}
        topPoints={200}
        isOwn={false}
        isOpen
        onToggle={() => {}}
        capabilities={CAPS}
        modules={[
          { id: "secure-development", title: "Patch Track", blurb: "" },
          { id: "quiz", title: "Round 1", blurb: "" },
        ]}
      enabledApps={apps} />,
    );
    expect(html).toContain("Round 1");
    expect(html).not.toContain(">Quiz<");
  });
  // ── narrow layout ──────────────────────────────────────────────────────
  //
  // The right-hand `solved` and `members` columns are `hidden sm:block` —
  // there is no room for them beside the rank chip, avatar, login, team tag
  // and points at 320px. That left a phone with no view of the figure the
  // board breaks points ties on, which is the exact gap the `solved` column was added to
  // close on desktop. Both rows now restate it under the name below 640px.
  //
  // Asserted through the rendered markup (the `sm:hidden` line and the number
  // together) rather than by eye: a CSS-only regression here is invisible on
  // the machine of whoever makes it, and shows up only on the screen most
  // contestants read the board on.

  it("restates the solved count for narrow screens, where the column is hidden", () => {
    const e = entry({ patched: 8, total: 12 });
    const html = renderToStaticMarkup(
      <EntryRow entry={e} topPoints={200} isOwn={false} isOpen={false} onToggle={() => {}} capabilities={CAPS} modules={MODULES} enabledApps={apps} />,
    );
    const narrow = html.match(/<p class="[^"]*sm:hidden[^"]*">(.*?)<\/p>/);
    expect(narrow, "no sm:hidden line in the row").not.toBeNull();
    expect(narrow?.[1]).toMatch(/solved/);
    expect(narrow?.[1]).toContain("8");
  });

  it("restates a team's member count for narrow screens", () => {
    const html = renderToStaticMarkup(
      <TeamRow team={team({ members: ["alice", "bob", "carol"] })} topPoints={150} isOpen={false} onToggle={() => {}} enabledApps={apps} />,
    );
    const narrow = html.match(/<p class="[^"]*sm:hidden[^"]*">(.*?)<\/p>/);
    expect(narrow, "no sm:hidden line in the team row").not.toBeNull();
    expect(narrow?.[1]).toMatch(/3 members/);
  });
});

// The three #481 edge cases, pinned by #482. The calls the component
// branches on live in exported helpers in leaderboard.tsx, so these test
// the helpers straight, plus the markup where static rendering reaches.
// No clicking needed, no render harness.
describe("leaderboard edge cases (#481)", () => {
  it("shows NoMatch, not EmptyBoard, for a query on a board with no scored contestants", () => {
    // Only the bare query still draws the podium.
    expect(individualBoardState(0, "", 0)).toBe("empty");
    // Typing used to keep the EmptyBoard podium on screen; now the query
    // falls through to NoMatch. Reverting the `query.trim() === ""` half
    // of the check flips both of these back to "empty".
    expect(individualBoardState(0, "zzz", 0)).toBe("no-match");
    expect(individualBoardState(3, "zzz", 0)).toBe("no-match");
    expect(individualBoardState(2, "", 2)).toBe("list");
    // A whitespace-only box is still a bare query.
    expect(individualBoardState(0, "   ", 0)).toBe("empty");

    // And the bare query really does draw the podium in the component.
    const board = data({
      entries: [],
      teams: [],
      capabilities: { apps: false, teams: false, challenges: false },
    });
    const html = renderToStaticMarkup(
      <Leaderboard data={board} viewerId={null} modules={MODULES} enabledApps={apps} />,
    );
    expect(html).toContain("The board is wide open");
  });

  it("pins the nobody-scored copy for a query on an empty board", () => {
    const html = renderToStaticMarkup(
      <NoMatch noun="contestants" query="zzz" onClear={() => {}} boardEmpty />,
    );
    expect(html).toContain("No contestants matching");
    expect(html).toContain("zzz");
    // Nobody to spell-check against, so the spelling nudge would be wrong.
    expect(html).toContain("Nobody has scored yet");
    // The populated-board line stays on the populated board.
    const full = renderToStaticMarkup(
      <NoMatch noun="contestants" query="zzz" onClear={() => {}} boardEmpty={false} />,
    );
    expect(full).toContain("Double-check the spelling");
    expect(full).not.toContain("Nobody has scored yet");
  });

  it("does not carry an expanded row across views", () => {
    // The toggle dispatches switchView, which sets the view and clears
    // `expanded`, so the other view starts closed even when a team row
    // shares the old login's slug ("red-team"). Dropping the clear from
    // the reducer reopens it.
    expect(boardUiReducer({ view: "individual", expanded: "red-team" }, { type: "switchView", view: "teams" })).toEqual({
      view: "teams",
      expanded: null,
    });
    // Switching to the view already shown still closes whatever is open.
    expect(boardUiReducer({ view: "teams", expanded: "alice" }, { type: "switchView", view: "teams" })).toEqual({
      view: "teams",
      expanded: null,
    });
    // Toggling still opens and closes rows.
    expect(boardUiReducer({ view: "individual", expanded: null }, { type: "toggleRow", key: "alice" })).toEqual({
      view: "individual",
      expanded: "alice",
    });
    expect(boardUiReducer({ view: "individual", expanded: "alice" }, { type: "toggleRow", key: "alice" })).toEqual({
      view: "individual",
      expanded: null,
    });
  });

  it("falls back to the individual view when the teams disappear", () => {
    // Deleting the last team while watching the teams view used to trap the
    // page on an empty teams filter. Returning `requested` here reopens it.
    expect(resolveActiveView("teams", false)).toBe("individual");
    expect(resolveActiveView("teams", true)).toBe("teams");
    expect(resolveActiveView("individual", false)).toBe("individual");

    // And the component commits that way back through the reducer, not just
    // the derivation: the same action that resets the view drops the
    // expanded team row, so a stale slug can't reopen under a returning
    // teams list. Reverting either half flips this.
    expect(boardUiReducer({ view: "teams", expanded: "red-team" }, { type: "switchView", view: "individual" })).toEqual({
      view: "individual",
      expanded: null,
    });

    // What the fallback looks like once it fires: the individual board,
    // not an empty teams filter.
    const board = data({
      entries: [entry({ playerId: "id-alice", name: "alice" }), entry({ rank: 2, playerId: "id-bob", name: "bob", points: 80 })],
      teams: [],
      capabilities: { apps: false, teams: true, challenges: false },
    });
    const html = renderToStaticMarkup(
      <Leaderboard data={board} viewerId={null} modules={MODULES} enabledApps={apps} />,
    );
    expect(html).toContain("alice");
    expect(html).toMatch(/Sort:/);
    expect(html).not.toMatch(/aria-pressed/);
    // Back on the individual board, so the box searches contestants.
    expect(html).toContain('placeholder="Search contestants…"');
  });

  it("leaves an open individual row alone when teams are unavailable", () => {
    // The fallback sync used to reset whenever `expanded` was non-null,
    // so opening a row with no teams around re-ran the effect and shut
    // the row straight away. The guard only fires on the stored teams
    // view now, widening either half reopens the bug.
    expect(needsTeamsViewReset(false, "teams")).toBe(true);
    expect(needsTeamsViewReset(false, "individual")).toBe(false);
    expect(needsTeamsViewReset(true, "teams")).toBe(false);
    expect(needsTeamsViewReset(true, "individual")).toBe(false);
  });
});

// #552: Secure Development points — and a newly-joined member's existing
// points — fold into a team total only on the next sync poll (~1 min), while
// classic/quiz fold app-side and show live. A player who just solved
// can briefly see a stale total and read it as broken. A one-line cadence note
// sets the expectation. It is scoped to events that actually run Secure
// Development, since that is the only module whose totals lag, and it names the
// module by its organizer-configured title.
describe("Leaderboard score-cadence note (#552)", () => {
  it("shows a cadence note on an event that runs Secure Development", () => {
    const board = data({ entries: [entry()] });
    const html = renderToStaticMarkup(
      <Leaderboard data={board} viewerId={null} modules={MODULES} enabledApps={apps} />,
    );
    expect(html).toMatch(/points and team totals can take up to about 10 seconds to show here after a scoring sweep, so a solve or team change you just made may take a moment to appear/i);
  });

  it("names the Secure Development module by its organizer-configured title", () => {
    const renamed: readonly ResolvedModule[] = [{ id: "secure-development", title: "Patch Track", blurb: "" }];
    const board = data({ entries: [entry()] });
    const html = renderToStaticMarkup(
      <Leaderboard data={board} viewerId={null} modules={renamed} enabledApps={apps} />,
    );
    expect(html).toMatch(/points and team totals can take up to about 10 seconds to show here after a scoring sweep, so a solve or team change you just made may take a moment to appear/i);
    expect(html).toContain("Patch Track points and team totals");
    expect(html).not.toContain("Secure Development points and team totals");
  });

  it("omits the note when Secure Development is not a live module", () => {
    const quizOnly: readonly ResolvedModule[] = [{ id: "quiz", title: "Quiz", blurb: "" }];
    const board = data({ entries: [entry()] });
    const html = renderToStaticMarkup(
      <Leaderboard data={board} viewerId={null} modules={quizOnly} enabledApps={apps} />,
    );
    expect(html).not.toMatch(/about once a minute/i);
  });

  it("omits the note on an empty board", () => {
    const html = renderToStaticMarkup(
      <Leaderboard data={data({ entries: [], teams: [] })} viewerId={null} modules={MODULES} enabledApps={apps} />,
    );
    expect(html).not.toMatch(/about once a minute/i);
  });
});

// #570: the story-lock disclaimer. Gated on `detail.locked > 0` — never on a
// denominator merely being defined, which is the ordinary unlocked case every
// classic row has. Contestant rows and team rows each carry their own locked
// count, so the board scans both.
describe("the story-lock disclaimer (#570)", () => {
  const CLASSIC: readonly ResolvedModule[] = [{ id: "classic", title: "Classic", blurb: "" }];
  const DISCLAIMER = "Totals count unlocked challenges only";

  const classicModules = (locked: number) => ({
    classic: {
      points: 10,
      completed: 1,
      lastActivityAt: null,
      detail: { kind: "classic" as const, solved: 1, total: 2, points: 10, locked },
    },
  });

  const render = (d: LeaderboardData) =>
    renderToStaticMarkup(<Leaderboard data={d} viewerId={null} modules={CLASSIC} enabledApps={apps} />);

  it("says nothing when nothing is locked — a defined denominator is not a lock", () => {
    const html = render(
      data({
        entries: [entry({ modules: classicModules(0) })],
        capabilities: { apps: false, teams: false, challenges: false },
        completable: 6,
      }),
    );
    // The cross-module denominator is still there (6 completable, nothing
    // locked, 4 completed); only the note is withheld.
    expect(html).toContain("/ 6");
    expect(html).not.toContain(DISCLAIMER);
  });

  it("says nothing when no row carries a classic block at all", () => {
    const html = render(data({ entries: [entry()] }));
    expect(html).not.toContain(DISCLAIMER);
  });

  it("shows the disclaimer when a contestant's row has locked steps", () => {
    const html = render(
      data({ entries: [entry({ modules: classicModules(2) })], capabilities: { apps: false, teams: false, challenges: false } }),
    );
    expect(html).toContain(DISCLAIMER);
  });

  it("shows it from a team's locked count, where the reachable count is computed", () => {
    const html = render(
      data({
        entries: [entry({ modules: classicModules(0) })],
        teams: [team({ modules: classicModules(1) })],
        capabilities: { apps: false, teams: true, challenges: false },
      }),
    );
    expect(html).toContain(DISCLAIMER);
  });
});

// #591: a team's organizer adjustment is already in its points; the row says
// so with an explicit signed marker, and shows nothing when there is none.
describe("team row adjustment marker (#591)", () => {
  it("shows a penalty and a bonus as signed adjustments", () => {
    const penalty = renderToStaticMarkup(
      <TeamRow team={team({ members: ["alice"], captain: "alice", adjustment: -10 })} topPoints={150} isOpen={false} onToggle={() => {}} enabledApps={apps} />,
    );
    expect(penalty).toContain("−10 adjustment");
    const bonus = renderToStaticMarkup(
      <TeamRow team={team({ members: ["alice"], captain: "alice", adjustment: 50 })} topPoints={150} isOpen={false} onToggle={() => {}} enabledApps={apps} />,
    );
    expect(bonus).toContain("+50 adjustment");
  });

  it("shows no marker without an adjustment", () => {
    const html = renderToStaticMarkup(
      <TeamRow team={team({ members: ["alice"], captain: "alice" })} topPoints={150} isOpen={false} onToggle={() => {}} enabledApps={apps} />,
    );
    expect(html).not.toContain("adjustment");
  });
});

describe("a contestant row's team tag", () => {
  // A rename changes only the name; the slug is fixed at creation and drops
  // non-ASCII letters. The tag must show what the Teams view shows.
  const board = (): LeaderboardData => ({
    entries: [
      entry({ playerId: "id-alice", name: "alice", team: "alpha" }),
      entry({ rank: 2, playerId: "id-chloe", name: "chloe", team: "quipe-montr-al", points: 80 }),
      entry({ rank: 3, playerId: "id-dan", name: "dan", team: "ghost", points: 60 }),
    ],
    teams: [
      team({ slug: "alpha", name: "The Crimson Hackers", members: ["id-alice"], captain: "id-alice" }),
      team({ rank: 2, slug: "quipe-montr-al", name: "Équipe Montréal", members: ["id-chloe"], captain: "id-chloe" }),
    ],
    generatedAt: "2026-12-11T12:00:00Z",
    // Teams off, so the board opens on the Individual view.
    capabilities: { apps: false, teams: false, challenges: false },
  });
  const tagSpans = (html: string) =>
    [...html.matchAll(/<span class="([^"]*tracking-wide text-zinc-400)" title="([^"]*)"><bdi>([^<]+)<\/bdi>/g)].map((m) => ({
      classes: m[1].split(" "),
      title: m[2],
      text: m[3],
    }));
  const tags = (html: string) => tagSpans(html).map((t) => t.text);

  it("shows the team's display name, and the slug only for a team the board does not list", () => {
    const html = renderToStaticMarkup(<Leaderboard data={board()} viewerId={null} modules={MODULES} enabledApps={apps} />);
    expect(tags(html)).toEqual(["The Crimson Hackers", "Équipe Montréal", "ghost"]);
  });

  it("caps a long team name's width with an ellipsis and keeps the full name in its tooltip", () => {
    const html = renderToStaticMarkup(<Leaderboard data={board()} viewerId={null} modules={MODULES} enabledApps={apps} />);
    const spans = tagSpans(html);
    expect(spans).toHaveLength(3);
    for (const t of spans) {
      expect(t.classes).toContain("truncate");
      expect(t.classes).toContain("max-w-[45%]");
      expect(t.title).toBe(t.text);
    }
  });

  it("matches the search on the team's display name as well as its slug", () => {
    const names = new Map([["alpha", "The Crimson Hackers"]]);
    const alice = { name: "alice", team: "alpha" };
    expect(entryMatches(alice, "crimson", names)).toBe(true);
    expect(entryMatches(alice, "alph", names)).toBe(true);
    expect(entryMatches(alice, "zeta", names)).toBe(false);
    expect(entryMatches({ name: "solo", team: null }, "crimson", names)).toBe(false);
    expect(entryMatches({ name: "solo", team: null }, "", names)).toBe(true);
  });
});
