// @testing-library/react is not a dependency of this repo and must not be
// added just for this test. renderToStaticMarkup (ships with react-dom) is
// enough to check the initial server render, since we only assert on markup
// text — same pattern as quiz/__tests__/page.test.tsx.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// #464 pre-launch lock: launched by default in this file; the "pre-launch
// lock" test below drives the refused path. The lock itself is unit-tested in
// lib/__tests__/launch.test.ts.
const launchLock = vi.hoisted(() => ({
  redirectIfNotLaunched: vi.fn(async () => ({ allowed: true, preview: false })),
}));
// #188: the page reads counts and first blood in one go (teamSolveBoard).
// Wrapped over the teamSolveCounts mock, so a test sets counts as before and
// first blood through `firstBloods`.
const firstBloods = vi.hoisted(() => ({ map: new Map<string, { playerId: string; name: string; at: string | null }>() }));
vi.mock("@/lib/team-solve-counts", () => ({
  teamSolveCounts,
  teamSolveBoard: async (module: "classic") => {
    const counts = (await teamSolveCounts(module)) as Map<string, number> | null;
    return counts ? { counts, firstBlood: firstBloods.map } : null;
  },
}));
vi.mock("@/lib/launch", () => launchLock);
import { renderToStaticMarkup } from "react-dom/server";

const { moduleLive, isAdminPlayer, getSession, listChallenges, listCategories, teamSolveCounts, getViewerClassic, getAdminSettings, getResolvedModules, deriveStatusSpy } =
  vi.hoisted(() => ({
    moduleLive: vi.fn(),
    isAdminPlayer: vi.fn(),
    getSession: vi.fn(),
    listChallenges: vi.fn(),
    listCategories: vi.fn(),
    teamSolveCounts: vi.fn(),
    getViewerClassic: vi.fn(),
    getAdminSettings: vi.fn(),
    getResolvedModules: vi.fn(),
    deriveStatusSpy: vi.fn(),
  }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/enabled-modules", async () =>
  (await import("@/test/enabled-modules-mock")).mockEnabledModules((id) => moduleLive(id)),
);
vi.mock("next/headers", () => ({ headers: () => new Headers() }));
// ChallengeBoard (the client component this page renders) calls useRouter for
// its post-submit refresh — needs a mock the same way quiz-board.test.tsx
// mocks it, since real next/navigation needs a router context.
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("@/lib/resolved-modules", () => ({ getResolvedModules }));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession } } }));
vi.mock("@/lib/admin-auth", () => ({ isAdminPlayer }));
vi.mock("@/lib/admin-store", () => ({ getAdminSettings }));
// #463 stories: none by default; the story tests below set some.
const storyMocks = vi.hoisted(() => ({
  listStories: vi.fn(async () => [] as { id: string; title: string; intro: string; steps: string[] }[]),
  getTeamClassicSolvedIds: vi.fn(async () => new Set<string>()),
}));
// storyLockLua: classic-store builds its grading script from it at load; no
// script runs here.
vi.mock("@/lib/classic-team", () => ({ getTeamClassicSolvedIds: storyMocks.getTeamClassicSolvedIds, storyLockLua: () => "" }));
vi.mock("@/lib/classic-store", () => ({
  listStories: storyMocks.listStories,
  listChallenges,
  listCategories,
  teamSolveCounts,
  getViewerClassic,
  CLASSIC_COOLDOWN_SEC: 5,
}));
// Wraps (not replaces) the real deriveStatus, so every existing assertion on
// rendered markup still exercises the real per-viewer status logic — only
// the Finding-A cooldown-fallback test below inspects what `cooldownMs` this
// wrapper was actually called with, since the board's markup doesn't render
// cooldown state any differently from unsolved.
vi.mock("@/lib/derive-status", async (orig) => {
  const actual = await orig<typeof import("@/lib/derive-status")>();
  deriveStatusSpy.mockImplementation(actual.deriveStatus);
  return { deriveStatus: deriveStatusSpy };
});

import FlagsPage, { generateMetadata } from "@/app/(site)/flags/page";

