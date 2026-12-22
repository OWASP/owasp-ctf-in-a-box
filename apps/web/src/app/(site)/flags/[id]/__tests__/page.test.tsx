// The dedicated challenge page (issue #208) — where the description and the
// flag form live now. Same static-render pattern and mock set as the board
// page's suite; the pins that matter here: the 404 gates (module off,
// unknown id), the view model deriving the same states the board derives,
// and the flag having no path into the markup.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// #560 source-level regression: this suite renders static markup, which
// cannot observe a component unmounting across router.refresh().
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
// #464 pre-launch lock: launched by default in this file; the "pre-launch
// lock" test below drives the refused path. The lock itself is unit-tested in
// lib/__tests__/launch.test.ts.
const launchLock = vi.hoisted(() => ({
  redirectIfNotLaunched: vi.fn(async () => ({ allowed: true, preview: false })),
  getLaunchAccess: vi.fn(async () => ({ allowed: true, preview: false })),
}));
vi.mock("@/lib/team-solve-counts", () => ({ teamSolveCounts }));
vi.mock("@/lib/launch", () => launchLock);
// #616: the first-open record Insights measures time to solve from.
const firstOpen = vi.hoisted(() => ({ recordFirstOpen: vi.fn(async () => {}) }));
vi.mock("@/lib/first-open", () => firstOpen);
import { renderToStaticMarkup } from "react-dom/server";

const { moduleLive, isAdminPlayer, getSession, listChallenges, teamSolveCounts, getViewerClassic, getAdminSettings, getResolvedModules, getClassicHintIds, getHintNotice, getViewerHints, getClassicHintLadder } =
  vi.hoisted(() => ({
    moduleLive: vi.fn(),
    isAdminPlayer: vi.fn(),
    getSession: vi.fn(),
    listChallenges: vi.fn(),
    teamSolveCounts: vi.fn(),
    getViewerClassic: vi.fn(),
    getAdminSettings: vi.fn(),
    getResolvedModules: vi.fn(),
    getClassicHintIds: vi.fn(),
    getHintNotice: vi.fn(),
    getViewerHints: vi.fn(),
    getClassicHintLadder: vi.fn(),
  }));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/enabled-modules", async () =>
  (await import("@/test/enabled-modules-mock")).mockEnabledModules((id) => moduleLive(id)),
);
vi.mock("next/headers", () => ({ headers: () => new Headers() }));
// ClassicChallenge calls useRouter for its post-submit refresh.
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: vi.fn() }),
}));
vi.mock("@/lib/resolved-modules", () => ({ getResolvedModules }));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession } } }));
vi.mock("@/lib/admin-auth", () => ({ isAdminPlayer }));
vi.mock("@/lib/admin-store", () => ({ getAdminSettings }));
vi.mock("@/lib/hint-store", () => ({ getClassicHintIds, getHintNotice, getViewerHints, getClassicHintLadder }));
// #463 stories: none by default; the story tests below set some.
const storyMocks = vi.hoisted(() => ({
  listStories: vi.fn(async () => [] as { id: string; title: string; intro: string; steps: string[] }[]),
  getTeamClassicSolvedIds: vi.fn(async () => new Set<string>()),
}));
vi.mock("@/lib/classic-team", () => ({ getTeamClassicSolvedIds: storyMocks.getTeamClassicSolvedIds }));
vi.mock("@/lib/classic-store", () => ({
  listStories: storyMocks.listStories,
  listChallenges,
  teamSolveCounts,
  getViewerClassic,
  CLASSIC_COOLDOWN_SEC: 5,
}));

// #186 attachments: none by default.
const attachmentMocks = vi.hoisted(() => ({ listAttachments: vi.fn(async () => [] as Record<string, unknown>[]) }));
vi.mock("@/lib/attachments-store", () => attachmentMocks);

import ClassicChallengePage, { generateMetadata } from "@/app/(site)/flags/[id]/page";

