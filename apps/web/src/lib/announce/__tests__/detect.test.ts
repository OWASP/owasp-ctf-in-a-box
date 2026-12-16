// Announce observation helpers (#590). Pure — no mocks.

import { describe, expect, it } from "vitest";
import {
  announcedLifecyclePause,
  challengeField,
  decodeLifecycleState,
  encodeLifecycleState,
  encodeReleaseNext,
  formatTimeLeft,
  lifecycleEdges,
  lifecycleSnapshotFrom,
  markCrossed,
  markKey,
  releaseField,
  releaseIdle,
  releaseSchedule,
  type LifecycleSnapshot,
} from "@/lib/announce/detect";

const snap = (over: Partial<LifecycleSnapshot> = {}): LifecycleSnapshot => ({
  launched: false,
  paused: false,
  closed: false,
  announced: false,
  ...over,
});

/** The stored state a tick would produce: the snapshot derived from settings,
 *  with `announced` carried from the previous STORED state. */
const advance = (
  prev: LifecycleSnapshot | null,
  settings: { scoringStartsAt: string | null; scoringEndsAt: string | null; paused: boolean },
  nowMs: number,
): LifecycleSnapshot => {
  const derived = lifecycleSnapshotFrom(settings, nowMs);
  return { ...derived, announced: announcedLifecyclePause(prev, derived) };
};

describe("lifecycle pack", () => {
  it("round-trips and rejects unknown shapes", () => {
    const s = snap({ launched: true, paused: true, closed: true, announced: true });
    expect(decodeLifecycleState(encodeLifecycleState(s))).toEqual(s);
    expect(decodeLifecycleState("v2|L1")).toBeNull();
    expect(decodeLifecycleState("v2|L1P1R1A0")).toBeNull();
    // The pre-announced three-flag pack: unknown now, so it seeds silently
    // rather than being misparsed as a pause.
    expect(decodeLifecycleState("v1|L1P1C1")).toBeNull();
    expect(decodeLifecycleState("v1|L1P1")).toBeNull();
    expect(decodeLifecycleState(null)).toBeNull();
  });
});

