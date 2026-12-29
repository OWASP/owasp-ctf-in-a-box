// Projector board theme (#665). Dependency-free leaf, importable from the
// admin store, the Event tab and the display board alike.
//
// The contestant UI is dark only (DESIGN_SYSTEM.md). This is a display-only
// exception: an organizer can switch the leaderboard's projector surface
// (/leaderboard?display=1) to a high-contrast light variant for a bright
// room. Nothing else reads it.

export type DisplayTheme = "dark" | "light";

export const DISPLAY_THEMES: readonly DisplayTheme[] = ["dark", "light"];

export const DEFAULT_DISPLAY_THEME: DisplayTheme = "dark";

export function isDisplayTheme(value: unknown): value is DisplayTheme {
  return typeof value === "string" && (DISPLAY_THEMES as readonly string[]).includes(value);
}

/** The light variant's colours, as the literal Tailwind classes the board
 *  renders (literal so Tailwind's scanner sees them). The contrast test
 *  reads the hex out of each class, so what is pinned to WCAG AA is exactly
 *  what is drawn. Every foreground sits on `canvas`.
 *
 *  Ratios on #ffffff: text #18181b 17.7, quiet #52525b 7.7, solved #15803d
 *  5.0, link #1d4ed8 6.7; podium (large text, 3:1) gold #a16207 4.9, silver
 *  #71717a 4.8, teal #0f766e 5.5. */
export const LIGHT_DISPLAY = {
  canvas: "bg-[#ffffff]",
  text: "text-[#18181b]",
  quiet: "text-[#52525b]",
  solved: "text-[#15803d]",
  link: "text-[#1d4ed8]",
  /** The hairline between recent-solve rows. Decorative, so not held to a
   *  text ratio. */
  rule: "border-black/10",
  podium: { 1: "#a16207", 2: "#71717a", 3: "#0f766e" } as Record<number, string>,
  rankDefault: "#52525b",
  /** Sponsor logos are black silhouettes on the white canvas: the dark
   *  board's `brightness-0 invert` without the invert. */
  logoFilter: "brightness-0",
  /** The event logo is drawn in its own colours, and the upload guidance
   *  recommends artwork for a dark background, so on white it sits on a
   *  dark plate (the dark board's canvas) rather than vanishing. */
  logoPlate: "rounded-md bg-[#1a1a2e] p-[0.6vh]",
} as const;

/** The Event tab's select options, in display order. */
export const DISPLAY_THEME_OPTIONS: readonly { value: DisplayTheme; label: string }[] = [
  { value: "dark", label: "Dark (default)" },
  { value: "light", label: "High-contrast light" },
];

/** The settings patch the Event tab's select sends for a pick — pure, so
 *  the dispatch is tested without a DOM. */
export function displayThemePatch(next: DisplayTheme): { displayTheme: DisplayTheme } {
  return { displayTheme: next };
}