const ALICE_ID = "0b9e4f3c-1d2a-4c5b-8e6f-7a8b9c0d1e2f";
const BOB_ID = "1c0f5a4d-2e3b-4d6c-9f70-8b9cad0e1f30";
const ORGANIZER_ID = "4f3c8d7a-5b6e-4a9f-8203-becfd0314263";

const baseChallenges = [
  { id: "c1", title: "Solved one", category: "Web", description: "d1", points: 10, order: 0 },
  { id: "c2", title: "Still cooling down", category: "Web", description: "d2", points: 20, order: 1 },
  { id: "c3", title: "Never attempted", category: "Crypto", description: "d3", points: 30, order: 2 },
];

beforeEach(() => {
  vi.clearAllMocks();
  isAdminPlayer.mockReturnValue(false);
  // Registry-default fallback, same shape resolveModules would produce for an
  // event with only the classic module enabled and no organizer overrides.
  // Tests that care about an organizer-renamed title override this per-case.
  getResolvedModules.mockResolvedValue([
    { id: "classic", title: "Jeopardy", blurb: "Find the flag, submit the string, take the points." },
  ]);
  listCategories.mockResolvedValue(["Web", "Crypto"]);
  teamSolveCounts.mockResolvedValue(new Map());
  firstBloods.map = new Map();
});

describe("flags page gate", () => {
  it("404s when the classic module is not enabled", async () => {
    moduleLive.mockReturnValue(false);
    await expect(FlagsPage()).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
  });
});