const ALICE_ID = "0b9e4f3c-1d2a-4c5b-8e6f-7a8b9c0d1e2f";

// The store record carries grading material alongside the public fields —
// exactly what the page must never spread into props.
const record = {
  id: "c1",
  title: "Robots Only",
  category: "Recon",
  description: "Check `/robots.txt` — **nothing** is truly hidden.",
  points: 50,
  order: 0,
  caseSensitive: true,
  flag: "CTF{never-render-me}",
  flagnorm: "ctf{never-render-me}",
};

const params = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.clearAllMocks();
  moduleLive.mockReturnValue(true);
  isAdminPlayer.mockReturnValue(false);
  getSession.mockResolvedValue({ user: { id: ALICE_ID, login: "alice" } });
  listChallenges.mockResolvedValue([record]);
  teamSolveCounts.mockResolvedValue(new Map([["c1", 7]]));
  getViewerClassic.mockResolvedValue({ solved: {}, attempts: {} });
  getAdminSettings.mockResolvedValue({ classicCooldownSec: 300 });
  getResolvedModules.mockResolvedValue([
    { id: "classic", title: "Jeopardy", blurb: "Find the flag, submit the string, take the points." },
  ]);
  getClassicHintIds.mockResolvedValue([]);
  getHintNotice.mockResolvedValue({ active: false, cost: 10 });
  getViewerHints.mockResolvedValue({ purchased: {}, classic: {}, classicLevels: {}, spent: 0, count: 0 });
  getClassicHintLadder.mockResolvedValue([]);
});

describe("first-open record (#616)", () => {
  it("records a signed-in contestant opening a visible challenge", async () => {
    renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(firstOpen.recordFirstOpen).toHaveBeenCalledWith("classic", ALICE_ID, "c1");
  });

  it("records nothing for a signed-out visitor", async () => {
    getSession.mockResolvedValue(null);
    renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(firstOpen.recordFirstOpen).not.toHaveBeenCalled();
  });

  it("records nothing for an admin preview before launch", async () => {
    launchLock.redirectIfNotLaunched.mockResolvedValueOnce({ allowed: true, preview: true });
    renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(firstOpen.recordFirstOpen).not.toHaveBeenCalled();
  });

  it("records nothing for an unknown id", async () => {
    await expect(ClassicChallengePage(params("nope"))).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
    expect(firstOpen.recordFirstOpen).not.toHaveBeenCalled();
  });
});

describe("challenge page gates", () => {
  it("404s when the classic module is not enabled", async () => {
    moduleLive.mockReturnValue(false);
    await expect(ClassicChallengePage(params("c1"))).rejects.toMatchObject({
      digest: "NEXT_HTTP_ERROR_FALLBACK;404",
    });
  });

  it("404s for an unknown or deleted challenge id", async () => {
    await expect(ClassicChallengePage(params("nope"))).rejects.toMatchObject({
      digest: "NEXT_HTTP_ERROR_FALLBACK;404",
    });
  });
});

