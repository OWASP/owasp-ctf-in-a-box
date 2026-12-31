// WCAG 2.x AA for the projector board's light variant (#665): every
// foreground the light board draws, against the canvas it is drawn on.
// 4.5:1 for normal text, 3:1 for large text (ranks and points are 4.2vh bold).
//
// The colours are read OUT of the class strings the board renders
// (LIGHT_DISPLAY), not restated here, so changing a colour in the palette
// re-runs this check on the new value.

import { describe, expect, it } from "vitest";
import { LIGHT_DISPLAY } from "@/lib/display-theme";

const AA_NORMAL = 4.5;
const AA_LARGE = 3;

/** The #rrggbb inside a Tailwind arbitrary-value class like `text-[#18181b]`. */
function hexOf(cls: string): string {
  const m = cls.match(/\[(#[0-9a-fA-F]{6})\]/);
  if (!m) throw new Error(`no #rrggbb in class ${JSON.stringify(cls)}`);
  return m[1].toLowerCase();
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const canvas = hexOf(LIGHT_DISPLAY.canvas);

describe("contrast helper", () => {
  // Without these a broken formula could pass every check below.
  it("matches the known extremes and a known mid value", () => {
    expect(contrast("#000000", "#ffffff")).toBeCloseTo(21, 5);
    expect(contrast("#ffffff", "#ffffff")).toBeCloseTo(1, 5);
    expect(contrast("#767676", "#ffffff")).toBeGreaterThan(4.5); // the classic AA-passing grey
    expect(contrast("#777777", "#ffffff")).toBeLessThan(4.5); // and the first grey that fails
  });

  it("flags the dark board's colours as failing on white (why the light variant has its own)", () => {
    expect(contrast("#d4a017", "#ffffff")).toBeLessThan(AA_LARGE);
    expect(contrast("#a1a1aa", "#ffffff")).toBeLessThan(AA_LARGE);
    expect(contrast("#14b8a6", "#ffffff")).toBeLessThan(AA_LARGE);
    expect(contrast("#22c55e", "#ffffff")).toBeLessThan(AA_NORMAL);
    expect(contrast("#8f8f9b", "#ffffff")).toBeLessThan(AA_NORMAL);
  });
});

describe("light projector board — WCAG AA on the canvas", () => {
  it("has a white canvas", () => {
    expect(canvas).toBe("#ffffff");
  });

  // Title, team/player names, clock, QR caption: normal-size text at least;
  // points are large text but share this class, so they clear the stricter bar.
  it.each([
    ["text (title, names, points, clock, QR caption)", LIGHT_DISPLAY.text],
    ["quiet (phase label, footer, sponsor name fallback)", LIGHT_DISPLAY.quiet],
    ["solved count", LIGHT_DISPLAY.solved],
    ["exit link", LIGHT_DISPLAY.link],
  ])("%s is at least 4.5:1", (_label, cls) => {
    expect(contrast(hexOf(cls), canvas)).toBeGreaterThanOrEqual(AA_NORMAL);
  });

  it.each([1, 2, 3])("podium rank %i (large text) is at least 3:1", (rank) => {
    expect(contrast(LIGHT_DISPLAY.podium[rank].toLowerCase(), canvas)).toBeGreaterThanOrEqual(AA_LARGE);
  });

  it("rank 4+ (large text) is at least 3:1", () => {
    expect(contrast(LIGHT_DISPLAY.rankDefault.toLowerCase(), canvas)).toBeGreaterThanOrEqual(AA_LARGE);
  });

  it("the podium ranks stay distinguishable from each other and from the default", () => {
    const colours = [1, 2, 3].map((r) => LIGHT_DISPLAY.podium[r].toLowerCase());
    colours.push(LIGHT_DISPLAY.rankDefault.toLowerCase());
    expect(new Set(colours).size).toBe(4);
  });
});
