// Issue #415. The chart plotted the SOURCE's history alone — secure-development
// scoring events — while the rows counted every module, so a contestant with
// 202 points had a line sitting at 2 and the board contradicted its own chart.
//
// These pin the merge itself: the app-side modules' per-item `{points, at}`
// become events, they join the source's cumulative series in time order, and a
// team's line is the union of its members' items rather than their sum.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LeaderboardData, LeaderboardEntry, TeamStanding } from "../types";
import { decoratedError, expectLabelOnly } from "@/lib/__tests__/log-redaction";

vi.mock("server-only", () => ({}));

const mocks = vi.hoisted(() => ({
  getEnabledModuleIds: vi.fn(),
  upstashPipeline: vi.fn(),
}));

vi.mock("@/lib/enabled-modules", () => ({ getEnabledModuleIds: mocks.getEnabledModuleIds }));
vi.mock("@/lib/upstash", () => ({ upstashPipeline: mocks.upstashPipeline }));

import { withModuleSeries } from "../module-series";

/** An HGETALL reply: flat [field, value, …], value being the stores' JSON. */
function hash(...items: [string, number, string][]) {
  return { result: items.flatMap(([id, points, at]) => [id, JSON.stringify({ points, at })]) };
}

function entry(playerId: string, points: number): LeaderboardEntry {
  return { rank: 0, playerId, name: playerId, image: null, team: null, points, patched: 0, failed: 0, total: 0, apps: {}, updatedAt: null };
}

function team(slug: string, members: string[]): TeamStanding {
  return { rank: 1, slug, name: slug, captain: members[0] ?? "", members, points: 0 };
}

function data(overrides: Partial<LeaderboardData> = {}): LeaderboardData {
  return {
    entries: [entry("ada", 10)],
    teams: [],
    series: [],
    teamSeries: [],
    generatedAt: "2026-07-07T00:00:00.000Z",
    capabilities: { apps: true, teams: false, challenges: false },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getEnabledModuleIds.mockResolvedValue(new Set(["secure-development", "quiz"]));
});

