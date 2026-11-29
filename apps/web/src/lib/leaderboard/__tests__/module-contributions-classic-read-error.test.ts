// withModuleContributions over the REAL `listChallenges`, with Redis answering
// a per-command error for the challenge list. The documented degrade for a
// failed catalogue read (points and ranking kept, the denominator clamped to
// each row's own count) has to be reached as a FAILURE: logged, and with no
// catalogue behind the count, rather than a failed read passing as an empty
// board. module-contributions.test.ts pins the degrade itself against a
// rejecting mock.
import { describe, expect, it, vi } from "vitest";
import type { LeaderboardData } from "../types";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/enabled-modules", () => ({
  getEnabledModuleIds: async () => new Set(["classic"]),
  isModuleLive: async (id: string) => id === "classic",
}));
vi.mock("@/lib/upstash", () => ({
  upstashPipeline: vi.fn(async (commands: unknown[][]) => commands.map(() => ({ error: "NOAUTH Authentication required" }))),
  upstashEval: vi.fn(),
}));
vi.mock("@/lib/admin-store", () => ({ getAdminSettings: vi.fn() }));
vi.mock("@/lib/attachments-store", () => ({}));
vi.mock("@/lib/team-store", () => ({ listTeams: async () => [] }));
vi.mock("@/lib/quiz-store", () => ({ getQuizTotals: vi.fn(), getTeamQuizTotalsBatch: vi.fn(), listQuestions: vi.fn() }));
// Only the catalogue read is real: the points counters and the story list
// answer, so the challenge list is the one failing read.
vi.mock("@/lib/classic-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/classic-store")>()),
  getClassicTotals: async () => new Map([["alice", { points: 50, solved: 2, lastAt: null }]]),
  listStories: async () => [],
}));

import { withModuleContributions } from "../module-contributions";

const data: LeaderboardData = {
  entries: [
    {
      rank: 1, playerId: "alice", name: "alice", image: null, team: null, points: 0, patched: 0, failed: 0, total: 0,
      apps: {}, updatedAt: null,
    },
  ],
  teams: [],
  generatedAt: "2026-08-01T00:00:00.000Z",
  capabilities: { apps: false, teams: false, challenges: false },
};

describe("withModuleContributions when the challenge list cannot be read", () => {
  it("logs the failure, keeps the points and clamps the denominator", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = await withModuleContributions(data);
    const logged = spy.mock.calls.map((args) => args.join(" "));
    spy.mockRestore();

    expect(logged.some((line) => line.includes("classic challenge list unavailable") && line.includes("NOAUTH"))).toBe(true);
    expect(out.entries[0].points).toBe(50);
    expect(out.entries[0].modules?.classic?.detail).toEqual({ kind: "classic", solved: 2, total: 2, points: 50, locked: 0 });
  });
});
