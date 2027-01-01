// The leaderboard row and the profile dossier print "non-patched" from this
// one helper. They used to compute it independently, off two different
// denominators, and disagreed for the same contestant.
//
// `challengeTotal` is pure now (issue #386, PR 2): the event's live target
// total is read once by the caller (`getEnabledTotals()` in
// lib/enabled-apps.ts) and passed in as `enabledTotal`, rather than this
// module reading a build-time constant itself. A fixed local stands in for
// that live total here — the point under test is the ARITHMETIC, not what
// this build's catalogue happens to sum to.
import { describe, expect, it } from "vitest";
import { challengeTotal, liveSourceTotal } from "@/lib/leaderboard/non-patched";

const ENABLED_TOTAL = 321;

describe("challengeTotal", () => {
  // The bug: a contestant who has scored nothing has no row at all, so the
  // source reports 0 — and their profile read "0 non-patched / 0 total" on an
  // event with a full catalogue in front of them.
  it("falls back to the event's live target total when the source reports nothing", () => {
    expect(challengeTotal(ENABLED_TOTAL, 0)).toBe(ENABLED_TOTAL);
  });

  it("believes a source that knows about more challenges than the live total", () => {
    expect(challengeTotal(ENABLED_TOTAL, ENABLED_TOTAL + 7)).toBe(ENABLED_TOTAL + 7);
  });

  // Reacts to a smaller live total (a target switched off): the same
  // source, a different event shape.
  it("tracks the live total when it shrinks, not a baked-in one", () => {
    expect(challengeTotal(10, 0)).toBe(10);
  });
});

describe("liveSourceTotal", () => {
  const live = { "juice-shop": true };

  it("adds up only the targets the event runs", () => {
    const apps = [{ app: "juice-shop" as const, total: 38 }, { app: "dvwa" as const, total: 55 }];
    expect(liveSourceTotal({ total: 93, apps }, live)).toBe(38);
  });

  it("keeps the row's own total when the source sends no per-target blocks", () => {
    expect(liveSourceTotal({ total: 12, apps: [] }, live)).toBe(12);
    expect(liveSourceTotal({ total: 12 }, live)).toBe(12);
    expect(liveSourceTotal(null, live)).toBe(0);
  });
});