describe("lifecycleEdges", () => {
  it("announces launch once, from the pre-launch baseline", () => {
    const edges = lifecycleEdges(null, snap({ launched: true }));
    expect(edges.map((e) => e.kind)).toEqual(["launch"]);
  });

  it("never announces a phantom resume at launch (pre-launch reads paused)", () => {
    // Pre-launch: launched=false. lifecycleSnapshotFrom gives paused=false
    // pre-launch, but even a hand-built paused=true baseline must not pair
    // with launch into a resume.
    const edges = lifecycleEdges(snap({ launched: false, paused: true }), snap({ launched: true, paused: false }));
    expect(edges.map((e) => e.kind)).toEqual(["launch"]);
  });

  it("announces pause and resume edges only while live", () => {
    const live = snap({ launched: true });
    expect(lifecycleEdges(live, snap({ launched: true, paused: true, announced: true })).map((e) => e.kind)).toEqual(["pause"]);
    expect(
      lifecycleEdges(snap({ launched: true, paused: true, announced: true }), snap({ launched: true, paused: false })).map((e) => e.kind),
    ).toEqual(["resume"]);
  });

  it("never announces a lone resume for a pause that was never announced", () => {
    // A pause born while closed carries `announced:false`, so lifting it —
    // even after the window reopens — must not post "Scoring resumed" with
    // no pause before it.
    expect(
      lifecycleEdges(snap({ launched: true, paused: true, announced: false }), snap({ launched: true, paused: false })).map((e) => e.kind),
    ).toEqual([]);
  });

  it("the window closing is a close, never a pause, and nothing resumes out of closed", () => {
    // Live and unpaused, then the end passes: the snapshot flips to closed
    // — announcing "paused … until it resumes" here would promise a resume
    // that can never come.
    expect(lifecycleEdges(snap({ launched: true }), snap({ launched: true, closed: true })).map((e) => e.kind)).toEqual(["close"]);
    // Live and MANUALLY paused when the end passes: still only the close — the
    // close must not read as the resume of that pause, and the paused bit is
    // preserved across the close.
    expect(
      lifecycleEdges(
        snap({ launched: true, paused: true, announced: true }),
        snap({ launched: true, paused: true, closed: true, announced: true }),
      ).map((e) => e.kind),
    ).toEqual(["close"]);
    // An admin extending the window after the close must not announce a
    // phantom resume either.
    expect(
      lifecycleEdges(snap({ launched: true, closed: true }), snap({ launched: true })).map((e) => e.kind),
    ).toEqual([]);
  });

  it("does not re-announce a freeze when an extended window reopens while still frozen", () => {
    // freeze → window closed: the paused bit is preserved across the close,
    // so the close is the only edge either way.
    const frozen = snap({ launched: true, paused: true, announced: true });
    const closed = snap({ launched: true, paused: true, closed: true, announced: true });
    expect(lifecycleEdges(frozen, closed).map((e) => e.kind)).toEqual(["close"]);
    // window extended while STILL frozen: reopening is the same pause, so
    // the reopen must not announce it a second time.
    expect(lifecycleEdges(closed, frozen).map((e) => e.kind)).toEqual([]);
    // Unfreezing after the extension is still the one resume of that pause.
    expect(lifecycleEdges(frozen, snap({ launched: true })).map((e) => e.kind)).toEqual(["resume"]);
  });

  it("close → freeze → extend → unfreeze announces neither a pause nor a resume (#590)", () => {
    // The edge case the old `!before.closed` guard left open: the freeze
    // happens while the window is already closed, so no pause was announced
    // (next.closed suppresses it). The pause bit survives the close and the
    // extension, but because it was never announced, lifting it posts
    // nothing instead of a lone "Scoring resumed".
    const base = { scoringStartsAt: "2026-01-01T00:00:00Z", scoringEndsAt: "2026-01-02T00:00:00Z", paused: false };
    const live = advance(null, base, Date.parse("2026-01-01T12:00:00Z"));
    const closed = advance(live, base, Date.parse("2026-01-03T00:00:00Z"));
    const frozen = advance(closed, { ...base, paused: true }, Date.parse("2026-01-03T00:00:00Z"));
    const extended = advance(frozen, { ...base, paused: true }, Date.parse("2026-01-01T12:00:00Z"));
    const unfrozen = advance(extended, base, Date.parse("2026-01-01T12:00:00Z"));
    expect([closed, frozen, extended, unfrozen].map((s) => [s.paused, s.closed, s.announced])).toEqual([
      [false, true, false],
      [true, true, false],
      [true, false, false],
      [false, false, false],
    ]);
    expect(lifecycleEdges(live, closed).map((e) => e.kind)).toEqual(["close"]);
    expect(lifecycleEdges(closed, frozen).map((e) => e.kind)).toEqual([]);
    expect(lifecycleEdges(frozen, extended).map((e) => e.kind)).toEqual([]);
    expect(lifecycleEdges(extended, unfrozen).map((e) => e.kind)).toEqual([]);
  });

  it("launching while already paused announces launch then pause, and resumes once (#590)", () => {
    // A manual freeze set before the start: the pre-launch snapshot carries
    // the real paused bit but nothing was announced, so the launch is the
    // first moment the hold can be announced. The pause edge must still fire
    // even though the paused bit was already set pre-launch.
    const base = { scoringStartsAt: "2026-01-01T00:00:00Z", scoringEndsAt: "2026-01-02T00:00:00Z", paused: true };
    const pre = advance(null, base, Date.parse("2025-12-31T12:00:00Z"));
    const launched = advance(pre, base, Date.parse("2026-01-01T12:00:00Z"));
    expect([pre.launched, pre.paused, pre.announced]).toEqual([false, true, false]);
    expect([launched.launched, launched.paused, launched.announced]).toEqual([true, true, true]);
    expect(lifecycleEdges(pre, launched).map((e) => e.kind)).toEqual(["launch", "pause"]);
    // A second tick on the same state is not another edge.
    expect(lifecycleEdges(launched, launched).map((e) => e.kind)).toEqual([]);

    const unpaused = advance(launched, { ...base, paused: false }, Date.parse("2026-01-01T12:00:00Z"));
    expect([unpaused.paused, unpaused.announced]).toEqual([false, false]);
    expect(lifecycleEdges(launched, unpaused).map((e) => e.kind)).toEqual(["resume"]);
  });

  it("a launch past the end announces launch and close, never a pause while closed (#590)", () => {
    const base = { scoringStartsAt: "2026-01-01T00:00:00Z", scoringEndsAt: "2026-01-02T00:00:00Z", paused: true };
    const pre = advance(null, base, Date.parse("2025-12-31T12:00:00Z"));
    const past = advance(pre, base, Date.parse("2026-01-03T00:00:00Z"));
    expect([past.launched, past.closed, past.paused, past.announced]).toEqual([true, true, true, false]);
    expect(lifecycleEdges(pre, past).map((e) => e.kind)).toEqual(["launch", "close"]);
  });

  it("an announced freeze still resumes after a close and a window extension (#590)", () => {
    // The contrast case: the freeze happened while LIVE and was announced, so
    // the same close/extend/unfreeze path must still post exactly one resume.
    const base = { scoringStartsAt: "2026-01-01T00:00:00Z", scoringEndsAt: "2026-01-02T00:00:00Z", paused: false };
    const live = advance(null, base, Date.parse("2026-01-01T12:00:00Z"));
    const frozen = advance(live, { ...base, paused: true }, Date.parse("2026-01-01T12:00:00Z"));
    const closed = advance(frozen, { ...base, paused: true }, Date.parse("2026-01-03T00:00:00Z"));
    const extended = advance(closed, { ...base, paused: true }, Date.parse("2026-01-01T12:00:00Z"));
    const unfrozen = advance(extended, base, Date.parse("2026-01-01T12:00:00Z"));
    expect(lifecycleEdges(live, frozen).map((e) => e.kind)).toEqual(["pause"]);
    expect(lifecycleEdges(frozen, closed).map((e) => e.kind)).toEqual(["close"]);
    expect(lifecycleEdges(closed, extended).map((e) => e.kind)).toEqual([]);
    expect(lifecycleEdges(extended, unfrozen).map((e) => e.kind)).toEqual(["resume"]);
  });

  it("keeps an announced pause through a close-time unfreeze and resumes once on reopening (#590)", () => {
    // freeze → close → unfreeze → extend: the unfreeze lands while the window
    // is still closed, so the resume cannot post yet. The announced bit must
    // survive that transition; otherwise the reopen loses the resume entirely.
    const base = { scoringStartsAt: "2026-01-01T00:00:00Z", scoringEndsAt: "2026-01-02T00:00:00Z", paused: false };
    const live = advance(null, base, Date.parse("2026-01-01T12:00:00Z"));
    const frozen = advance(live, { ...base, paused: true }, Date.parse("2026-01-01T12:00:00Z"));
    const closed = advance(frozen, { ...base, paused: true }, Date.parse("2026-01-03T00:00:00Z"));
    const unfrozenClosed = advance(closed, base, Date.parse("2026-01-03T00:00:00Z"));
    const reopened = advance(unfrozenClosed, base, Date.parse("2026-01-01T12:00:00Z"));
    expect([closed, unfrozenClosed, reopened].map((s) => [s.paused, s.closed, s.announced])).toEqual([
      [true, true, true],
      [false, true, true],
      [false, false, false],
    ]);
    expect(lifecycleEdges(live, frozen).map((e) => e.kind)).toEqual(["pause"]);
    expect(lifecycleEdges(frozen, closed).map((e) => e.kind)).toEqual(["close"]);
    expect(lifecycleEdges(closed, unfrozenClosed).map((e) => e.kind)).toEqual([]);
    expect(lifecycleEdges(unfrozenClosed, reopened).map((e) => e.kind)).toEqual(["resume"]);
    expect(lifecycleEdges(reopened, reopened).map((e) => e.kind)).toEqual([]);
  });

  it("keeps an owed resume through a refreeze while closed (#590)", () => {
    // freeze → close → unfreeze → refreeze → extend → unfreeze: the owe made
    // live must survive a second freeze while the window is closed, so the
    // eventual reopen still posts exactly one resume and no extra pause.
    const base = { scoringStartsAt: "2026-01-01T00:00:00Z", scoringEndsAt: "2026-01-02T00:00:00Z", paused: false };
    const extendedBase = { ...base, scoringEndsAt: "2026-01-10T00:00:00Z" };
    const live = advance(null, base, Date.parse("2026-01-01T12:00:00Z"));
    const frozen = advance(live, { ...base, paused: true }, Date.parse("2026-01-01T12:00:00Z"));
    const closed = advance(frozen, { ...base, paused: true }, Date.parse("2026-01-03T00:00:00Z"));
    const unfrozenClosed = advance(closed, base, Date.parse("2026-01-03T00:00:00Z"));
    const refrozen = advance(unfrozenClosed, { ...base, paused: true }, Date.parse("2026-01-04T00:00:00Z"));
    const extended = advance(refrozen, { ...extendedBase, paused: true }, Date.parse("2026-01-04T00:00:00Z"));
    const unfrozen = advance(extended, extendedBase, Date.parse("2026-01-05T00:00:00Z"));
    expect([closed, unfrozenClosed, refrozen, extended, unfrozen].map((s) => [s.paused, s.closed, s.announced])).toEqual([
      [true, true, true],
      [false, true, true],
      [true, true, true],
      [true, false, true],
      [false, false, false],
    ]);
    expect(lifecycleEdges(live, frozen).map((e) => e.kind)).toEqual(["pause"]);
    expect(lifecycleEdges(frozen, closed).map((e) => e.kind)).toEqual(["close"]);
    expect(lifecycleEdges(closed, unfrozenClosed).map((e) => e.kind)).toEqual([]);
    expect(lifecycleEdges(unfrozenClosed, refrozen).map((e) => e.kind)).toEqual([]);
    expect(lifecycleEdges(refrozen, extended).map((e) => e.kind)).toEqual([]);
    expect(lifecycleEdges(extended, unfrozen).map((e) => e.kind)).toEqual(["resume"]);
    expect(lifecycleEdges(unfrozen, unfrozen).map((e) => e.kind)).toEqual([]);
  });
});