describe("withModuleSeries", () => {
  it("charts a contestant whose points are entirely app-side — the reported bug", async () => {
    // No scorer history at all: before this overlay they had no line, or a flat
    // one, while their row showed real points.
    mocks.upstashPipeline.mockResolvedValueOnce([hash(["q1", 40, "2026-01-01T10:00:00.000Z"])]);
    const result = await withModuleSeries(data());
    expect(result.series?.[0].points).toEqual([{ t: "2026-01-01T10:00:00.000Z", score: 40 }]);
  });

  it("merges module events into the source's history in time order, not onto the end", async () => {
    // The source's series is CUMULATIVE, so a module event landing between two
    // of its points has to lift everything after it — appending would draw a
    // line that disagrees with the tooltip riding its steps.
    const base = data({
      series: [
        {
          playerId: "ada", name: "ada", image: null,
          points: [
            { t: "2026-01-01T09:00:00.000Z", score: 5 },
            { t: "2026-01-01T11:00:00.000Z", score: 8 },
          ],
        },
      ],
    });
    mocks.upstashPipeline.mockResolvedValueOnce([hash(["q1", 40, "2026-01-01T10:00:00.000Z"])]);
    const result = await withModuleSeries(base);
    expect(result.series?.[0].points).toEqual([
      { t: "2026-01-01T09:00:00.000Z", score: 5 },
      { t: "2026-01-01T10:00:00.000Z", score: 45 },
      { t: "2026-01-01T11:00:00.000Z", score: 48 },
    ]);
  });

  it("unions a team's items rather than summing members, keeping the earliest", async () => {
    // Two teammates holding the same question is ONE event at the earlier time
    // — the rule the team TOTALS already use. Summing would end the line above
    // the number in the team's own row.
    const base = data({
      entries: [entry("ada", 10), entry("bob", 10)],
      teams: [team("red", ["ada", "bob"])],
      capabilities: { apps: true, teams: true, challenges: false },
    });
    mocks.upstashPipeline.mockResolvedValueOnce([
      hash(["shared", 40, "2026-01-01T12:00:00.000Z"]),
      hash(["shared", 40, "2026-01-01T10:00:00.000Z"], ["own", 5, "2026-01-01T13:00:00.000Z"]),
    ]);
    const result = await withModuleSeries(base);
    expect(result.teamSeries?.[0].points).toEqual([
      { t: "2026-01-01T10:00:00.000Z", score: 40 },
      { t: "2026-01-01T13:00:00.000Z", score: 45 },
    ]);
  });

  // A module's solves hash is keyed on the player id exactly as the session spelled
  // it (`ctf:classic:solves:ChrisZoc`); only the JOIN between player ids is
  // case-insensitive. Reading the hash under a lowercased player id finds nothing,
  // and a mixed-case contestant's line loses every app-side point. The mock
  // answers only the exact key the store writes, so a lowercased read is empty.
  it("reads a mixed-case player id's hashes under the spelling the store wrote", async () => {
    mocks.getEnabledModuleIds.mockResolvedValue(new Set(["secure-development", "classic"]));
    const stored = new Map([["ctf:classic:solves:ChrisZoc", hash(["flag-1", 50, "2026-10-07T12:20:00.000Z"])]]);
    mocks.upstashPipeline.mockImplementation(async (commands: string[][]) =>
      commands.map(([, key]) => stored.get(key) ?? { result: [] }),
    );
    const base = data({
      entries: [entry("ChrisZoc", 62)],
      teams: [team("oxguardians", ["ChrisZoc", "stsewd"])],
      series: [{ playerId: "ChrisZoc", name: "ChrisZoc", image: null, points: [{ t: "2026-10-07T12:30:00.000Z", score: 12 }] }],
      teamSeries: [{ slug: "oxguardians", name: "Oxguardians", points: [{ t: "2026-10-07T12:30:00.000Z", score: 12 }] }],
      capabilities: { apps: true, teams: true, challenges: false },
    });
    const result = await withModuleSeries(base);
    const expected = [
      { t: "2026-10-07T12:20:00.000Z", score: 50 },
      { t: "2026-10-07T12:30:00.000Z", score: 62 },
    ];
    expect(result.series?.find((s) => s.playerId === "ChrisZoc")?.points).toEqual(expected);
    expect(result.teamSeries?.[0].points).toEqual(expected);
  });

  // Review finding on #416. Ids are unique inside a module's namespace and
  // nowhere else, and the team TOTALS dedupe per module separately — so the
  // same id in two modules is two items, and folding on the id alone would
  // drop one and end the line below the team's own row.
  it("counts the same id in two modules as two items", async () => {
    mocks.getEnabledModuleIds.mockResolvedValue(new Set(["quiz", "classic"]));
    const base = data({
      teams: [team("red", ["ada"])],
      capabilities: { apps: true, teams: true, challenges: false },
    });
    mocks.upstashPipeline.mockResolvedValueOnce([
      hash(["sqli-1", 40, "2026-01-01T10:00:00.000Z"]), // quiz
      hash(["sqli-1", 25, "2026-01-01T11:00:00.000Z"]), // classic, same id
    ]);
    const result = await withModuleSeries(base);
    expect(result.teamSeries?.[0].points).toEqual([
      { t: "2026-01-01T10:00:00.000Z", score: 40 },
      { t: "2026-01-01T11:00:00.000Z", score: 65 },
    ]);
  });

  it("drops a malformed record instead of losing the whole line", async () => {
    mocks.upstashPipeline.mockResolvedValueOnce([
      {
        result: [
          "q1",
          "not json",
          "q2",
          JSON.stringify({ points: 7, at: "nonsense" }),
          "q3",
          JSON.stringify({ points: 3, at: "2026-01-01T10:00:00.000Z" }),
        ],
      },
    ]);
    const result = await withModuleSeries(data());
    expect(result.series?.[0].points).toEqual([{ t: "2026-01-01T10:00:00.000Z", score: 3 }]);
  });

  it("reads a per-command error as no events, never as a score", async () => {
    // upstashPipeline does not throw on a per-command failure — it returns the
    // error positionally, and reading `.result` past it would invent a zero.
    mocks.upstashPipeline.mockResolvedValueOnce([{ error: "NOAUTH" }]);
    const base = data({ series: [{ playerId: "ada", name: "ada", image: null, points: [{ t: "2026-01-01T09:00:00.000Z", score: 5 }] }] });
    const result = await withModuleSeries(base);
    expect(result.series?.[0].points).toEqual([{ t: "2026-01-01T09:00:00.000Z", score: 5 }]);
  });

  it("leaves the board alone when Upstash is unavailable", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // Decorated like a driver's error: the log gets the label, never the
      // caught value's `command`/`cause` (#500 follow-up).
      mocks.upstashPipeline.mockRejectedValueOnce(decoratedError());
      const base = data();
      expect(await withModuleSeries(base)).toEqual(base);
      expectLabelOnly(consoleError);
    } finally {
      consoleError.mockRestore();
    }
  });

  it("reads nothing when no app-side module is enabled", async () => {
    mocks.getEnabledModuleIds.mockResolvedValue(new Set(["secure-development"]));
    const base = data();
    expect(await withModuleSeries(base)).toEqual(base);
    expect(mocks.upstashPipeline).not.toHaveBeenCalled();
  });

  it("never touches points — the chart is gross, the row stays net", async () => {
    mocks.upstashPipeline.mockResolvedValueOnce([hash(["q1", 40, "2026-01-01T10:00:00.000Z"])]);
    const result = await withModuleSeries(data());
    expect(result.entries[0].points).toBe(10);
  });

  // Issue #446: the chart draws the series it is handed, and shipping every
  // player id's history put ~200 player series into each RSC payload while the
  // chart is written for the top ten. Only the top-ten rows per view are read
  // and emitted; ranks past the cap keep their row and get no line.
  it("emits series only for the top-ten entries and reads only their events", async () => {
    const entries = Array.from({ length: 12 }, (_, i) => {
      const e = entry(`player${i + 1}`, 100 - i);
      e.rank = i + 1;
      return e;
    });
    // One quiz reply per charted entry — a 12th reply would prove rank 11 was
    // read. Rank 11 and 12 hold no line.
    mocks.upstashPipeline.mockResolvedValueOnce(
      entries.slice(0, 10).map((e) => hash([`q-${e.playerId}`, 5, "2026-01-01T10:00:00.000Z"])),
    );
    const result = await withModuleSeries(data({ entries }));
    expect(result.series?.map((s) => s.playerId)).toEqual(entries.slice(0, 10).map((e) => e.playerId.toLowerCase()));
    const commands = mocks.upstashPipeline.mock.calls[0][0] as unknown[][];
    expect(commands).toHaveLength(10);
  });

  it("emits teamSeries only for the top-ten teams, reading their members' events", async () => {
    const teams = Array.from({ length: 12 }, (_, i) => {
      const t = team(`team-${i + 1}`, [`member${i + 1}`]);
      t.rank = i + 1;
      return t;
    });
    mocks.upstashPipeline.mockResolvedValueOnce(
      teams.slice(0, 10).map((t) => hash([`q-${t.slug}`, 5, "2026-01-01T10:00:00.000Z"])),
    );
    const result = await withModuleSeries(
      data({
        entries: [],
        teams,
        capabilities: { apps: true, teams: true, challenges: false },
      }),
    );
    expect(result.teamSeries?.map((t) => t.slug)).toEqual(teams.slice(0, 10).map((t) => t.slug));
    const commands = mocks.upstashPipeline.mock.calls[0][0] as unknown[][];
    expect(commands).toHaveLength(10);
  });

  // The fold asks the scorer for every history. With no app-side points to merge, the board
  // still charts its own top ten, in its own order.
  it("charts only the top-ten rows' own lines when there is nothing to merge", async () => {
    mocks.getEnabledModuleIds.mockResolvedValue(new Set(["secure-development"]));
    const points = [{ t: "2026-01-01T09:00:00.000Z", score: 5 }];
    const ids = Array.from({ length: 12 }, (_, i) => `p${i + 1}`);
    // p12 is last in the scorer's order and first on the board, as after a
    // hint penalty or a team adjustment.
    const ranked = ["p12", ...ids.slice(0, 11)];
    const result = await withModuleSeries(
      data({
        entries: ranked.map((id, i) => ({ ...entry(id, 100 - i), rank: i + 1 })),
        teams: ranked.map((id, i) => ({ ...team(`team-${id}`, [id]), rank: i + 1 })),
        series: ids.map((id) => ({ playerId: id, name: id, image: null, points })),
        teamSeries: ids.map((id) => ({ slug: `team-${id}`, name: id, points })),
      }),
    );
    expect(result.series?.map((s) => s.playerId)).toEqual(ranked.slice(0, 10));
    expect(result.teamSeries?.map((s) => s.slug)).toEqual(ranked.slice(0, 10).map((id) => `team-${id}`));
    expect(result.series?.[0].points).toEqual(points);
  });

  it("still reads a charted team's member who holds no entry of their own", async () => {
    // The member is not on the individual board, so they get no player line —
    // but their items belong on their team's line, so their hash is read.
    const base = data({
      entries: [entry("ada", 10)],
      teams: [team("red", ["ada", "ghost"])],
      capabilities: { apps: true, teams: true, challenges: false },
    });
    mocks.upstashPipeline.mockResolvedValueOnce([
      hash(["q-ada", 40, "2026-01-01T10:00:00.000Z"]),
      hash(["q-ghost", 7, "2026-01-01T11:00:00.000Z"]),
    ]);
    const result = await withModuleSeries(base);
    expect(result.series?.map((s) => s.playerId)).toEqual(["ada"]);
    expect(result.teamSeries?.[0].points).toEqual([
      { t: "2026-01-01T10:00:00.000Z", score: 40 },
      { t: "2026-01-01T11:00:00.000Z", score: 47 },
    ]);
  });
});
