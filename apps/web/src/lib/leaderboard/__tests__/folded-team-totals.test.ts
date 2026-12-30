// Issue #520: every TEAM's total on a scorer-sourced board counted its quiz
// and Jeopardy (classic) points twice. Each stage's own suite passed —
// withModuleContributions attributed the app-side modules onto the source's
// teams, withTeamStandings attributed them again over the union of source and
// membership-only teams, and each was right in isolation. Only the COMPOSED
// fold was wrong, so this suite runs the production fold itself:
// `getFoldedLeaderboard()` with no `fold` override, i.e. the real
// source → contributions → standings → series → penalties chain, with only the
// stores beneath it stubbed.

import { GET } from "@/app/api/admin/metrics/route";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LeaderboardData } from "../types";
import type { QuizTotal } from "@/lib/quiz-store";
import type { ClassicTotal } from "@/lib/classic-store";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/admin-auth", () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock("@/lib/enabled-modules", async () =>
  (await import("@/test/enabled-modules-mock")).mockEnabledModules(["secure-development", "quiz", "classic"]),
);

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  board: null as unknown as (requireComplete?: boolean, allSeries?: boolean) => LeaderboardData,
  getQuizTotals: vi.fn(),
  getTeamQuizTotalsBatch: vi.fn(),
  listQuestions: vi.fn(),
  getClassicTotals: vi.fn(),
  getTeamClassicTotalsBatch: vi.fn(),
  listChallenges: vi.fn(),
  listStories: vi.fn(),
  listTeams: vi.fn(),
  getHintPenalties: vi.fn(),
  teamAdjustments: vi.fn(),
  penalties: new Map<string, number>(),
  adjustments: new Map<string, number>(),
  upstashPipeline: vi.fn(),
}));
// #591: the organizer's team adjustments, folded last.
vi.mock("@/lib/adjustments-store", () => ({ teamAdjustments: mocks.teamAdjustments }));

vi.mock("../source", () => ({
  getLeaderboardSource: async () => ({
    getLeaderboard: async (requireComplete?: boolean, allSeries?: boolean) => mocks.board(requireComplete, allSeries),
  }),
}));
vi.mock("@/lib/enabled-apps", () => ({ getEnabledTotals: async () => ({ challenges: 3 }) }));
vi.mock("@/lib/quiz-store", () => ({
  getQuizTotals: mocks.getQuizTotals,
  getTeamQuizTotalsBatch: mocks.getTeamQuizTotalsBatch,
  listQuestions: mocks.listQuestions,
}));
vi.mock("@/lib/classic-store", () => ({
  getClassicTotals: mocks.getClassicTotals,
  getTeamClassicTotalsBatch: mocks.getTeamClassicTotalsBatch,
  listChallenges: mocks.listChallenges,
  listStories: mocks.listStories,
}));
vi.mock("@/lib/team-store", () => ({ listTeams: mocks.listTeams }));
vi.mock("@/lib/hint-config", () => ({
  getHintPenalties: mocks.getHintPenalties,
  HINTS_AVAILABLE: true,
}));
// withModuleSeries reads each member's per-item hashes to chart them; an empty
// result per command is "nothing to chart" and leaves `points` untouched.
vi.mock("@/lib/upstash", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/upstash")>(),
  upstashPipeline: mocks.upstashPipeline,
}));

import { getFoldedLeaderboard, resetFoldedLeaderboardCache } from "../folded";

const dvwa = (points: number, patched: number) => ({
  dvwa: { app: "dvwa" as const, points, maxPoints: 3000, patched, total: 3 },
});

// Two scorer teams whose order the bug FLIPS: sd-heavy scores in secure
// development alone (2500), byte-me mostly app-side (58 SD + 2050 modules =
// 2108). Correct: sd-heavy first. Doubled: byte-me at 4158 overtakes it.
// app-only is a team contestants created that the scorer has never heard of.
const scorerBoard = (): LeaderboardData => ({
  entries: [
    { rank: 1, playerId: "carol", name: "carol", image: null, team: "sd-heavy", points: 2500, patched: 3, failed: 0, total: 3, apps: dvwa(2500, 3), updatedAt: null },
    { rank: 2, playerId: "alice", name: "alice", image: null, team: "byte-me", points: 58, patched: 1, failed: 0, total: 3, apps: dvwa(58, 1), updatedAt: null },
  ],
  teams: [
    { rank: 1, slug: "sd-heavy", name: "SD Heavy", captain: "carol", points: 2500, members: ["carol"], apps: dvwa(2500, 3) },
    { rank: 2, slug: "byte-me", name: "Byte Me", captain: "alice", points: 58, members: ["alice", "bob"], apps: dvwa(58, 1) },
  ],
  generatedAt: "2026-09-30T00:00:00.000Z",
  capabilities: { apps: true, teams: true, challenges: false },
});

