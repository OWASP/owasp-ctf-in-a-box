// /profile on an event that runs some of the six Secure Development targets.
//
// The scorer reports every target in its rubric for every row, whichever ones
// the event runs, so the row's own total is all 321 challenges. The page used
// to take that as the denominator: a player read "0 / 38" before their first
// patch and "1 / 321" after it.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const { getSession, getUser } = vi.hoisted(() => ({ getSession: vi.fn(), getUser: vi.fn() }));

vi.mock("server-only", () => ({}));
vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("next/headers", () => ({ headers: () => new Headers() }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("@/lib/enabled-modules", async () => ({
  ...(await import("@/test/enabled-modules-mock")).mockEnabledModules(["secure-development"]),
  getAdminSettingsSnapshot: async () => ({ secureDevTargets: ["juice-shop"] }),
}));
vi.mock("@/lib/admin-store", () => ({
  getAdminSettings: async () => ({ enabledModuleIds: ["secure-development"] }),
  effectiveRegistrationOpen: () => true,
}));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession } } }));
vi.mock("@/lib/username-store", () => ({ hasPassword: async () => true }));
vi.mock("@/lib/leaderboard/source", () => ({ getLeaderboardSource: async () => ({ getUser }) }));
vi.mock("@/lib/team-store", () => ({
  getViewerTeam: async () => null,
  resolveTeamMaxMembers: async () => 4,
  TEAM_MAX_MEMBERS: 4,
  TEAM_WRITES_ENABLED: false,
}));
vi.mock("@/lib/hint-store", () => ({
  getViewerHints: async () => ({ purchased: {}, spent: 0, count: 0 }),
  getHintPenalties: vi.fn(),
  HINTS_AVAILABLE: false,
}));
vi.mock("@/lib/upstash", () => ({ upstashPipeline: vi.fn() }));

import ProfilePage from "@/app/(site)/profile/page";
import { apps, type AppId } from "@/lib/apps";

const ADA_ID = "2d1a6b5e-3f4c-4e7d-a081-9cadbe1f2041";
const JUICE_SHOP = apps.find((a) => a.id === "juice-shop")!.challengeCount;
const ALL_SIX = apps.reduce((sum, a) => sum + a.challengeCount, 0);

/** A profile as the scorer builds it: one block per target in the rubric. */
function scored(patched: Partial<Record<AppId, number>>, extra: Partial<Record<AppId, number>> = {}) {
  const blocks = apps.map((a) => ({
    app: a.id,
    points: patched[a.id] ?? 0,
    maxPoints: a.maxPoints,
    patched: patched[a.id] ?? 0,
    total: a.challengeCount + (extra[a.id] ?? 0),
  }));
  const sum = (key: "points" | "maxPoints" | "patched" | "total") => blocks.reduce((n, b) => n + b[key], 0);
  return {
    login: "ada", team: null, teamName: null, failed: 0, updatedAt: null, apps: blocks,
    points: sum("points"), maxPoints: sum("maxPoints"), patched: sum("patched"), total: sum("total"),
  };
}

async function profileText(): Promise<string> {
  const html = renderToStaticMarkup(await ProfilePage());
  return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
}

beforeEach(() => {
  vi.clearAllMocks();
  getSession.mockResolvedValue({ user: { id: ADA_ID, login: "ada", username: "ada", image: null } });
});

describe("/profile on an event that runs only Juice Shop", () => {
  it("counts the same challenges before and after the first patch", async () => {
    getUser.mockResolvedValue(null);
    expect(await profileText()).toContain(`0 / ${JUICE_SHOP} patched`);

    getUser.mockResolvedValue(scored({ "juice-shop": 1 }));
    const text = await profileText();
    expect(text).toContain(`Secure Development 1 / ${JUICE_SHOP} patched`);
    expect(text).not.toContain(String(ALL_SIX));
  });

  // Solves on a target the organizer unchecked keep counting (operations.md,
  // "Unchecking a target closes it"), so the total never drops below them.
  it("still counts patches on an unchecked target, and never reads more done than there is", async () => {
    getUser.mockResolvedValue(scored({ "juice-shop": 2, vulnerableapp: JUICE_SHOP }));
    const done = JUICE_SHOP + 2;
    expect(await profileText()).toContain(`Secure Development ${done} / ${done} patched`);
  });

  it("believes a scorer that knows more challenges on a target the event runs", async () => {
    getUser.mockResolvedValue(scored({ "juice-shop": 1 }, { "juice-shop": 3, dvwa: 5 }));
    expect(await profileText()).toContain(`Secure Development 1 / ${JUICE_SHOP + 3} patched`);
  });
});
