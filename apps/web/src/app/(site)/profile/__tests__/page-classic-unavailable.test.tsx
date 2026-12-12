// /profile when a Jeopardy read fails (the challenge list, the viewer's solve
// rows, the points counters or the story list): the page renders, the
// non-Jeopardy parts (identity, secure-development block) are intact, the
// Jeopardy block says "unavailable", and nothing divides by the unread
// catalogue: no Jeopardy bar or label, no "/ 0 solved", and no header ceiling
// built without the Jeopardy term. page-quiz-unavailable.test.tsx is the quiz
// half of the same rule.
//
// Own file because `vi.mock` hoists per file.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const { getSession, getUser, getViewerTeam, getViewerHints, getClassicTotals, listChallenges, getViewerClassic, listStories } =
  vi.hoisted(() => ({
    getSession: vi.fn(),
    getUser: vi.fn(),
    getViewerTeam: vi.fn(),
    getViewerHints: vi.fn(),
    getClassicTotals: vi.fn(),
    listChallenges: vi.fn(),
    getViewerClassic: vi.fn(),
    listStories: vi.fn(),
  }));

vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("next/headers", () => ({ headers: () => new Headers() }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("@/lib/enabled-modules", async () =>
  (await import("@/test/enabled-modules-mock")).mockEnabledModules(["secure-development", "classic"]),
);
// An organizer rename, so the block heading is demonstrably the resolved
// title.
vi.mock("@/lib/admin-store", () => ({
  getAdminSettings: async () => ({
    moduleOverrides: { classic: { title: "Round 2" } },
    enabledModuleIds: ["secure-development", "classic"],
  }),
  effectiveRegistrationOpen: () => true,
}));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession } } }));
vi.mock("@/lib/username-store", () => ({ hasPassword: async () => true }));
vi.mock("@/lib/leaderboard/source", () => ({ getLeaderboardSource: async () => ({ getUser }) }));
vi.mock("@/lib/team-store", () => ({
  getViewerTeam,
  resolveTeamMaxMembers: async () => 4,
  TEAM_MAX_MEMBERS: 4,
  TEAM_WRITES_ENABLED: false,
}));
vi.mock("@/lib/hint-store", () => ({
  getViewerHints,
  getHintPenalties: vi.fn(),
  HINTS_AVAILABLE: false,
}));
vi.mock("@/lib/classic-store", () => ({
  getClassicTotals,
  listChallenges,
  getViewerClassic,
  listStories,
  getTeamClassicTotalsBatch: vi.fn(),
}));
vi.mock("@/lib/upstash", () => ({ upstashPipeline: vi.fn() }));

import ProfilePage from "@/app/(site)/profile/page";

const ADA_ID = "2d1a6b5e-3f4c-4e7d-a081-9cadbe1f2041";
const CHALLENGES = [{ id: "c1", title: "Robots Only", category: "Web", description: "", points: 50, order: 0 }];