describe("challenge page", () => {
  it("renders the challenge with its meta, description and form — and a way back", async () => {
    const html = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(html).toContain("Robots Only");
    expect(html).toContain("Recon");
    expect(html).toContain("50 pts");
    expect(html).toContain("7 teams solved");
    expect(html).toMatch(/case-sensitive/i);
    // Markdown rendered, not echoed raw.
    expect(html).toMatch(/<strong[^>]*>nothing<\/strong>/);
    expect(html).toMatch(/submit flag/i);
    expect(html).toContain('href="/flags"');
  });

  it("decodes an encoded id from the URL", async () => {
    listChallenges.mockResolvedValue([{ ...record, id: "web/one two" }]);
    teamSolveCounts.mockResolvedValue(new Map());
    const html = renderToStaticMarkup(await ClassicChallengePage(params("web%2Fone%20two")));
    expect(html).toContain("Robots Only");
  });

  it("derives the viewer's solved state through the same rule as the board", async () => {
    getViewerClassic.mockResolvedValue({
      solved: { c1: { points: 50, at: "2026-08-18T00:00:00.000Z" } },
      attempts: {},
    });
    const html = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(html).toMatch(/solved.*earned 50 point/i);
    expect(html).not.toMatch(/submit flag/i);
  });

  it("derives an active cooldown, without leaking the raw instant", async () => {
    getViewerClassic.mockResolvedValue({
      solved: {},
      attempts: { c1: { attempts: 1, lastAt: new Date().toISOString() } },
    });
    const html = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(html).toMatch(/on cooldown/i);
    expect(html).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
  });

  it("prompts a signed-out visitor instead of offering the form, and never reads their progress", async () => {
    getSession.mockResolvedValue(null);
    const html = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(getViewerClassic).not.toHaveBeenCalled();
    expect(html).toMatch(/sign in to submit a flag/i);
    expect(html).not.toMatch(/sign in with github/i);
    expect(html).not.toContain("<button");
  });

  // The view model is built field by field — the record's grading material
  // must have NO path into the markup, whatever the record carries.
  it("never lets the flag reach the markup", async () => {
    const html = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(html).not.toContain("CTF{never-render-me}");
    expect(html).not.toContain("ctf{never-render-me}");
  });
});

// The paid hint (#190): availability is public, the TEXT is not — it renders
// only for the viewer who bought it, and the affordance never 401s a
// signed-out visitor.
describe("challenge page files (#186)", () => {
  it("lists the challenge's files — never their hash or chunk bookkeeping", async () => {
    attachmentMocks.listAttachments.mockResolvedValueOnce([
      { id: "a0123456789abcdef", kind: "upload", name: "capture.pcap", size: 2048, sha256: "e".repeat(64), chunks: 1 },
      { id: "a0123456789abcdee", kind: "link", name: "disk.img", url: "https://files.example.org/disk.img" },
    ]);
    const html = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(attachmentMocks.listAttachments).toHaveBeenCalledWith("classic", "c1");
    expect(html).toContain('href="/api/attachments/a0123456789abcdef"');
    expect(html).toContain("disk.img");
    expect(html).not.toContain("e".repeat(64));
  });

  // Review (PR3) M1: a missing upload is dropped server-side — its id and
  // name never reach the client payload.
  it("never sends a missing upload to the client", async () => {
    attachmentMocks.listAttachments.mockResolvedValueOnce([
      { id: "a0123456789abcd99", kind: "upload", name: "secret-plan.pcap", size: 10, sha256: "e".repeat(64), missing: true },
    ]);
    // The props handed to the client component ARE the RSC payload — walk the
    // element tree to them (static markup would hide what AttachmentList drops).
    const find = (node: unknown): Record<string, unknown> | null => {
      if (!node || typeof node !== "object") return null;
      const props = (node as { props?: Record<string, unknown> }).props;
      if (props?.challenge) return props;
      const kids = props?.children;
      for (const k of Array.isArray(kids) ? kids : [kids]) {
        const hit = find(k);
        if (hit) return hit;
      }
      return null;
    };
    const props = find(await ClassicChallengePage(params("c1")));
    expect(props).not.toBeNull();
    expect(JSON.stringify(props!.challenge)).not.toContain("secret-plan.pcap");
  });

  it("renders no Files section for a challenge without any", async () => {
    const html = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(html).not.toContain(">Files<");
  });
});