describe("lifecycleSnapshotFrom", () => {
  const base = { scoringStartsAt: "2026-01-01T00:00:00Z", scoringEndsAt: "2026-01-02T00:00:00Z", paused: false };
  const t = (s: string) => Date.parse(s);

  it("pre-launch reads launched=false, paused=false", () => {
    expect(lifecycleSnapshotFrom(base, t("2025-12-31T12:00:00Z"))).toEqual(snap());
  });

  it("live reads launched, and a passed end reads CLOSED — not paused", () => {
    expect(lifecycleSnapshotFrom(base, t("2026-01-01T12:00:00Z"))).toEqual(snap({ launched: true }));
    expect(lifecycleSnapshotFrom(base, t("2026-01-03T00:00:00Z"))).toEqual(snap({ launched: true, closed: true }));
  });

  it("a passed end preserves a manual freeze instead of dropping it (#590)", () => {
    // The real paused bit is kept across the close so a later window
    // extension cannot mistake the same freeze for a fresh one; `closed`
    // still wins for milestone gating, which checks it first.
    expect(lifecycleSnapshotFrom({ ...base, paused: true }, t("2026-01-03T00:00:00Z"))).toEqual(
      snap({ launched: true, closed: true, paused: true }),
    );
  });

  it("a manual pause reads paused while live", () => {
    expect(lifecycleSnapshotFrom({ ...base, paused: true }, t("2026-01-01T12:00:00Z"))).toEqual(snap({ launched: true, paused: true }));
  });
});