// Per-team module totals, keyed by roster so the stub answers whichever
// stage asks, in whatever order it lists the teams.
const byRoster = <T>(table: Record<string, T>, empty: T) => async (rosters: string[][]) =>
  rosters.map((members) => table[[...members].map((m) => m.toLowerCase()).sort().join(",")] ?? empty);

beforeEach(() => {
  vi.clearAllMocks();
  resetFoldedLeaderboardCache();
  mocks.requireAdmin.mockResolvedValue({ ok: true });
  mocks.board = scorerBoard;
  mocks.penalties = new Map();
  mocks.adjustments = new Map();
  mocks.teamAdjustments.mockImplementation(async () => mocks.adjustments);
  mocks.getHintPenalties.mockImplementation(async () => mocks.penalties);
  mocks.upstashPipeline.mockImplementation(async (commands: unknown[]) =>
    commands.map(() => ({ result: [] })),
  );

  mocks.getQuizTotals.mockResolvedValue(
    new Map([
      ["alice", { points: 275, answered: 3, lastAt: null }],
      ["dave", { points: 100, answered: 1, lastAt: null }],
    ]),
  );
  mocks.getClassicTotals.mockResolvedValue(
    new Map([
      ["alice", { points: 1125, solved: 4, lastAt: null }],
      ["bob", { points: 650, solved: 2, lastAt: null }],
    ]),
  );

  const noQuiz: QuizTotal = { points: 0, answered: 0, lastAt: null };
  const noClassic: ClassicTotal = { points: 0, solved: 0, lastAt: null };
  mocks.getTeamQuizTotalsBatch.mockImplementation(
    byRoster(
      {
        "alice,bob": { points: 275, answered: 3, lastAt: null, itemIds: ["q1", "q2", "q-gone"] },
        dave: { points: 100, answered: 1, lastAt: null, itemIds: ["q1"] },
      },
      noQuiz,
    ),
  );
  mocks.getTeamClassicTotalsBatch.mockImplementation(
    byRoster(
      { "alice,bob": { points: 1775, solved: 6, lastAt: null, itemIds: ["c1", "c2", "c3", "c4", "c5", "c-gone"] } },
      noClassic,
    ),
  );
  mocks.listQuestions.mockResolvedValue(["q1", "q2", "q3", "q4", "q5"].map((id) => ({ id })));
  mocks.listChallenges.mockResolvedValue(["c1", "c2", "c3", "c4", "c5", "c6"].map((id) => ({ id })));
  mocks.listStories.mockResolvedValue([]);

  mocks.listTeams.mockResolvedValue([
    { slug: "sd-heavy", name: "SD Heavy", members: ["carol"] },
    { slug: "byte-me", name: "Byte Me", members: ["alice", "bob"] },
    { slug: "app-only", name: "App Only", members: ["dave"] },
  ]);
});

