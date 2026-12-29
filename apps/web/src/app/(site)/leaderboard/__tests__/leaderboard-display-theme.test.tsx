// The page is what connects the organizer's `displayTheme` to the projector
// board: the board has its own theme tests, and these fail if the page stops
// passing the setting on. Same real-page render as leaderboard-branding, with
// the settings snapshot under the test's control.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import { LIGHT_DISPLAY } from "@/lib/display-theme";

const settingsState: { snapshot: { displayTheme: "dark" | "light" } | null } = { snapshot: null };

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({ usePathname: () => "/leaderboard", useRouter: () => ({ refresh: () => {} }) }));
vi.mock("@/lib/enabled-modules", async () => ({
  ...(await import("@/test/enabled-modules-mock")).mockEnabledModules(["secure-development"]),
  getAdminSettingsSnapshot: async () => settingsState.snapshot,
}));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: async () => null } } }));
vi.mock("@/lib/launch", () => ({ redirectIfNotLaunched: async () => ({ preview: false }) }));
vi.mock("@/lib/leaderboard/folded", () => ({
  getFoldedLeaderboard: async () => ({ generatedAt: "2026-10-07T13:00:00.000Z", entries: [], teams: [] }),
}));
vi.mock("@/lib/leaderboard/source", () => ({ getLeaderboardSourceMode: async () => "lambda" }));
vi.mock("@/lib/resolved-modules", () => ({ getResolvedModules: async () => [] }));
vi.mock("@/lib/enabled-apps", () => ({ getEnabledApps: async () => [] }));
vi.mock("@/lib/site", () => ({
  getSite: async () => ({ name: "Red Team Space CTF", timeZone: "UTC", ctfStartsAt: null }),
}));
vi.mock("@/lib/sponsors-store", () => ({ listSponsors: async () => [] }));
vi.mock("@/lib/event-images-site", () => ({ getEventImages: async () => ({}) }));
vi.mock("@/lib/recent-solves", () => ({ listRecentSolves: async () => [] }));

const { default: LeaderboardPage } = await import("@/app/(site)/leaderboard/page");

/** The display board's outermost element, which carries the canvas class. */
async function displayRoot(): Promise<string> {
  const page = (await LeaderboardPage({ searchParams: Promise.resolve({ display: "1" }) })) as ReactElement;
  return renderToStaticMarkup(page).match(/<div class="fixed inset-0[^"]*"/)?.[0] ?? "";
}

beforeEach(() => {
  settingsState.snapshot = null;
});

describe("leaderboard ?display=1 — projector theme", () => {
  it("draws the light board when the organizer chose light", async () => {
    settingsState.snapshot = { displayTheme: "light" };
    const root = await displayRoot();
    expect(root).toContain(LIGHT_DISPLAY.canvas);
    expect(root).not.toContain("bg-[#1a1a2e]");
  });

  it("draws the dark board when the organizer chose dark", async () => {
    settingsState.snapshot = { displayTheme: "dark" };
    expect(await displayRoot()).toContain("bg-[#1a1a2e]");
  });

  it("falls back to the dark board when the settings cannot be read", async () => {
    const root = await displayRoot();
    expect(root).toContain("bg-[#1a1a2e]");
    expect(root).not.toContain(LIGHT_DISPLAY.canvas);
  });
});