describe("marks", () => {
  it("keys by close instant AND mark, and bands the crossing", () => {
    const ends = Date.parse("2026-01-02T00:00:00Z");
    expect(markKey(ends, 3_600_000)).toBe(`${ends}:3600000`);
    expect(markCrossed(ends - 3_600_000, ends, 3_600_000)).toBe(true);
    expect(markCrossed(ends - 3_600_001, ends, 3_600_000)).toBe(false);
    expect(markCrossed(ends + 1, ends, 3_600_000)).toBe(false);
  });

  it("formats the remaining-time label", () => {
    expect(formatTimeLeft(Date.parse("2026-01-01T00:00:00Z"), Date.parse("2026-01-01T01:30:00Z"))).toBe("1h 30m");
    expect(formatTimeLeft(Date.parse("2026-01-01T00:00:00Z"), null)).toBeNull();
  });
});

describe("challengeField", () => {
  it("namespaces ledger fields per module", () => {
    expect(challengeField("classic", "web-1")).toBe("classic:web-1");
    expect(challengeField("ai", "web-1")).not.toBe(challengeField("classic", "web-1"));
  });
});

describe("scoring close edge (#906)", () => {
  const base = { scoringStartsAt: "2026-01-01T00:00:00Z", scoringEndsAt: "2026-01-02T00:00:00Z", paused: false };
  const kinds = (prev: LifecycleSnapshot | null, next: LifecycleSnapshot) => lifecycleEdges(prev, next).map((e) => e.kind);

  it("fires once at the scheduled end, not again on the next closed tick", () => {
    const live = advance(null, base, Date.parse("2026-01-01T12:00:00Z"));
    const closed = advance(live, base, Date.parse("2026-01-02T00:00:01Z"));
    expect(kinds(live, closed)).toEqual(["close"]);
    expect(kinds(closed, advance(closed, base, Date.parse("2026-01-02T00:05:00Z")))).toEqual([]);
  });

  it("closes again after the window is extended and passes a second time", () => {
    const live = advance(null, base, Date.parse("2026-01-01T12:00:00Z"));
    const closed = advance(live, base, Date.parse("2026-01-02T00:00:01Z"));
    const extendedSettings = { ...base, scoringEndsAt: "2026-01-02T06:00:00Z" };
    const reopened = advance(closed, extendedSettings, Date.parse("2026-01-02T01:00:00Z"));
    expect(kinds(closed, reopened)).toEqual([]);
    const closedAgain = advance(reopened, extendedSettings, Date.parse("2026-01-02T06:00:01Z"));
    expect(kinds(reopened, closedAgain)).toEqual(["close"]);
  });

  it("never reports a manual freeze as a close", () => {
    const live = advance(null, base, Date.parse("2026-01-01T12:00:00Z"));
    const frozen = advance(live, { ...base, paused: true }, Date.parse("2026-01-01T13:00:00Z"));
    expect(frozen.closed).toBe(false);
    expect(kinds(live, frozen)).toEqual(["pause"]);
  });

  it("does not close an event that never launched", () => {
    expect(kinds(snap(), snap({ closed: true }))).toEqual([]);
  });

  it("reads a pack stored by a box that was already closed before the upgrade as no new edge", () => {
    // The v2 pack is unchanged, so a box upgraded mid-event (after its close)
    // decodes its stored state as closed and posts nothing on the next tick.
    const stored = "v2|L1P0C1A0";
    const prev = decodeLifecycleState(stored);
    expect(prev).toEqual(snap({ launched: true, closed: true }));
    const next = advance(prev, base, Date.parse("2026-01-03T00:00:00Z"));
    expect(encodeLifecycleState(next)).toBe(stored);
    expect(kinds(prev, next)).toEqual([]);
    // And one stored while still live closes exactly once.
    const live = decodeLifecycleState("v2|L1P0C0A0");
    expect(kinds(live, next)).toEqual(["close"]);
  });
});