beforeEach(() => {
  vi.clearAllMocks();
  getSession.mockResolvedValue({ user: { id: ADA_ID, login: "ada", username: "ada", image: null } });
  getUser.mockResolvedValue({
    login: "ada",
    team: null,
    teamName: null,
    points: 40,
    maxPoints: 100,
    patched: 4,
    failed: 0,
    total: 6,
    apps: [{ app: "dvwa", points: 40, maxPoints: 100, patched: 4, total: 6 }],
    updatedAt: null,
  });
  getViewerTeam.mockResolvedValue(null);
  getViewerHints.mockResolvedValue({ purchased: {}, spent: 0, count: 0 });
  getClassicTotals.mockResolvedValue(new Map([[ADA_ID, { points: 50, solved: 1, lastAt: null }]]));
  listChallenges.mockRejectedValue(new Error("classic challenge read failed: NOAUTH"));
  getViewerClassic.mockResolvedValue({ solved: { c1: { points: 50, at: "2026-11-01T00:00:00.000Z" } }, attempts: {} });
  listStories.mockResolvedValue([]);
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

let errorSpy: ReturnType<typeof vi.spyOn>;
afterEach(() => errorSpy.mockRestore());

describe("/profile with Jeopardy unavailable", () => {
  // The control: with every read answering, the same fixture draws exactly
  // what the cases below must not, so their absence is not a fixture gap.
  it("draws the Jeopardy row, its list and the header ceiling when every read succeeds", async () => {
    listChallenges.mockResolvedValue(CHALLENGES);
    const html = renderToStaticMarkup(await ProfilePage());
    expect(html).toMatch(/aria-label="Round 2:/);
    expect(html).toContain("Robots Only");
    expect(html).toContain("pts available");
    expect(html).toContain(" solved");
    expect(html).not.toContain("Progress is unavailable right now.");
  });

  it("renders the secure-development block and the player's identity", async () => {
    const html = renderToStaticMarkup(await ProfilePage());
    expect(html).toContain(">ada<");
    expect(html).toContain("Secure Development");
    expect(html).toContain("/ 6 patched");
  });

  it("marks the Jeopardy block unavailable and keeps both blocks", async () => {
    const html = renderToStaticMarkup(await ProfilePage());
    expect(html.split('data-testid="module-block"').length - 1).toBe(2);
    expect(html).toContain("Round 2");
    expect(html).toContain("Progress is unavailable right now.");
  });

  it("draws no Jeopardy bar, no Jeopardy denominator and no header ceiling", async () => {
    const html = renderToStaticMarkup(await ProfilePage());
    expect(html).not.toMatch(/aria-label="Round 2:/);
    expect(html).not.toContain(" solved");
    expect(html).not.toContain("pts available");
    expect(html).toContain("Event progress is unavailable right now.");
  });

  it("contains a failed points counter read the same way", async () => {
    listChallenges.mockResolvedValue(CHALLENGES);
    getClassicTotals.mockRejectedValue(new Error("classic totals read failed: NOAUTH"));
    const html = renderToStaticMarkup(await ProfilePage());
    expect(html).toContain("/ 6 patched");
    expect(html).toContain("Progress is unavailable right now.");
    expect(html).not.toContain("pts available");
  });

  // The same outage usually fails the hint read too: the page must still
  // render identity and the contained Jeopardy block, and withhold the net
  // score rather than show it with no hint spend subtracted.
  it("still renders when the hint read fails alongside the Jeopardy read", async () => {
    getViewerHints.mockRejectedValue(new Error("viewer hint read failed: NOAUTH"));
    const html = renderToStaticMarkup(await ProfilePage());
    expect(html).toContain(">ada<");
    expect(html).toContain("/ 6 patched");
    expect(html).toContain("Progress is unavailable right now.");
    expect(html).toContain("points unavailable");
    expect(html).not.toContain("pts available");
  });

  it("withholds the net score when only the hint read fails", async () => {
    listChallenges.mockResolvedValue(CHALLENGES);
    getViewerHints.mockRejectedValue(new Error("viewer hint read failed: NOAUTH"));
    const html = renderToStaticMarkup(await ProfilePage());
    expect(html).toContain("Robots Only");
    expect(html).toContain("points unavailable");
    expect(html).toContain("Event progress is unavailable right now.");
    expect(html).not.toContain("pts available");
  });

  it("contains a failed viewer read the same way", async () => {
    listChallenges.mockResolvedValue(CHALLENGES);
    getViewerClassic.mockRejectedValue(new Error("classic viewer read failed: NOAUTH"));
    const html = renderToStaticMarkup(await ProfilePage());
    expect(html).toContain("/ 6 patched");
    expect(html).toContain("Progress is unavailable right now.");
    expect(html).not.toContain("Robots Only");
    expect(html).not.toContain("pts available");
  });

  it("contains a failed story read the same way, listing no challenge a story might lock", async () => {
    listChallenges.mockResolvedValue(CHALLENGES);
    listStories.mockRejectedValue(new Error("classic stories read failed: NOAUTH"));
    const html = renderToStaticMarkup(await ProfilePage());
    expect(html).toContain("/ 6 patched");
    expect(html).toContain("Progress is unavailable right now.");
    expect(html).not.toContain("Robots Only");
    expect(html).not.toContain("pts available");
  });
});
