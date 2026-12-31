// Projector-board theme (#665): the organizer's `displayTheme` switches the
// display board between the kit's dark look (default, unchanged) and a
// high-contrast light variant for a bright room. Sibling of
// display-board.size.test.tsx; static render, like it.

import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ usePathname: () => "/", useRouter: () => ({ refresh: () => {} }) }));

const { default: DisplayBoard } = await import("@/components/display-board");
const { LIGHT_DISPLAY } = await import("@/lib/display-theme");

const rows = [
  { key: "a", rank: 1, name: "Alpha", points: 1200, solved: 7 },
  { key: "b", rank: 2, name: "Bravo", points: 900, solved: 5 },
  { key: "c", rank: 3, name: "Charlie", points: 800, solved: 4 },
  { key: "d", rank: 4, name: "Delta", points: 700, solved: 3 },
];

const sponsors = [
  { key: "png", name: "Pngco", logoSrc: "/api/sponsors/logo/png", w: 40, h: 40, logoType: "image/png" as const },
  { key: "jpg", name: "Jpgco", logoSrc: "/api/sponsors/logo/jpg", w: 40, h: 40, logoType: "image/jpeg" as const },
  { key: "txt", name: "Textco", logoSrc: null },
];

const recentSolves = [
  { team: "Red Team", title: "Robots Only", module: "classic" as const, points: 50, at: "2026-08-24T10:00:00.000Z" },
];

function render(displayTheme?: "dark" | "light", solves: typeof recentSolves = []) {
  return renderToStaticMarkup(
    <DisplayBoard
      rows={rows}
      eventName="Fixture CTF"
      phaseLabel="live"
      eventLogo={{ src: "/api/event/logo?v=0123456789abcdef", w: 100, h: 100 }}
      sponsors={sponsors}
      qr={{ size: 21, path: "M0 0h1v1H0z", url: "https://ctf.example.org" }}
      displayTheme={displayTheme}
      recentSolves={solves}
    />,
  );
}

/** The <img> for one sponsor, by its logo route. */
const logo = (html: string, id: string) => html.match(new RegExp(`<img[^>]*src="/api/sponsors/logo/${id}"[^>]*>`))?.[0] ?? "";

describe("DisplayBoard — light theme", () => {
  const html = render("light");

  it("paints the white canvas and not the dark one", () => {
    const root = html.match(/<div class="fixed inset-0[^"]*"/)?.[0] ?? "";
    expect(root).toContain(LIGHT_DISPLAY.canvas);
    expect(root).not.toContain("bg-[#1a1a2e]"); // the event logo's plate may carry it; the canvas may not
  });

  it("uses the near-black text class for the title, names, points and clock", () => {
    // title + 4 names + 4 points + clock + QR caption: exact, so one element
    // losing its colour class fails.
    expect(html.split(LIGHT_DISPLAY.text).length - 1).toBe(11);
    expect(html).not.toContain("text-white");
  });

  it("draws the quiet, solved and link colours for the light ground", () => {
    expect(html).toContain(LIGHT_DISPLAY.quiet); // phase label, footer
    expect(html).toContain(LIGHT_DISPLAY.solved);
    expect(html).toContain(LIGHT_DISPLAY.link); // exit
    expect(html).not.toContain("ds-link");
    expect(html).not.toContain("text-[#22c55e]");
    expect(html).not.toContain("text-[#8f8f9b]");
    expect(html).not.toContain("text-muted");
  });

  it("uses the darker podium accents, not the dark board's", () => {
    for (const rank of [1, 2, 3]) expect(html).toContain(`color:${LIGHT_DISPLAY.podium[rank]}`);
    expect(html).toContain(`color:${LIGHT_DISPLAY.rankDefault}`); // rank 4
    for (const dark of ["#d4a017", "#a1a1aa", "#14b8a6"]) expect(html).not.toContain(`color:${dark}`);
  });

  // Logos are shown as silhouettes (organizers upload white-on-transparent
  // marks expecting that). On white the invert would make them vanish, so the
  // light board keeps the treatment and drops only the invert.
  it("renders PNG/WebP logos as black silhouettes: brightness-0 and no invert", () => {
    const img = logo(html, "png");
    expect(img).toMatch(/class="[^"]*\bbrightness-0\b/);
    expect(img).not.toMatch(/\binvert\b/);
  });

  it("keeps the JPEG handling: no filter at all", () => {
    const img = logo(html, "jpg");
    expect(img).not.toBe("");
    expect(img).not.toMatch(/brightness-0|invert/);
  });

  // opacity-70 over #52525b text on white composites to ~3.6:1, under AA.
  it("draws the sponsor credit row at full opacity", () => {
    expect(html).not.toContain("opacity-70");
  });

  // The uploaded event logo is drawn as-is, and the upload guidance recommends
  // artwork for a dark background, so a white-on-transparent logo would vanish
  // on the white canvas. The light board sits it on a dark plate.
  it("backs the event logo with a dark plate", () => {
    const img = html.match(/<img[^>]*src="\/api\/event\/logo[^"]*"[^>]*>/)?.[0] ?? "";
    expect(img).not.toBe("");
    expect(img).toContain(LIGHT_DISPLAY.logoPlate);
  });

  it("keeps the QR card as it was (dark modules on white)", () => {
    expect(html).toContain('fill="#1a1a2e"');
    expect(html).toContain("bg-white");
  });
});