describe("flags page view model", () => {
  it("derives solved/cooldown/unsolved per challenge from viewer progress and settings", async () => {
    moduleLive.mockReturnValue(true);
    getSession.mockResolvedValue({ user: { id: ALICE_ID, login: "alice" } });
    listChallenges.mockResolvedValue(baseChallenges);
    getAdminSettings.mockResolvedValue({ classicCooldownSec: 300 });
    getViewerClassic.mockResolvedValue({
      solved: { c1: { points: 10, at: "2026-08-18T00:00:00.000Z" } },
      attempts: {
        c2: { attempts: 1, lastAt: new Date().toISOString() }, // fresh — inside the 300s cooldown
      },
    });

    const html = renderToStaticMarkup(await FlagsPage());

    // The grid shows STATE, not forms (issue #208): the solved tile is
    // marked, every tile links to its own page, and the description/form
    // moved there.
    expect(html).toContain("(solved)");
    expect(html).toContain('href="/flags/c1"');
    expect(html).toContain('href="/flags/c2"');
    expect(html).toContain('href="/flags/c3"');
    expect(html).not.toMatch(/submit flag/i);
    expect(html).not.toContain("d1"); // descriptions live on /flags/[id]
    expect(html).toContain("/ 3 solved");
  });

  // The page and <ChallengeBoard> each used to print their own count ("You've
  // solved 1 of 3 challenges." above "1 / 3 solved"), which reads as a
  // rendering bug. One statement of progress, from one place — the grid's
  // summary strip.
  it("states progress exactly once", async () => {
    moduleLive.mockReturnValue(true);
    getSession.mockResolvedValue({ user: { id: ALICE_ID, login: "alice" } });
    listChallenges.mockResolvedValue(baseChallenges);
    getAdminSettings.mockResolvedValue({ classicCooldownSec: null });
    getViewerClassic.mockResolvedValue({
      solved: { c1: { points: 10, at: "2026-08-18T00:00:00.000Z" } },
      attempts: {},
    });

    const html = renderToStaticMarkup(await FlagsPage());

    // The rail owns the count; the page-level sentence must not return.
    expect(html).not.toMatch(/You&#x27;ve solved/);
    expect(html.match(/\/ 3 solved/g)).toEqual(["/ 3 solved"]);
  });

  it("treats a signed-out visitor as having no progress and prompts sign-in instead of a submit control", async () => {
    moduleLive.mockReturnValue(true);
    getSession.mockResolvedValue(null);
    listChallenges.mockResolvedValue([baseChallenges[2]]);
    getAdminSettings.mockResolvedValue({ classicCooldownSec: null });

    const html = renderToStaticMarkup(await FlagsPage());

    expect(getViewerClassic).not.toHaveBeenCalled();
    expect(html).toMatch(/sign in to submit flags/i);
    expect(html).not.toMatch(/sign in with github/i);
    expect(html).not.toContain("<button");
    // And no personal summary — nothing personal to summarize.
    expect(html).not.toContain("/ 1 solved");
  });

  it("shows an empty state with no challenges available", async () => {
    moduleLive.mockReturnValue(true);
    getSession.mockResolvedValue(null);
    listChallenges.mockResolvedValue([]);
    getAdminSettings.mockResolvedValue({ classicCooldownSec: null });

    const html = renderToStaticMarkup(await FlagsPage());
    expect(html).toMatch(/no challenges are available/i);
  });

  // The state every new event starts in, and the first thing an organizer
  // sees after provisioning. A contestant's "check back soon" is a correct
  // dead end for them and a useless one for whoever has to author the board.
  it("routes an organizer to the authoring tab from the empty state", async () => {
    moduleLive.mockReturnValue(true);
    isAdminPlayer.mockReturnValue(true);
    getSession.mockResolvedValue({ user: { id: ALICE_ID, login: "alice" } });
    listChallenges.mockResolvedValue([]);
    getAdminSettings.mockResolvedValue({ classicCooldownSec: null });
    getViewerClassic.mockResolvedValue({ solved: {}, attempts: {} });

    const html = renderToStaticMarkup(await FlagsPage());

    expect(html).toContain('href="/admin?tab=classic"');
    expect(html).toMatch(/author challenges/i);
    expect(html).not.toMatch(/check back soon/i);
  });

  it("shows a signed-in contestant the plain empty state, with no admin link", async () => {
    moduleLive.mockReturnValue(true);
    isAdminPlayer.mockReturnValue(false);
    getSession.mockResolvedValue({ user: { id: BOB_ID, login: "bob" } });
    listChallenges.mockResolvedValue([]);
    getAdminSettings.mockResolvedValue({ classicCooldownSec: null });
    getViewerClassic.mockResolvedValue({ solved: {}, attempts: {} });

    const html = renderToStaticMarkup(await FlagsPage());

    expect(html).toMatch(/check back soon/i);
    expect(html).not.toContain("/admin");
  });

  it("renders the organizer's module title instead of the default", async () => {
    moduleLive.mockReturnValue(true);
    getSession.mockResolvedValue(null);
    listChallenges.mockResolvedValue([]);
    getAdminSettings.mockResolvedValue({ classicCooldownSec: null });
    getResolvedModules.mockResolvedValue([{ id: "classic", title: "Flag Hunt", blurb: "Ten flags." }]);

    const html = renderToStaticMarkup(await FlagsPage());
    expect(html).toContain("Flag Hunt");
  });

  // The progress line and the sign-in prompt must both render even when the
  // event has zero challenges — a real regression this kit has shipped by
  // nesting them inside the populated branch.
  it("still prompts a signed-out visitor to sign in when there are no challenges at all", async () => {
    moduleLive.mockReturnValue(true);
    getSession.mockResolvedValue(null);
    listChallenges.mockResolvedValue([]);
    getAdminSettings.mockResolvedValue({ classicCooldownSec: null });

    const html = renderToStaticMarkup(await FlagsPage());

    // Non-vacuity: this really is the empty-state render, not a populated one.
    expect(html).toMatch(/no challenges are available/i);
    expect(html).toMatch(/sign in to submit flags/i);
    expect(html).not.toMatch(/sign in with github/i);
  });

  // Finding A: getAdminSettings() must fail OPEN at the page level — a Redis blip on the settings read
  // must not take the whole public board down, only fall the cooldown back
  // to the module default.
  it("still renders the board when the settings read rejects, falling the cooldown back to the module default", async () => {
    moduleLive.mockReturnValue(true);
    getSession.mockResolvedValue({ user: { id: ALICE_ID, login: "alice" } });
    listChallenges.mockResolvedValue(baseChallenges);
    getAdminSettings.mockRejectedValue(new Error("ECONNRESET"));
    getViewerClassic.mockResolvedValue({ solved: {}, attempts: {} });

    const html = renderToStaticMarkup(await FlagsPage());

    // The board itself rendered — challenges are visible, not an error page.
    expect(html).toContain('href="/flags/c1"');
    expect(html).toContain('href="/flags/c2"');
    expect(html).toContain('href="/flags/c3"');
    // The cooldown fed to every per-challenge status derivation is the
    // module default (CLASSIC_COOLDOWN_SEC, mocked to 5 above) in
    // milliseconds — never NaN/0 from a blind `settings.classicCooldownSec`
    // read off a `null` settings object, which is what an unguarded
    // `settings.classicCooldownSec` would do once `settings` itself is `null`.
    expect(deriveStatusSpy).toHaveBeenCalled();
    for (const call of deriveStatusSpy.mock.calls) {
      expect(call[2]).toBe(5000);
    }
  });
});

// A failed challenge, viewer, story or category read renders the page around
// an "unavailable" card: never the empty-board copy ("no challenges yet" is a
// different fact), never tiles without the viewer's solves, and never tiles
// without the stories that lock some of them.
describe("flags page with a failed store read", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  afterEach(() => errorSpy.mockRestore());
  beforeEach(() => {
    moduleLive.mockReturnValue(true);
    getSession.mockResolvedValue({ user: { id: ALICE_ID, login: "alice" } });
    getAdminSettings.mockResolvedValue({ classicCooldownSec: 300 });
    getResolvedModules.mockResolvedValue([{ id: "classic", title: "Round 2", blurb: "Flags all night." }]);
    listChallenges.mockResolvedValue(baseChallenges);
    getViewerClassic.mockResolvedValue({ solved: {}, attempts: {} });
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("renders the header and an unavailable card when the challenge read fails", async () => {
    listChallenges.mockRejectedValue(new Error("classic challenge read failed: NOAUTH"));

    const html = renderToStaticMarkup(await FlagsPage());

    expect(html).toContain("Round 2");
    expect(html).toContain("Flags all night.");
    expect(html).not.toMatch(/no challenges/i);
    expect(html).not.toContain("solved");
    expect(html).toMatch(/challenges are unavailable right now/i);
  });

  it("withholds the board when the viewer read fails, rather than offering solved flags as open", async () => {
    getViewerClassic.mockRejectedValue(new Error("classic viewer read failed: NOAUTH"));

    const html = renderToStaticMarkup(await FlagsPage());

    expect(html).not.toContain('href="/flags/c1"');
    expect(html).toMatch(/challenges are unavailable right now/i);
  });

  it("withholds the board when the category read fails, rather than tiles with no headings", async () => {
    listCategories.mockRejectedValueOnce(new Error("classic category read failed: NOAUTH"));

    const html = renderToStaticMarkup(await FlagsPage());

    expect(html).toContain("Round 2");
    expect(html).not.toContain('href="/flags/c1"');
    expect(html).toMatch(/challenges are unavailable right now/i);
  });

  it("withholds the board when the story read fails, rather than showing locked steps", async () => {
    storyMocks.listStories.mockRejectedValueOnce(new Error("classic stories read failed: NOAUTH"));

    const html = renderToStaticMarkup(await FlagsPage());

    expect(html).not.toContain('href="/flags/c1"');
    expect(html).toMatch(/challenges are unavailable right now/i);
  });
});

describe("flags page metadata", () => {
  it("falls back to the registry default title/description when there's no organizer override", async () => {
    getResolvedModules.mockResolvedValue([
      { id: "classic", title: "Jeopardy", blurb: "Find the flag, submit the string, take the points." },
    ]);

    await expect(generateMetadata()).resolves.toEqual({
      title: "Jeopardy",
      description: "Find the flag, submit the string, take the points.",
    });
  });

  it("uses the organizer's resolved title/blurb when set", async () => {
    getResolvedModules.mockResolvedValue([{ id: "classic", title: "Flag Hunt", blurb: "Ten flags." }]);

    await expect(generateMetadata()).resolves.toEqual({
      title: "Flag Hunt",
      description: "Ten flags.",
    });
  });
});

describe("pre-launch lock (#464)", () => {
  it("sends a refused viewer to the landing page before loading any content", async () => {
    launchLock.redirectIfNotLaunched.mockImplementationOnce(async () => {
      throw new Error("NEXT_REDIRECT:/");
    });
    await expect(FlagsPage()).rejects.toThrow("NEXT_REDIRECT:/");
    expect(listChallenges).not.toHaveBeenCalled();
  });
});

describe("the admin preview banner (#464)", () => {
  it("renders for an admin preview and not for anyone else", async () => {
    listChallenges.mockResolvedValue([]);
    launchLock.redirectIfNotLaunched.mockResolvedValueOnce({ allowed: true, preview: true });
    expect(renderToStaticMarkup(await FlagsPage())).toContain("Preview — event not launched");
    launchLock.redirectIfNotLaunched.mockResolvedValueOnce({ allowed: true, preview: false });
    expect(renderToStaticMarkup(await FlagsPage())).not.toContain("Preview — event not launched");
  });
});

describe("stories on the board (#463)", () => {
  const op = { id: "op", title: "Operation CTF", intro: "Break in, step by step.", steps: ["c1", "c2"] };
  beforeEach(() => {
    moduleLive.mockReset();
    moduleLive.mockReturnValue(true);
    getAdminSettings.mockResolvedValue({ classicCooldownSec: null });
    getViewerClassic.mockResolvedValue({ solved: {}, attempts: {} });
  });

  it("renders a story lane above the categories, and a LOCKED step as a placeholder that reveals nothing about it", async () => {
    getSession.mockResolvedValue({ user: { id: ALICE_ID, login: "alice" } });
    listChallenges.mockResolvedValue(baseChallenges);
    storyMocks.listStories.mockResolvedValue([op]);
    storyMocks.getTeamClassicSolvedIds.mockResolvedValue(new Set());
    const html = renderToStaticMarkup(await FlagsPage());
    expect(html).toContain("Operation CTF");
    expect(html).toContain("Break in, step by step.");
    expect(html).toContain("??? — step 2 of 2");
    // Nothing about the locked step: not its title, description or points.
    expect(html).not.toContain("Still cooling down");
    expect(html).not.toContain(">d2<");
    expect(html).not.toContain('href="/flags/c2"');
    // Step 1 is open, and story steps are not ALSO in their category column.
    expect(html).toContain("Solved one");
    expect(html.split('href="/flags/c1"').length - 1).toBe(1); // one tile, in the lane only
    // The lane comes before the category grid.
    expect(html.indexOf("Operation CTF")).toBeLessThan(html.indexOf("Crypto"));
  });

  // #595: the open step shows how many teams solved it; the locked step's
  // count never leaves the server (ADR 60: a locked step is invisible).
  it("shows the open step's team count and never the locked step's", async () => {
    getSession.mockResolvedValue({ user: { id: ALICE_ID, login: "alice" } });
    listChallenges.mockResolvedValue(baseChallenges);
    storyMocks.listStories.mockResolvedValue([op]);
    storyMocks.getTeamClassicSolvedIds.mockResolvedValue(new Set());
    teamSolveCounts.mockResolvedValue(new Map([["c1", 2], ["c2", 5]]));
    const html = renderToStaticMarkup(await FlagsPage());
    expect(html).toContain("2 teams");
    expect(html).not.toContain("5 teams");
  });

  // A failed team-progress read is not "nothing solved" (which would lock the
  // team's open steps): the board gets the same unavailable card.
  it("renders the unavailable card when the team-progress read fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      getSession.mockResolvedValue({ user: { id: ALICE_ID, login: "alice" } });
      listChallenges.mockResolvedValue(baseChallenges);
      storyMocks.listStories.mockResolvedValue([op]);
      storyMocks.getTeamClassicSolvedIds.mockRejectedValue(new Error("classic team read failed: NOAUTH"));
      const html = renderToStaticMarkup(await FlagsPage());
      expect(html).toMatch(/challenges are unavailable right now/i);
      expect(html).not.toContain("??? — step 2 of 2");
      expect(html).not.toContain("Solved one");
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("opens the next step once the team has solved the one before it", async () => {
    getSession.mockResolvedValue({ user: { id: ALICE_ID, login: "alice" } });
    listChallenges.mockResolvedValue(baseChallenges);
    storyMocks.listStories.mockResolvedValue([op]);
    storyMocks.getTeamClassicSolvedIds.mockResolvedValue(new Set(["c1"]));
    const html = renderToStaticMarkup(await FlagsPage());
    expect(html).toContain("Still cooling down");
    expect(html).not.toContain("??? — step 2 of 2");
  });

  it("renders no Stories section when there are none", async () => {
    listChallenges.mockResolvedValue(baseChallenges);
    storyMocks.listStories.mockResolvedValue([]);
    expect(renderToStaticMarkup(await FlagsPage())).not.toContain('aria-label="Stories"');
  });

  it("opens every step for an admin PREVIEW, so the whole story can be tested before launch", async () => {
    getSession.mockResolvedValue({ user: { id: ORGANIZER_ID, login: "organizer" } });
    listChallenges.mockResolvedValue(baseChallenges);
    storyMocks.listStories.mockResolvedValue([op]);
    storyMocks.getTeamClassicSolvedIds.mockResolvedValue(new Set());
    launchLock.redirectIfNotLaunched.mockResolvedValueOnce({ allowed: true, preview: true });
    const html = renderToStaticMarkup(await FlagsPage());
    expect(html).toContain("Still cooling down");
    expect(html).not.toContain("??? — step 2 of 2");
  });
});


// #188: first blood on the board, derived from the same read as the counts.
describe("first blood on the board (#188)", () => {
  const op = { id: "op", title: "Operation CTF", intro: "", steps: ["c1", "c2"] };
  beforeEach(() => {
    moduleLive.mockReset();
    moduleLive.mockReturnValue(true);
    getAdminSettings.mockResolvedValue({ classicCooldownSec: null });
    getViewerClassic.mockResolvedValue({ solved: {}, attempts: {} });
    getSession.mockResolvedValue({ user: { id: ALICE_ID, login: "alice" } });
    listChallenges.mockResolvedValue(baseChallenges);
    storyMocks.listStories.mockResolvedValue([]);
  });

  it("names each challenge's first solver on its tile", async () => {
    teamSolveCounts.mockResolvedValue(new Map([["c3", 1]]));
    firstBloods.map = new Map([["c3", { playerId: "id-Zed-Hacker", name: "Zed-Hacker", at: "2026-10-01T12:00:00.000Z" }]]);
    const html = renderToStaticMarkup(await FlagsPage());
    expect(html).toContain("First blood: Zed-Hacker");
    expect(html).toContain("Never attempted, 30 points, first blood by Zed-Hacker");
    expect(html).not.toContain("id-Zed-Hacker");
    // Once as text (the title attribute repeats it for a truncated name).
    expect(html.match(/<\/span>First blood:/g)).toHaveLength(1);
  });

  // ADR 60 / #463: a locked step is invisible, so who solved it first is not
  // the viewer's to know. The open step's first blood still shows.
  it("never carries a locked story step's first blood, while an open step shows its own", async () => {
    storyMocks.listStories.mockResolvedValue([op]);
    storyMocks.getTeamClassicSolvedIds.mockResolvedValue(new Set());
    teamSolveCounts.mockResolvedValue(new Map([["c1", 1], ["c2", 1]]));
    firstBloods.map = new Map([
      ["c1", { playerId: "id-opener", name: "opener", at: "2026-10-01T12:00:00.000Z" }],
      ["c2", { playerId: "id-locked-step-solver", name: "locked-step-solver", at: "2026-10-01T12:00:01.000Z" }],
    ]);
    const html = renderToStaticMarkup(await FlagsPage());
    expect(html).toContain("First blood: opener");
    expect(html).not.toContain("locked-step-solver");
  });

  it("shows no first blood (and no counts) when the solves could not be read", async () => {
    teamSolveCounts.mockResolvedValue(null);
    firstBloods.map = new Map([["c3", { playerId: "id-Zed-Hacker", name: "Zed-Hacker", at: "2026-10-01T12:00:00.000Z" }]]);
    const html = renderToStaticMarkup(await FlagsPage());
    expect(html).not.toMatch(/first blood/i);
  });
});
