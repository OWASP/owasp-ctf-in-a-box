// /profile when the quiz catalogue (or the viewer's quiz row) cannot be read:
// the page renders, the non-quiz parts (identity, secure-development block)
// are intact, the quiz block says "unavailable", and nothing divides by the
// unread catalogue: no quiz progress bar or label, no "/ 0 answered", and no
// header ceiling built without the quiz term.
//
// Own file because `vi.mock` hoists per file; the fixture is
// page-two-modules.test.tsx's (secure-development + quiz, quiz renamed
// "Round 1").
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const { getSession, getUser, getViewerTeam, getViewerHints, getQuizTotals, listQuestions, getViewerQuiz } =
  vi.hoisted(() => ({
    getSession: vi.fn(),
    getUser: vi.fn(),
    getViewerTeam: vi.fn(),
    getViewerHints: vi.fn(),
    getQuizTotals: vi.fn(),
    listQuestions: vi.fn(),
    getViewerQuiz: vi.fn(),
  }));

vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("next/headers", () => ({ headers: () => new Headers() }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("@/lib/enabled-modules", async () =>
  (await import("@/test/enabled-modules-mock")).mockEnabledModules(["secure-development", "quiz"]),
);
// An organizer rename, so the multi-module heading is demonstrably the
// RESOLVED title and not the registry default — same fixture the landing
// page's two-module test uses.
vi.mock("@/lib/admin-store", () => ({
  // `getResolvedModules` reads `moduleOverrides` from this; `enabledModuleIds`
  // mirrors the set the enabled-modules mock above serves.
  getAdminSettings: async () => ({
    moduleOverrides: { quiz: { title: "Round 1" } },
    enabledModuleIds: ["secure-development", "quiz"],
  }),
  // The page reads the registration window for the team card's
  // closed-state explanation (issue #217).
  effectiveRegistrationOpen: () => true,
}));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession } } }));
vi.mock("@/lib/username-store", () => ({ hasPassword: async () => true }));
vi.mock("@/lib/leaderboard/source", () => ({ getLeaderboardSource: async () => ({ getUser }) }));
vi.mock("@/lib/team-store", () => ({
  getViewerTeam,
  // The page renders the cap through the same resolver joinTeam enforces
  // with, so the mock has to provide it (issue #99).
  resolveTeamMaxMembers: async () => 4,
  TEAM_MAX_MEMBERS: 4,
  TEAM_WRITES_ENABLED: false,
}));
vi.mock("@/lib/hint-store", () => ({
  getViewerHints,
  getHintPenalties: vi.fn(),
  HINTS_AVAILABLE: false,
}));
vi.mock("@/lib/quiz-store", () => ({
  getQuizTotals,
  listQuestions,
  getViewerQuiz,
}));
vi.mock("@/lib/upstash", () => ({ upstashPipeline: vi.fn() }));

import ProfilePage from "@/app/(site)/profile/page";

const ADA_ID = "2d1a6b5e-3f4c-4e7d-a081-9cadbe1f2041";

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
  getQuizTotals.mockResolvedValue(new Map([[ADA_ID, { points: 15, answered: 3, lastAt: null }]]));
  listQuestions.mockRejectedValue(new Error("quiz question read failed: NOAUTH"));
  getViewerQuiz.mockResolvedValue({ answered: {}, attempts: {} });
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

let errorSpy: ReturnType<typeof vi.spyOn>;
afterEach(() => errorSpy.mockRestore());

describe("/profile with the quiz unavailable", () => {
  it("renders the secure-development block and the player's identity", async () => {
    const html = renderToStaticMarkup(await ProfilePage());
    expect(html).toContain(">ada<");
    expect(html).toContain("Secure Development");
    expect(html).toContain("/ 6 patched");
  });

  it("marks the quiz block unavailable and keeps both blocks", async () => {
    const html = renderToStaticMarkup(await ProfilePage());
    expect(html.split('data-testid="module-block"').length - 1).toBe(2);
    expect(html).toContain("Round 1");
    expect(html).toContain("Progress is unavailable right now.");
  });

  it("draws no quiz bar, no quiz denominator and no header ceiling", async () => {
    const html = renderToStaticMarkup(await ProfilePage());
    expect(html).not.toMatch(/aria-label="Round 1:/);
    expect(html).not.toContain("answered");
    expect(html).not.toContain("pts available");
    expect(html).toContain("Event progress is unavailable right now.");
  });

  it("contains a failed quiz totals read the same way", async () => {
    listQuestions.mockResolvedValue([{ id: "q1", prompt: "Q?", type: "single", choices: [], points: 10, order: 0 }]);
    getQuizTotals.mockRejectedValue(new Error("quiz totals read failed: NOAUTH"));
    const html = renderToStaticMarkup(await ProfilePage());
    expect(html).toContain("/ 6 patched");
    expect(html).toContain("Progress is unavailable right now.");
    expect(html).not.toContain("pts available");
  });

  it("contains a failed viewer read the same way", async () => {
    listQuestions.mockResolvedValue([{ id: "q1", prompt: "Q?", type: "single", choices: [], points: 10, order: 0 }]);
    getViewerQuiz.mockRejectedValue(new Error("quiz viewer read failed: NOAUTH"));
    const html = renderToStaticMarkup(await ProfilePage());
    expect(html).toContain("/ 6 patched");
    expect(html).toContain("Progress is unavailable right now.");
    expect(html).not.toContain("Q?");
    expect(html).not.toContain("pts available");
  });
});
