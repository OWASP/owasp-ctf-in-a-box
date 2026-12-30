// The six vulnerable-app targets contestants patch. The catalogue here is
// static — which of the six an event actually runs lives in
// lib/enabled-apps.ts, not here. challengeCount/maxPoints/stars are a static
// FALLBACK — the challenges page prefers the live counts from
// `${LEADERBOARD_API_URL}/challenges` (see lib/challenges.ts) and only shows
// these when that fetch fails. They are pinned to the vendored rubric's
// catalogues by lib/__tests__/apps-catalogue.test.ts; regenerate them after any
// `scripts/vendor-rubric.sh` run rather than editing them by hand.

export type AppId =
  | "juice-shop"
  | "dvwa"
  | "webgoat"
  | "securityshepherd"
  | "vulnerableapp"
  | "vampi";

export type AppMeta = {
  id: AppId;
  name: string;
  blurb: string;
  /** Accent token used for chips, rings, and hover glows. */
  accent: string;
  /** Single-path SVG (24x24, stroke) rendered in the app chip. */
  icon: string;
  challengeCount: number;
  maxPoints: number;
  /** Difficulty range in stars (points per challenge). */
  stars: [min: number, max: number];
};

// Byte-identical to the kit's REPO_NAMES (sync/src/config.js) — same targets,
// same casing, so a fork link always points at the repo the kit actually
// created under the event's org.
const REPO_NAMES: Record<AppId, string> = {
  "juice-shop": "juice-shop",
  dvwa: "DVWA",
  webgoat: "WebGoat",
  securityshepherd: "SecurityShepherd",
  vulnerableapp: "VulnerableApp",
  vampi: "VAmPI",
};

/**
 * Fork link for a target under an arbitrary org. `null` for an empty org
 * rather than a broken `https://github.com//DVWA` link — callers render
 * plain text (via `repoName`) in that case instead of a link.
 */
export function forkUrl(org: string, id: AppId): string | null {
  if (!org) return null;
  return `https://github.com/${org}/${REPO_NAMES[id]}`;
}

/** The fork repo's bare name (no org prefix) — what to show when there is no
 *  configured `GITHUB_ORG` and `forkUrl` returns `null`. */
export function repoName(id: AppId): string {
  return REPO_NAMES[id];
}

export const apps: AppMeta[] = [
  {
    id: "juice-shop",
    name: "Juice Shop",
    blurb: "The classic deliberately-insecure web shop. OWASP Web Top 10.",
    accent: "#d4a017",
    icon: "M8 2h8l-1 7H9L8 2ZM9 9h6l1 13H8L9 9Z",
    challengeCount: 38,
    maxPoints: 141,
    stars: [1, 6],
  },
  {
    id: "dvwa",
    name: "DVWA",
    blurb: "Damn Vulnerable Web Application: PHP classics at three security levels.",
    accent: "#e53e3e",
    icon: "M12 2 3 7v6c0 5 4 8 9 9 5-1 9-4 9-9V7l-9-5Z",
    challengeCount: 55,
    maxPoints: 108,
    stars: [1, 3],
  },
  {
    id: "webgoat",
    name: "WebGoat",
    blurb: "OWASP's guided insecure Java app with lesson-driven exploitation and fixes.",
    accent: "#2563eb",
    icon: "M4 8c2-3 6-4 8-4s6 1 8 4l-2 10a6 6 0 0 1-12 0L4 8Z",
    challengeCount: 69,
    maxPoints: 137,
    stars: [1, 3],
  },
  {
    id: "securityshepherd",
    name: "Security Shepherd",
    blurb: "Web and mobile security training platform with layered challenge levels.",
    accent: "#8f8f9b",
    icon: "M12 3 4 9v12h16V9l-8-6ZM9 21v-6h6v6",
    challengeCount: 40,
    maxPoints: 79,
    stars: [1, 3],
  },
  {
    id: "vulnerableapp",
    name: "VulnerableApp",
    blurb: "OWASP's extensible vulnerability playground with the deepest challenge pool.",
    accent: "#22c55e",
    icon: "M12 2v4M12 18v4M2 12h4M18 12h4M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8Z",
    challengeCount: 110,
    maxPoints: 187,
    stars: [1, 3],
  },
  {
    id: "vampi",
    name: "VAmPI",
    blurb: "Vulnerable REST API: the OWASP API Security Top 10 track.",
    accent: "#a1a1aa",
    icon: "M4 6h16v12H4zM4 10h16M8 6v12",
    challengeCount: 9,
    maxPoints: 16,
    stars: [1, 3],
  },
];

export const appsById = Object.fromEntries(apps.map((a) => [a.id, a])) as Record<AppId, AppMeta>;

/** Joins app names for prose: "DVWA" / "DVWA and Juice Shop" / "DVWA, Juice Shop, and WebGoat".
 *  The serial comma belongs to three or more names only; two take a bare
 *  "and". */
export function joinAppNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
}

/**
 * Which worked-example variant the how-to-play page should render. The detailed
 * Login Admin / Juice Shop walkthrough names a concrete app, a concrete file
 * (routes/login.ts), and a concrete repo — so it must only render when Juice Shop
 * is actually one of the event's enabled targets. Otherwise the page falls back
 * to a target-agnostic version of the same loop.
 */
export function workedExampleVariant(apps: AppMeta[]): "juice-shop" | "generic" {
  return apps.some((a) => a.id === "juice-shop") ? "juice-shop" : "generic";
}