describe("team standings CSV", () => {
  const request = () => GET(new Request("http://localhost/api/admin/metrics?format=teams-csv"));

  it("exports the folded rank, shared team points, hint penalties and adjustments", async () => {
    // Both players answered q1, while the team union holds its points once.
    mocks.getQuizTotals.mockResolvedValue(new Map([
      ["alice", { points: 275, answered: 3, lastAt: null }],
      ["bob", { points: 100, answered: 1, lastAt: null }],
    ]));
    mocks.penalties = new Map([["alice", 100]]);
    mocks.adjustments = new Map([["byte-me", 500], ["sd-heavy", -10]]);
    const board = await getFoldedLeaderboard();
    const res = await request();
    expect(mocks.teamAdjustments).toHaveBeenLastCalledWith(true);
    expect(mocks.getTeamQuizTotalsBatch).toHaveBeenLastCalledWith(expect.any(Array), true);
    expect(mocks.getTeamClassicTotalsBatch).toHaveBeenLastCalledWith(expect.any(Array), true);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Disposition")).toMatch(/attachment; filename="team-standings-\d{4}-\d{2}-\d{2}\.csv"/);
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const rows = new TextDecoder().decode(bytes).trimEnd().split("\n");
    expect(rows.slice(1)).toEqual(board.teams.map((team) =>
      [team.rank, team.name, team.members.length, team.hintPenalty ?? 0, team.adjustment ?? 0, team.points].join(","),
    ));
    expect(rows).toEqual([
      "rank,team,members,hint_penalty,adjustment,net_points",
      "1,Byte Me,2,100,500,2508",
      "2,SD Heavy,1,0,-10,2490",
      "3,App Only,1,0,0,100",
    ]);
  });

  it("keeps the leaderboard's completion tie-break and escapes a Unicode team name", async () => {
    mocks.getTeamQuizTotalsBatch.mockResolvedValue([{ points: 0, answered: 0, lastAt: null }, { points: 2, answered: 2, lastAt: null }]);
    mocks.getTeamClassicTotalsBatch.mockResolvedValue([{ points: 0, solved: 0, lastAt: null }, { points: 0, solved: 0, lastAt: null }]);
    const source = scorerBoard();
    source.teams[0] = { ...source.teams[0], points: 60, patched: 1, apps: dvwa(60, 1) };
    source.teams[1] = { ...source.teams[1], name: '=Équipe, "bleue"', patched: 1, apps: dvwa(58, 1) };
    mocks.board = () => source;
    mocks.listTeams.mockResolvedValue([
      { slug: "sd-heavy", name: "SD Heavy", members: ["carol"] },
      { slug: "byte-me", name: '=Équipe, "bleue"', members: ["alice", "bob"] },
    ]);
    const res = await request();
    expect((await res.text()).trimEnd().split("\n").slice(1)).toEqual([
      `1,"'=Équipe, ""bleue""",2,0,0,60`,
      "2,SD Heavy,1,0,0,60",
    ]);
  });

  it("rejects non-admins before reading the board", async () => {
    mocks.requireAdmin.mockResolvedValueOnce({ ok: false, status: 403 });
    const board = vi.fn(scorerBoard);
    mocks.board = board;
    expect((await request()).status).toBe(403);
    expect(board).not.toHaveBeenCalled();
  });

  it("returns a retryable error when the team name read fails but its roster succeeds", async () => {
    vi.stubEnv("TEAM_WRITES_ENABLED", "true");
    try {
      const store = await vi.importActual<typeof import("@/lib/team-store")>("@/lib/team-store");
      mocks.listTeams.mockImplementationOnce(store.listTeams);
      mocks.upstashPipeline
        .mockResolvedValueOnce([{ result: ["0", ["ctf:team:byte-me:members"]] }])
        .mockResolvedValueOnce([{ error: "WRONGTYPE" }, { result: ["alice", "bob"] }]);
      const res = await request();
      expect(res.status).toBe(503);
      expect(res.headers.get("Content-Disposition")).toBeNull();
      expect((await request()).status).toBe(200);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("requires complete scorer standings even when the live board is cached", async () => {
    mocks.board = (requireComplete) => {
      if (requireComplete) throw new Error("Incomplete scorer team standings");
      return scorerBoard();
    };
    await getFoldedLeaderboard();
    expect((await request()).status).toBe(503);
  });

  it.each([
    ["team roster", mocks.listTeams],
    ["team quiz scores", mocks.getTeamQuizTotalsBatch],
    ["team Jeopardy scores", mocks.getTeamClassicTotalsBatch],
    ["hint penalties", mocks.getHintPenalties],
    ["score adjustments", mocks.teamAdjustments],
  ])("returns a retryable error when %s cannot be read", async (_name, read) => {
    await getFoldedLeaderboard();
    read.mockRejectedValueOnce(new Error("private Redis details"));
    const res = await request();
    expect(res.status).toBe(503);
    expect(res.headers.get("Content-Disposition")).toBeNull();
    expect(await res.json()).toEqual({ error: "unavailable" });
    expect((await request()).status).toBe(200);
  });

  it.each([
    ["quiz", mocks.getQuizTotals],
    ["Jeopardy", mocks.getClassicTotals],
  ])("exports the same standings when only the individual %s scores cannot be read", async (_name, read) => {
    const expected = await (await request()).text();
    read.mockRejectedValueOnce(new Error("private Redis details"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await request();
    spy.mockRestore();
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(expected);
  });
});

describe("the production fold's team totals (issue #520)", () => {
  it("adds each app-side module to a scorer team's total exactly once", async () => {
    const out = await getFoldedLeaderboard();
    const byteMe = out.teams.find((t) => t.slug === "byte-me")!;

    // 58 SD + 275 quiz + 1775 classic — once. The bug served 4158.
    expect(byteMe.points).toBe(58 + 275 + 1775);

    // The chips were always right; pin that the fix keeps them so, and that
    // they add up to the header.
    expect(byteMe.modules?.["secure-development"]?.points).toBe(58);
    expect(byteMe.modules?.quiz?.points).toBe(275);
    expect(byteMe.modules?.classic?.points).toBe(1775);
    const chipSum = Object.values(byteMe.modules ?? {}).reduce((n, m) => n + (m?.points ?? 0), 0);
    expect(chipSum).toBe(byteMe.points);
  });

  // #591: the production fold applies the team adjustment after hint
  // penalties: a hint spend and a penalty both come off the same total.
  it("applies a team adjustment after the hint fold, and ranks on it", async () => {
    mocks.penalties = new Map([["alice", 100]]);
    mocks.adjustments = new Map([["byte-me", 500]]);
    const out = await getFoldedLeaderboard();
    const byteMe = out.teams.find((t) => t.slug === "byte-me")!;
    expect(byteMe.points).toBe(58 + 275 + 1775 - 100 + 500);
    expect(byteMe.adjustment).toBe(500);
    expect(out.teams.map((t) => t.slug).slice(0, 2)).toEqual(["byte-me", "sd-heavy"]);
  });

  it("ranks the teams on the single-counted totals", async () => {
    const out = await getFoldedLeaderboard();
    expect(out.teams.map((t) => [t.slug, t.points, t.rank])).toEqual([
      ["sd-heavy", 2500, 1],
      ["byte-me", 2108, 2],
      ["app-only", 100, 3],
    ]);
  });

  it("gives a membership-only team its module points once", async () => {
    const out = await getFoldedLeaderboard();
    const appOnly = out.teams.find((t) => t.slug === "app-only")!;
    expect(appOnly.points).toBe(100);
    expect(appOnly.modules?.quiz?.points).toBe(100);
  });

  it("leaves contestant rows as they were", async () => {
    const out = await getFoldedLeaderboard();
    const points = Object.fromEntries(out.entries.map((e) => [e.playerId, e.points]));
    expect(points).toEqual({ carol: 2500, alice: 58 + 275 + 1125, bob: 650, dave: 100 });
  });

  // A solved item whose challenge was since deleted still counts in the
  // numerator, so the denominator is the live catalogue UNIONED with it (#350)
  // — 5+1 questions, 6+1 challenges — on every module.
  it("keeps each chip's denominator on the live-catalogue union", async () => {
    const out = await getFoldedLeaderboard();
    const byteMe = out.teams.find((t) => t.slug === "byte-me")!;
    expect(byteMe.modules?.quiz?.detail).toMatchObject({ total: 6 });
    expect(byteMe.modules?.classic?.detail).toMatchObject({ total: 7 });
  });

  it("nets the hint penalty once, after the single-counted total", async () => {
    mocks.penalties = new Map([["bob", 8]]);
    const out = await getFoldedLeaderboard();
    const byteMe = out.teams.find((t) => t.slug === "byte-me")!;
    expect(byteMe.points).toBe(2108 - 8);
    expect(byteMe.hintPenalty).toBe(8);
    // Blocks stay gross.
    expect(byteMe.modules?.classic?.points).toBe(1775);
  });

  // The team store is a second record, not a precondition: a scorer board
  // whose store read fails (or holds no teams yet) must still count every
  // module on the scorer's own teams — once.
  it.each([
    ["the team store is empty", () => mocks.listTeams.mockResolvedValue([])],
    ["the team store read fails", () => mocks.listTeams.mockRejectedValue(new Error("NOAUTH"))],
  ])("still counts a scorer team's modules once when %s", async (_label, arrange) => {
    arrange();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = await getFoldedLeaderboard();
    spy.mockRestore();
    expect(out.teams.map((t) => [t.slug, t.points, t.rank])).toEqual([
      ["sd-heavy", 2500, 1],
      ["byte-me", 2108, 2],
    ]);
  });

  // #446 review: the chart must select its top ten from the FINAL ranking. A
  // hint penalty drops player1 out of the players' ten, and an organizer
  // adjustment lifts team12 (whose player12 is outside the entries' ten) into
  // the teams' ten — so the read set and both emitted series follow the
  // adjusted order, not the source's.
  it("charts the final top ten after hint penalties and score adjustments", async () => {
    const points = (n: number) => 1010 - 10 * n;
    const ranked = Array.from({ length: 12 }, (_, i) => i + 1);
    mocks.board = () => ({
      entries: ranked.map((n) => ({
        rank: n,
        playerId: `player${n}`, name: `player${n}`, image: null,
        team: `team${n}`,
        points: points(n),
        patched: 0,
        failed: 0,
        total: 0,
        apps: {},
        updatedAt: null,
      })),
      teams: ranked.map((n) => ({
        rank: n,
        slug: `team${n}`,
        name: `Team ${n}`,
        captain: `player${n}`,
        members: [`player${n}`],
        points: points(n),
      })),
      generatedAt: "2026-10-09T00:00:00.000Z",
      capabilities: { apps: true, teams: true, challenges: false },
    });
    mocks.listTeams.mockResolvedValue(
      ranked.map((n) => ({ slug: `team${n}`, name: `Team ${n}`, members: [`player${n}`] })),
    );
    mocks.getQuizTotals.mockResolvedValue(new Map());
    mocks.getClassicTotals.mockResolvedValue(new Map());
    mocks.getTeamQuizTotalsBatch.mockResolvedValue(
      ranked.map(() => ({ points: 0, answered: 0, lastAt: null })),
    );
    mocks.getTeamClassicTotalsBatch.mockResolvedValue(
      ranked.map(() => ({ points: 0, solved: 0, lastAt: null })),
    );
    mocks.penalties = new Map([["player1", 200]]);
    mocks.adjustments = new Map([["team12", 500]]);
    mocks.upstashPipeline.mockImplementation(async (commands: unknown[][]) =>
      commands.map((_, i) =>
        i === 0
          ? { result: ["q1", JSON.stringify({ points: 5, at: "2026-10-09T01:00:00.000Z" })] }
          : { result: [] },
      ),
    );

    const out = await getFoldedLeaderboard();
    expect(out.series?.map((s) => s.playerId)).toEqual(ranked.slice(1, 11).map((n) => `player${n}`));
    expect(out.teamSeries?.map((t) => t.slug)).toEqual([
      "team12",
      ...ranked.slice(1, 10).map((n) => `team${n}`),
    ]);

    const keys = (mocks.upstashPipeline.mock.calls[0][0] as string[][]).map(([, key]) => key);
    const read = new Set(
      keys.map((key) => key.replace(/^ctf:(?:quiz:answers|classic:solves):/, "")),
    );
    expect([...read].sort()).toEqual(ranked.slice(1).map((n) => `player${n}`).sort());
  });
});

// The scorer ranks its own points alone, so its top ten is not the board's.
describe("the chart's ten lines are the board's top ten", () => {
  it("charts a team that an adjustment lifts into the top ten, with its history", async () => {
    const teams = Array.from({ length: 11 }, (_, i) => ({
      rank: i + 1, slug: `t${i + 1}`, name: `T${i + 1}`, captain: `p${i + 1}`, members: [`p${i + 1}`], points: 100 - i, apps: dvwa(100 - i, 1),
    }));
    const line = (t: (typeof teams)[number]) => ({ slug: t.slug, name: t.name, points: [{ t: "2026-09-30T10:00:00.000Z", score: t.points }] });
    mocks.board = (_requireComplete, allSeries) => ({
      ...scorerBoard(),
      entries: [],
      teams,
      teamSeries: (allSeries ? teams : teams.slice(0, 10)).map(line),
    });
    mocks.listTeams.mockResolvedValue(teams.map(({ slug, name, members }) => ({ slug, name, members })));
    mocks.adjustments = new Map([["t11", 50]]);
    const board = await getFoldedLeaderboard();
    expect(board.teams[0].slug).toBe("t11");
    expect(board.teamSeries?.map((t) => t.slug)).toEqual(["t11", "t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8", "t9"]);
    expect(board.teamSeries?.[0].points).toEqual([{ t: "2026-09-30T10:00:00.000Z", score: 90 }]);
  });
});
