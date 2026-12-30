// One definition of "non-patched" and of the challenge denominator, shared by
// the public leaderboard row and the profile dossier.
//
// The two pages used to compute this independently — same expression
// (`total - patched`), different `total` — so the same contestant could read
// `311 non-patched` on the board and `320 non-patched / 321 total` on their
// own profile, and a contestant with nothing scored yet read `0 non-patched /
// 0 total` on a 321-challenge event. Both call in here now; changing the rule
// means changing it once.

import type { AppId } from "@/lib/apps";

/** How many secure-development challenges this event ships — the denominator.
 *  Read from the LIVE target list at request time (issue #386, PR 2 —
 *  `lib/enabled-apps.ts`'s `getEnabledTotals()`), so `enabledTotal` is a fixed
 *  property of the event as it is running RIGHT NOW, not of what the
 *  contestant has done. Kept pure and parameterised rather than reading the
 *  total itself: the caller already pays for one settings read per request
 *  (`getEnabledTotals()` is `cache()`-wrapped), and a pure function is what
 *  every existing test here fixtures directly.
 *
 *  That distinction is the whole point: a scored-results count reads as `0 of
 *  0` on a fresh account and GROWS as the contestant attempts more, which is
 *  the opposite of what a denominator does.
 *
 *  `sourceTotal` — what the active leaderboard source reported for the targets
 *  this event runs (`liveSourceTotal`) — is the floor, not the value: a source
 *  that knows about more challenges than the enabled target list (a newer
 *  rubric behind an older app build) is believed rather than clamped. */
export function challengeTotal(enabledTotal: number, sourceTotal: number): number {
  return Math.max(enabledTotal, sourceTotal);
}

/** A row's reported challenge count, over the targets this event runs.
 *
 *  The scorer reports every target in its rubric on every row, whichever ones
 *  the event runs, so the row's own `total` is the whole rubric: 321 on an
 *  event that runs only Juice Shop's 38. A source with no per-target blocks
 *  has nothing to narrow, and its `total` stands. */
export function liveSourceTotal(
  row: { total?: number; apps?: readonly { app: AppId; total: number }[] } | null,
  enabledAppsById: Partial<Record<AppId, unknown>>,
): number {
  if (!row?.apps?.length) return row?.total ?? 0;
  return row.apps.reduce((sum, a) => (enabledAppsById[a.app] ? sum + a.total : sum), 0);
}
