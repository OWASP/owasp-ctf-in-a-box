// One item's points as players read them: a Jeopardy tile, a story step, a
// challenge page, a quiz card. No "use client" marker and no imports, like
// solve-labels.ts: the board and story lanes call these on the server, and a
// function exported from a client module cannot be called there.
//
// A challenge may be worth 1 point and up to 100,000, so the noun has a
// singular and the number is grouped the way every score on the site is.

/** Compact, for a chip or badge: "1 pt", "50 pts", "1,500 pts". */
export function pointsTag(points: number): string {
  return `${points.toLocaleString("en-US")} ${points === 1 ? "pt" : "pts"}`;
}

/** In a sentence or an accessible name: "1 point", "1,500 points". */
export function pointsPhrase(points: number): string {
  return `${points.toLocaleString("en-US")} ${points === 1 ? "point" : "points"}`;
}