/** The recent-solves feed's markup. */
const feed = (html: string) => html.match(/<section[^>]*aria-label="Recent solves"[\s\S]*?<\/section>/)?.[0] ?? "";

describe("DisplayBoard — recent-solves feed", () => {
  it("draws every part of the feed in the light palette", () => {
    const section = feed(render("light", recentSolves));
    expect(section).toContain("Robots Only");
    // No dark-board colour survives: white team names would be invisible.
    expect(section).not.toMatch(/text-white|text-\[#(8f8f9b|a1a1aa|d4d4d8|22c55e)\]|border-white/);
    // Team and title; heading, "live", time, "solved" and module; points; row rule.
    expect(section.split(LIGHT_DISPLAY.text).length - 1).toBe(2);
    expect(section.split(LIGHT_DISPLAY.quiet).length - 1).toBe(5);
    expect(section.split(LIGHT_DISPLAY.solved).length - 1).toBe(1);
    expect(section).toContain(LIGHT_DISPLAY.rule);
  });

  it("keeps the dark feed's own colours", () => {
    const section = feed(render("dark", recentSolves));
    for (const cls of ["text-[#a1a1aa]", "text-[#8f8f9b]", "text-[#d4d4d8]", "text-[#22c55e]", "text-white", "border-white/[0.06]"]) {
      expect(section).toContain(cls);
    }
  });
});

describe("DisplayBoard — dark theme is unchanged", () => {
  it("renders identically whether displayTheme is unset or \"dark\"", () => {
    expect(render("dark")).toBe(render(undefined));
  });

  const html = render(undefined);

  it("keeps the dark canvas and none of the light palette", () => {
    expect(html).toContain("bg-[#1a1a2e]");
    expect(html).not.toContain(LIGHT_DISPLAY.canvas);
    expect(html).not.toContain(LIGHT_DISPLAY.text);
    expect(html).not.toContain(LIGHT_DISPLAY.link);
  });

  it("keeps the white-silhouette logo treatment (brightness-0 invert)", () => {
    expect(logo(html, "png")).toMatch(/class="[^"]*\bbrightness-0 invert\b/);
    expect(logo(html, "jpg")).not.toMatch(/brightness-0|invert/);
  });

  it("draws the event logo bare, with no plate", () => {
    const img = html.match(/<img[^>]*src="\/api\/event\/logo[^"]*"[^>]*>/)?.[0] ?? "";
    expect(img).not.toBe("");
    expect(img).toContain('class="h-[6vh] w-auto max-w-[20vw] object-contain"');
    expect(img).not.toContain(LIGHT_DISPLAY.logoPlate);
  });

  it("keeps the dimmed sponsor credit row", () => {
    expect(html).toContain("flex-wrap items-center gap-[1.5vw] opacity-70");
  });

  it("keeps the dark podium accents and the ds-link exit", () => {
    for (const dark of ["#d4a017", "#a1a1aa", "#14b8a6"]) expect(html).toContain(`color:${dark}`);
    expect(html).toContain("ds-link");
    expect(html).toContain("text-white");
  });
});
