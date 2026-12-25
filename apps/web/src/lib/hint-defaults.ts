/**
 * Hint policy defaults that BOTH the server and the admin UI need.
 *
 * `hint-store.ts` is `server-only`, so a Client Component cannot import from
 * it. The admin toggle has to render the same default the server resolves, or
 * it misreports the effective state — which is exactly the bug this file
 * exists to prevent: the toggle used to render `?? false` while the server
 * treated absent as ON, so a fresh event showed "off" while hints were live.
 *
 * Deliberately dependency-free: no `server-only`, no Redis, no env reads.
 */

/** Whether hints are on when an organizer has never touched the /admin
 *  toggle. Absent in `ctf:admin:settings` means "no override" — this is what
 *  it falls back to.
 *
 *  This is a hardcoded default, not an env var, on purpose. `/admin`'s toggle
 *  is the switch: it is live, persisted in Redis, and survives restarts,
 *  whereas an env var needs a container recreate to change. `HINT_COST` has
 *  always worked this way; hints-enabled was the odd one out. */
export const HINT_DEFAULT_ENABLED = true;

/** Points deducted per revealed hint. The stored penalty is points (not a
 *  count), so purchases made before a price change keep their old price. */
export const HINT_COST = 10;

/** Largest allowed event-wide or per-hint price. Lives here (not in the
 *  server-only admin store) because the client-safe bundle validator and the
 *  per-hint editor must enforce the same bound as `updateAdminSettings`. */
export const HINT_COST_MAX = 100000;

/** Solves required on a target before its hints can be bought. 0 disables the
 *  gate. */
export const HINT_MIN_SOLVES = 1;

/** Minutes after `scoringStartsAt` before ANY hint may be bought. 0 = no time
 *  phase. */
export const HINT_UNLOCK_AFTER_MIN = 0;

/* The hint price in contestant-facing copy. A price of 0 is a valid setting
 * that makes hints free, so no label may quote "−0 pts" or "spend 0 points";
 * and a price of 1 is singular. Every hint label reads its wording here. */

/** Compact, for a button or chip: "free", "−1 pt", "−10 pts". */
export function hintPriceTag(cost: number): string {
  if (cost === 0) return "free";
  return `−${cost} ${cost === 1 ? "pt" : "pts"}`;
}

/** The balance after a purchase: "1 pt left", "1,250 pts left". Grouped the
 *  way the leaderboard and profile print a score, so the same figure does not
 *  read "1250" here and "1,250" there. */
export function hintBalanceTag(balance: number): string {
  return `${balance.toLocaleString("en-US")} ${balance === 1 ? "pt" : "pts"} left`;
}

/** In a sentence: "free", "1 point", "10 points". */
export function hintPricePhrase(cost: number): string {
  if (cost === 0) return "free";
  return `${cost} ${cost === 1 ? "point" : "points"}`;
}

/** The confirm step's announcement. */
export function hintConfirmCopy(cost: number): string {
  return cost === 0 ? "Confirm: reveal this free hint." : `Confirm: spend ${hintPricePhrase(cost)} on this hint.`;
}

/** The reason a purchase was refused because the price changed under it:
 *  nothing was charged, and the contestant confirms again at `cost`. */
export function hintRepricedCopy(cost: number): string {
  return cost === 0
    ? "This hint is now free. Confirm again to reveal it."
    : `This hint now costs ${hintPricePhrase(cost)}. Confirm again to buy it at the new price.`;
}