describe("challenge page hint", () => {
  beforeEach(() => {
    getClassicHintIds.mockResolvedValue(["c1"]);
    getHintNotice.mockResolvedValue({ active: true, cost: 25 });
  });

  it("offers the reveal button (with the price) to a signed-in non-owner", async () => {
    getClassicHintLadder.mockResolvedValue([{ level: 1, price: 25 }]);
    const html = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(html).toMatch(/Reveal hint \(−25 pts\)/);
  });

  it("renders an owned hint's text server-side, with no buy button", async () => {
    getClassicHintLadder.mockResolvedValue([{ level: 1, price: 25 }]);
    getViewerHints.mockResolvedValue({
      purchased: {},
      classic: { c1: "Look at robots.txt." },
      classicLevels: { c1: { 1: "Look at robots.txt." } },
      spent: 25,
      count: 1,
    });
    const html = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(html).toContain("Look at robots.txt.");
    expect(html).not.toMatch(/Reveal hint/);
  });

  it("renders the challenge without a hint layer when the hint-policy read fails", async () => {
    getHintNotice.mockRejectedValue(new Error("NOAUTH"));
    const html = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(html).toContain("Robots Only");
    expect(html).not.toMatch(/Reveal hint/);
  });

  // An owner whose owned-hint read failed must not be offered their own hint
  // as unbought: the layer is hidden instead.
  it("hides the reveal control when the viewer's owned-hint read fails", async () => {
    getViewerHints.mockRejectedValue(new Error("NOAUTH"));
    const html = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(html).toContain("Robots Only");
    expect(html).not.toMatch(/Reveal hint/);
  });

  it("still reaches the unavailable card when the challenge and hint reads fail together", async () => {
    listChallenges.mockRejectedValue(new Error("classic challenge read failed: NOAUTH"));
    getHintNotice.mockRejectedValue(new Error("NOAUTH"));
    getViewerHints.mockRejectedValue(new Error("NOAUTH"));
    const html = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(html).toMatch(/this challenge is unavailable right now/i);
  });

  it("renders rung 1 owned, rung 2 purchasable, and rung 3 gated behind rung 2", async () => {
    getClassicHintLadder.mockResolvedValue([
      { level: 1, price: 25 },
      { level: 2, price: 30 },
      { level: 3, price: 40 },
    ]);
    getViewerHints.mockResolvedValue({
      purchased: {},
      classic: { c1: "Hint one text." },
      classicLevels: { c1: { 1: "Hint one text." } },
      spent: 25,
      count: 1,
    });
    const html = renderToStaticMarkup(await ClassicChallengePage(params("c1")));

    expect(html).toContain("Hint one text.");
    expect(html).toMatch(/Reveal hint \(−30 pts\)/);
    expect(html).toContain("Hint 3 — 40 points · buy hint 2 first");
    expect(html).not.toMatch(/Reveal hint \(−40 pts\)/);
  });

  // The secrecy boundary has two sides: the owned rung renders, and NO
  // unpurchased rung's text reaches the markup. The extra `text` fields on
  // the ladder stand in for a wider rung record, so a future spread of one
  // into props fails here rather than leaking.
  it("renders only the purchased rung's text, never an unpurchased rung's", async () => {
    const rungText = ["First rung text.", "Second rung text.", "Third rung text."];
    getClassicHintLadder.mockResolvedValue([
      { level: 1, price: 25, text: rungText[0] },
      { level: 2, price: 30, text: rungText[1] },
      { level: 3, price: 40, text: rungText[2] },
    ]);
    getViewerHints.mockResolvedValue({
      purchased: {},
      classic: { c1: rungText[0] },
      classicLevels: { c1: { 1: rungText[0] } },
      spent: 25,
      count: 1,
    });
    const html = renderToStaticMarkup(await ClassicChallengePage(params("c1")));

    expect(html).toContain(rungText[0]);
    expect(html).not.toContain(rungText[1]);
    expect(html).not.toContain(rungText[2]);
  });

  it("renders reveal controls for every rung in admin previews", async () => {
    getClassicHintLadder.mockResolvedValue([
      { level: 1, price: 25 },
      { level: 2, price: 30 },
    ]);
    launchLock.redirectIfNotLaunched.mockResolvedValueOnce({ allowed: true, preview: true });
    const preLaunchHtml = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(preLaunchHtml).toMatch(/Reveal hint \(−25 pts\)/);
    expect(preLaunchHtml).toMatch(/Reveal hint \(−30 pts\)/);
    expect(preLaunchHtml).not.toContain("buy hint 1 first");

    isAdminPlayer.mockResolvedValue(true);
    listChallenges.mockResolvedValue([{ ...record, enabled: false }]);
    const hiddenHtml = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(hiddenHtml).toMatch(/Reveal hint \(−25 pts\)/);
    expect(hiddenHtml).toMatch(/Reveal hint \(−30 pts\)/);
    expect(hiddenHtml).not.toContain("buy hint 1 first");
  });

  it("ignores inherited properties on classicLevels when challenge id is __proto__", async () => {
    listChallenges.mockResolvedValue([{ ...record, id: "__proto__" }]);
    getClassicHintIds.mockResolvedValue(["__proto__"]);
    getClassicHintLadder.mockResolvedValue([{ level: 1, price: 25 }]);
    getViewerHints.mockResolvedValue({
      purchased: Object.create(null),
      classic: Object.create(null),
      classicLevels: Object.create(null),
      spent: 0,
      count: 0,
    });
    const html = renderToStaticMarkup(await ClassicChallengePage(params("__proto__")));
    expect(html).toMatch(/Reveal hint \(−25 pts\)/);
  });

  it("tells a signed-out visitor a hint exists without an affordance that would 401", async () => {
    getSession.mockResolvedValue(null);
    getClassicHintLadder.mockResolvedValue([{ level: 1, price: 25 }]);
    const html = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(html).toContain("sign in to reveal it");
    expect(html).not.toMatch(/Reveal hint \(/);
    expect(getViewerHints).not.toHaveBeenCalled();
  });

  it("renders no hint layer at all when hints are off or the challenge has none", async () => {
    getHintNotice.mockResolvedValue({ active: false, cost: 25 });
    const off = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(off).not.toContain("💡");
    getHintNotice.mockResolvedValue({ active: true, cost: 25 });
    getClassicHintIds.mockResolvedValue([]);
    const none = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(none).not.toContain("💡");
  });

  // #560: after a paid reveal the button calls router.refresh(), and the
  // server then reports the hint owned. The owned state must be this SAME
  // component receiving the text as a prop — a separate owned <p> at this
  // slot is an element-type change that unmounts HintRevealButton and the
  // "−N pts spent · M pts left" ack with it. Static markup cannot see an
  // unmount, so this pin is SOURCE-level.
  it("hands each owned rung's text to HintRevealButton instead of swapping in a separate <p> (#560)", () => {
    const src = readFileSync(fileURLToPath(new URL("../page.tsx", import.meta.url)), "utf8");
    expect(src).toMatch(/ownedHintLevels\[rung\.level\]/);
    expect(src).toMatch(/<HintRevealButton[\s\S]*?ownedText=\{text\b/);
    expect(src).not.toMatch(/<p[\s\S]*?💡 \{text\}/);
  });
});

// A failed challenge or viewer read is not a 404 ("no such challenge" is a
// different fact) and not the page without the viewer's solve state: it is an
// "unavailable" card, the same for every id, so it says nothing about whether
// this one exists or is hidden.
describe("challenge page with a failed store read", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  afterEach(() => errorSpy.mockRestore());
  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("renders an unavailable card when the challenge read fails, for a known and an unknown id alike", async () => {
    listChallenges.mockRejectedValue(new Error("classic challenge read failed: NOAUTH"));
    const known = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    const unknown = renderToStaticMarkup(await ClassicChallengePage(params("nope")));
    expect(known).toMatch(/this challenge is unavailable right now/i);
    expect(known).toContain('href="/flags"');
    expect(known).not.toContain("Robots Only");
    expect(unknown).toBe(known);
    expect(firstOpen.recordFirstOpen).not.toHaveBeenCalled();
  });

  it("renders the unavailable card when the visibility check's own catalogue read fails", async () => {
    listChallenges
      .mockResolvedValueOnce([record])
      .mockRejectedValueOnce(new Error("classic challenge read failed: NOAUTH"));
    const html = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(listChallenges).toHaveBeenCalledTimes(2);
    expect(html).toMatch(/this challenge is unavailable right now/i);
    expect(html).not.toContain("Robots Only");
    expect(firstOpen.recordFirstOpen).not.toHaveBeenCalled();
  });

  it("still reaches the unavailable card when the settings read fails too", async () => {
    listChallenges.mockRejectedValue(new Error("classic challenge read failed: NOAUTH"));
    getAdminSettings.mockRejectedValue(new Error("NOAUTH"));
    const html = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(html).toMatch(/this challenge is unavailable right now/i);
  });

  it("renders the challenge on the default cooldown when only the settings read fails", async () => {
    getAdminSettings.mockRejectedValue(new Error("NOAUTH"));
    const html = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(html).toContain("Robots Only");
  });

  it("gives a stored and an unknown id the same card when the visibility read fails", async () => {
    const readFails = new Error("classic challenge read failed: NOAUTH");
    listChallenges.mockResolvedValueOnce([record]).mockRejectedValueOnce(readFails);
    const known = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    listChallenges.mockResolvedValueOnce([record]).mockRejectedValueOnce(readFails);
    const unknown = renderToStaticMarkup(await ClassicChallengePage(params("nope")));
    expect(known).toMatch(/this challenge is unavailable right now/i);
    expect(unknown).toBe(known);
  });

  it("withholds the challenge when the viewer read fails, rather than offering it as unsolved", async () => {
    getViewerClassic.mockRejectedValue(new Error("classic viewer read failed: NOAUTH"));
    const html = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(html).not.toContain("Robots Only");
    expect(html).not.toMatch(/submit/i);
    expect(html).toMatch(/this challenge is unavailable right now/i);
  });

  it("gives no metadata rather than failing the page", async () => {
    listChallenges.mockRejectedValue(new Error("classic challenge read failed: NOAUTH"));
    expect(await generateMetadata(params("c1"))).toEqual({});
  });
});

describe("challenge page metadata", () => {
  it("titles the page after the challenge, with a neutral description", async () => {
    const meta = await generateMetadata(params("c1"));
    expect(meta.title).toBe("Robots Only");
    expect(meta.description).toBe("Recon · 50 points.");
    // The organizer-authored description is challenge CONTENT, not metadata.
    expect(JSON.stringify(meta)).not.toContain("robots.txt");
  });

  it("stays empty for an unknown id or a disabled module", async () => {
    expect(await generateMetadata(params("nope"))).toEqual({});
    moduleLive.mockReturnValue(false);
    expect(await generateMetadata(params("c1"))).toEqual({});
  });
});

describe("pre-launch lock (#464)", () => {
  it("sends a refused viewer to the landing page before loading any content", async () => {
    launchLock.redirectIfNotLaunched.mockImplementationOnce(async () => {
      throw new Error("NEXT_REDIRECT:/");
    });
    await expect(ClassicChallengePage(params("c1"))).rejects.toThrow("NEXT_REDIRECT:/");
    expect(listChallenges).not.toHaveBeenCalled();
  });
});

describe("generateMetadata before launch (#464)", () => {
  // Metadata runs on its own path — a flight/soft-nav response can carry it
  // next to the page's redirect — so it must not read or return challenge
  // content (title, category, points) for a refused viewer.
  it("returns no metadata and reads no challenge list when the viewer is refused", async () => {
    launchLock.getLaunchAccess.mockResolvedValueOnce({ allowed: false, preview: false });
    expect(await generateMetadata(params("x"))).toEqual({});
    expect(listChallenges).not.toHaveBeenCalled();
  });
});

describe("a locked story step's own page (#463)", () => {
  beforeEach(() => {
    // "recon" must be a real challenge: a story step that doesn't exist is
    // skipped (it can't lock the step after it — review I2).
    listChallenges.mockResolvedValue([{ ...record, id: "recon", title: "Recon" }, record]);
    storyMocks.listStories.mockResolvedValue([{ id: "op", title: "Op", intro: "", steps: ["recon", "c1"] }]);
    storyMocks.getTeamClassicSolvedIds.mockResolvedValue(new Set());
  });

  it("is a 404 — the same as an unknown id, revealing nothing", async () => {
    await expect(ClassicChallengePage(params("c1"))).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
  });

  it("has no metadata (no title or points leak through the <title>)", async () => {
    expect(await generateMetadata(params("c1"))).toEqual({});
  });

  it("renders normally once the team has solved the step before it", async () => {
    storyMocks.getTeamClassicSolvedIds.mockResolvedValue(new Set(["recon"]));
    expect(renderToStaticMarkup(await ClassicChallengePage(params("c1")))).toContain(record.title);
  });
});

// A hidden challenge does not exist on its own URL: the page is the same 404
// an unknown id gets, the metadata carries nothing, and nothing is recorded.
describe("a hidden challenge", () => {
  it("is a 404 like an unknown id, records no first open, and has no metadata", async () => {
    listChallenges.mockResolvedValue([{ ...record, enabled: false }]);
    await expect(ClassicChallengePage(params("c1"))).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
    expect(firstOpen.recordFirstOpen).not.toHaveBeenCalled();
    expect(attachmentMocks.listAttachments).not.toHaveBeenCalled();
    expect(await generateMetadata(params("c1"))).toEqual({});
  });

  it("opens for an admin preview, so an organizer can check it before it goes live", async () => {
    isAdminPlayer.mockReturnValue(true);
    launchLock.redirectIfNotLaunched.mockResolvedValue({ allowed: true, preview: true });
    launchLock.getLaunchAccess.mockResolvedValue({ allowed: true, preview: true });
    listChallenges.mockResolvedValue([{ ...record, enabled: false }]);
    expect(renderToStaticMarkup(await ClassicChallengePage(params("c1")))).toContain("Robots Only");
    launchLock.redirectIfNotLaunched.mockResolvedValue({ allowed: true, preview: false });
    launchLock.getLaunchAccess.mockResolvedValue({ allowed: true, preview: false });
  });
});

// An admin may open a hidden or scheduled challenge after launch, to check it
// before it goes live. The page says plainly that contestants cannot see it,
// and nothing is recorded for the admin.
describe("a hidden challenge, opened by an admin after launch", () => {
  it("renders with a Hidden from contestants banner naming why, and records no first open", async () => {
    isAdminPlayer.mockReturnValue(true);
    listChallenges.mockResolvedValue([{ ...record, enabled: false }]);
    const html = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(html).toContain("Robots Only");
    expect(html).toContain("Hidden from contestants");
    expect(html).toContain("Disabled");
    expect(firstOpen.recordFirstOpen).not.toHaveBeenCalled();
    expect((await generateMetadata(params("c1"))).title).toBe("Robots Only");
  });

  it("names a scheduled release on the event clock", async () => {
    isAdminPlayer.mockReturnValue(true);
    listChallenges.mockResolvedValue([{ ...record, enabled: false, releaseAt: "2099-10-08T13:00:00.000Z" }]);
    const html = renderToStaticMarkup(await ClassicChallengePage(params("c1")));
    expect(html).toContain("Hidden from contestants");
    expect(html).toContain("Releases Oct 8, 13:00 UTC");
  });

  it("shows no banner on a live challenge", async () => {
    isAdminPlayer.mockReturnValue(true);
    expect(renderToStaticMarkup(await ClassicChallengePage(params("c1")))).not.toContain("Hidden from contestants");
  });

  it("is still a 404 for a contestant", async () => {
    isAdminPlayer.mockReturnValue(false);
    listChallenges.mockResolvedValue([{ ...record, enabled: false }]);
    await expect(ClassicChallengePage(params("c1"))).rejects.toMatchObject({ digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
  });
});