describe("scheduled releases (#906)", () => {
  const now = Date.parse("2026-12-20T10:00:00Z");
  const rec = (id: string, over: { enabled?: boolean; releaseAt?: string | null } = {}) => ({ id, ...over });

  it("keys a claim by challenge and release instant, so moving releaseAt re-arms it", () => {
    expect(releaseField("web-1", now)).toBe(`web-1:${now}`);
    expect(releaseField("web-1", now + 60_000)).not.toBe(releaseField("web-1", now));
  });

  it("lists released scheduled challenges, never live or hidden ones, and finds the next instant", () => {
    const { due, nextAtMs } = releaseSchedule(
      [
        rec("live"),
        // Enabled wins over a release instant (classic-release.ts): it was
        // never scheduled, so it is never "released".
        rec("live-with-time", { releaseAt: "2026-12-20T09:00:00.000Z" }),
        rec("hidden", { enabled: false }),
        rec("at-now", { enabled: false, releaseAt: "2026-12-20T10:00:00.000Z" }),
        rec("earlier", { enabled: false, releaseAt: "2026-12-20T09:00:00.000Z" }),
        rec("later", { enabled: false, releaseAt: "2026-12-20T12:00:00.000Z" }),
        rec("soon", { enabled: false, releaseAt: "2026-12-20T11:00:00.000Z" }),
        rec("garbage", { enabled: false, releaseAt: "not a time" }),
      ],
      now,
    );
    expect(due.map((d) => d.field)).toEqual([releaseField("at-now", now), releaseField("earlier", now - 3_600_000)]);
    expect(nextAtMs).toBe(Date.parse("2026-12-20T11:00:00Z"));
    expect(releaseSchedule([rec("live")], now).nextAtMs).toBeNull();
  });

  it("idles only on a pack written at the current revision whose next release is ahead", () => {
    expect(releaseIdle(encodeReleaseNext(3, now + 1), 3, now)).toBe(true);
    expect(releaseIdle(encodeReleaseNext(3, null), 3, now)).toBe(true);
    expect(releaseIdle(encodeReleaseNext(3, now), 3, now)).toBe(false);
    expect(releaseIdle(encodeReleaseNext(2, now + 1), 3, now)).toBe(false);
    expect(releaseIdle(null, 0, now)).toBe(false);
    expect(releaseIdle("garbage", 0, now)).toBe(false);
  });
});
