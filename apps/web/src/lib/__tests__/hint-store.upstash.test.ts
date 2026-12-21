// Integration tests: exercises the REAL reveal Lua script against a live Redis
// (srh in CI, Upstash or srh locally), because that's where charge-once
// idempotency is actually enforced (atomically). Injects a run-unique field
// into hints:juice-shop, a run-unique solve into ctf:solves:juice-shop and
// uses a run-unique login; everything is cleaned up before and after.
//
// The reveal path reads the organizer's runtime settings (ctf:admin:settings,
// via resolveHintConfig/hintGate) before it ever reaches the script: hints
// on/off, the price, the anti-burner gate (solves on the target before its
// hints can be bought) and the unlock-after phase. This suite writes those
// four explicitly, through the store's own updateAdminSettings, so it pins
// what the reveal does under a KNOWN policy rather than whatever the previous
// run (or the admin-store suite, which writes hintCost 25) left behind — and
// then EARNS its way through the gate by seeding a solve, so the gate is
// exercised, not switched off. That is what rotted the previous version of
// this suite (#235): it seeded no solve and no settings, and every reveal was
// refused by the default one-solve gate.
//
// Gating comes from live-redis.ts: skipped without the env, a FAILURE when
// CTF_LUA_SUITES_REQUIRED is set. The suite shares ctf:admin:settings with
// the admin-store suite, so the live run is serial (see ci.yml).

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RUN, liveConfigured } from "./live-redis";
import { actor } from "./audit-actor";

vi.mock("server-only", () => ({}));
// The real `isModuleLive` calls `connection()` to stay out of Next's
// build-time prerender, which throws outside a request scope — there is none
// here, this is a direct function call from a test. Stood in for with a
// secure-development-only set: secure-development live, quiz/classic not — see the note by the availability test below for
// why their gates are out of scope here.
vi.mock("@/lib/enabled-modules", () => ({
  isModuleLive: async (id: string) => id === "secure-development",
}));
// The affordability gate (#553) reads the FOLDED leaderboard, which needs a
// scorer and every module's stores — none of which this suite stands up. It
// pins the Lua script and the settings gates, so the balance is stood in for
// with a contestant who can afford anything; hint-balance.test.ts and
// hint-store.test.ts cover the gate itself.
// Hoisted and mutable so the concurrency test below can narrow it to "affords
// exactly one hint" and restore it. The REVISION is not stubbed: the stub
// reads the live `ctf:admin:score-rev` the way the real hintBalance does, so
// the script's stale check runs for real here (the settings write in
// beforeAll bumps it; a frozen "0" would make every reveal `stale`).
const balanceRef = vi.hoisted(() => ({ value: { gross: 1000, spent: 0, net: 1000 } }));
const BALANCE = balanceRef.value;
vi.mock("@/lib/hint-balance", async () => {
  const { currentScoreRevision } = await import("@/lib/leaderboard/fold-cache");
  return { hintBalance: async () => ({ ...balanceRef.value, rev: await currentScoreRevision() }) };
});

const PLAYER = `vt-${RUN}-hints-p1`;
const TARGET = "juice-shop";
const HINT_ID = `vt-${RUN}-challenge`;
const HINT_TEXT = `throwaway hint for test run ${RUN}`;
const HINT_HASH = `hints:${TARGET}`;
const SOLVES_HASH = `ctf:solves:${TARGET}`;
// The scorer's solve row shape: `<author>:<challengeId>`; only the field
// name is read by the gate, so the value is a placeholder.
const SOLVE_FIELD = `${PLAYER}:vt-${RUN}-solved`;
/** Deliberately NOT the baked HINT_COST, and not the 25 the admin-store suite
 *  writes: the assertions below hold only if the organizer's configured price
 *  is what the script actually charges. */
const COST = 15;
const HINT_SETTINGS = ["hintsEnabled", "hintCost", "hintsMinSolves", "hintsUnlockAfterMin"];

describe.skipIf(!liveConfigured)("hint store against a live Redis (throwaway keys)", () => {
  let store: typeof import("@/lib/hint-store");
  let admin: typeof import("@/lib/admin-store");
  let pipeline: (typeof import("@/lib/upstash"))["upstashPipeline"];

  async function cleanup() {
    await pipeline([
      ["HDEL", HINT_HASH, HINT_ID],
      ["HDEL", SOLVES_HASH, SOLVE_FIELD],
      ["HDEL", "ctf:hints:spent", PLAYER],
      ["DEL", `ctf:user:${PLAYER}:hints`],
      ["DEL", `ctf:hints:at:${PLAYER}`],
      ["DEL", `ctf:hints:cost:${PLAYER}`],
    ]);
  }

  beforeAll(async () => {
    store = await import("@/lib/hint-store");
    admin = await import("@/lib/admin-store");
    ({ upstashPipeline: pipeline } = await import("@/lib/upstash"));
    await cleanup();
    await admin.updateAdminSettings(
      { hintsEnabled: true, hintCost: COST, hintsMinSolves: 1, hintsUnlockAfterMin: 0 },
      actor(`vitest-${RUN}`),
    );
    await pipeline([["HSET", HINT_HASH, HINT_ID, HINT_TEXT]]);
  });

  afterAll(async () => {
    await cleanup();
    // Back to "no override" — the neutral state, not the values we chose.
    await pipeline([["HDEL", "ctf:admin:settings", ...HINT_SETTINGS]]);
  });

  it("resolves the seeded policy, not the baked defaults", async () => {
    const config = await store.resolveHintConfig();
    expect(config).toMatchObject({ enabled: true, cost: COST, minSolves: 1, unlockAfterMin: 0 });
  });

  it("refuses a player with no solves on the target and charges nothing", async () => {
    const result = await store.revealHint(PLAYER, TARGET, HINT_ID);
    expect(result).toEqual({
      ok: false,
      forbidden: true,
      error: "Solve 1 challenge on this target before buying its hints (you have 0)",
    });
    const [spent, owned] = await pipeline([
      ["HGET", "ctf:hints:spent", PLAYER],
      ["SCARD", `ctf:user:${PLAYER}:hints`],
    ]);
    expect(spent.result).toBeNull();
    expect(owned.result).toBe(0);
  });

  // #464 admin preview: the SAME script, told to write nothing — the text comes
  // back, nothing is charged or recorded, and the unlock gates do not apply
  // (a preview happens before launch). The next test, which charges, is the
  // anti-vacuous half: the same reveal without dry run DOES write.
  it("a dry-run (preview) reveal returns the text and charges nothing", async () => {
    const result = await store.revealHint(PLAYER, TARGET, HINT_ID, { dryRun: true });
    expect(result).toEqual({ ok: true, hint: HINT_TEXT, alreadyOwned: false, spent: 0, cost: COST, dryRun: true });
    const [spent, owned, at] = await pipeline([
      ["HGET", "ctf:hints:spent", PLAYER],
      ["SCARD", `ctf:user:${PLAYER}:hints`],
      ["HLEN", `ctf:hints:at:${PLAYER}`],
    ]);
    expect(spent.result).toBeNull();
    expect(owned.result).toBe(0);
    expect(at.result).toBe(0);
  });

  it("charges the first reveal once the gate is earned", async () => {
    await pipeline([["HSET", SOLVES_HASH, SOLVE_FIELD, new Date().toISOString()]]);
    const result = await store.revealHint(PLAYER, TARGET, HINT_ID);
    expect(result).toEqual({
      ok: true,
      hint: HINT_TEXT,
      alreadyOwned: false,
      spent: COST,
      cost: COST,
      // The resulting score (#553): the stood-in net less what was charged.
      balance: BALANCE.net - COST,
    });
  });

  it("returns the second reveal for free — spent is unchanged", async () => {
    const result = await store.revealHint(PLAYER, TARGET, HINT_ID);
    expect(result).toEqual({
      ok: true,
      hint: HINT_TEXT,
      alreadyOwned: true,
      spent: COST,
      cost: COST,
      // Owned re-views return before the script's revision check, so no
      // balance is reported.
    });
    const [spent] = await pipeline([["HGET", "ctf:hints:spent", PLAYER]]);
    expect(Number(spent.result)).toBe(COST);
  });

  it("reports the purchase in the viewer state and penalty map", async () => {
    const viewer = await store.getViewerHints(PLAYER);
    expect(viewer.purchased[TARGET]?.[HINT_ID]).toBe(HINT_TEXT);
    expect(viewer.spent).toBe(COST);
    expect(viewer.count).toBe(1);

    const penalties = await store.getHintPenalties();
    expect(penalties.get(PLAYER)).toBe(COST);
  });

  it("refuses to charge for a hint that does not exist", async () => {
    const result = await store.revealHint(PLAYER, TARGET, `vt-${RUN}-no-such-hint`);
    expect(result).toEqual({ ok: false, missing: true, error: "No hint available for this challenge" });
    const [spent] = await pipeline([["HGET", "ctf:hints:spent", PLAYER]]);
    expect(Number(spent.result)).toBe(COST);
  });

  // Not asserted here: that classic hint reads still work. They gate on
  // `isModuleLive`, and this suite runs against a secure-development-only set
  // where classic is off, so a live assertion would only ever exercise
  // the module gate — a skip dressed as a check. Their reads are covered by the
  // mocked suite and by the classic store suites that do enable it.

  // #463: a locked story step's hint is refused INSIDE the reveal script —
  // before any charge — unless a teammate (a solves hash handed in as
  // KEYS[5..]) holds the prerequisite. Run on throwaway keys.
  // #553 review: the gate's balance read and the script's charge are two
  // round-trips, so two parallel reveals could both pass the gate on the same
  // spend and both charge. The script re-checks `gross − spent ≥ cost`
  // atomically before its SADD, so of two simultaneous purchases against a
  // balance that covers ONE, exactly one lands — the other gets the same 403
  // the gate would have given, from the spend the script actually saw.
  it("REVEAL_SCRIPT lets exactly one of two concurrent reveals charge when the balance covers one", async () => {
    const P2 = `vt-${RUN}-hints-p2`;
    const ID_A = `vt-${RUN}-race-a`;
    const ID_B = `vt-${RUN}-race-b`;
    const P2_SOLVE = `${P2}:vt-${RUN}-solved`;
    const prior = balanceRef.value;
    balanceRef.value = { gross: COST, spent: 0, net: COST }; // affords exactly one hint
    try {
      await pipeline([
        ["HSET", HINT_HASH, ID_A, "a"],
        ["HSET", HINT_HASH, ID_B, "b"],
        ["HSET", SOLVES_HASH, P2_SOLVE, new Date().toISOString()],
      ]);
      const [a, b] = await Promise.all([store.revealHint(P2, TARGET, ID_A), store.revealHint(P2, TARGET, ID_B)]);
      const outcomes = [a, b].map((r) => (r.ok ? "charged" : r.error)).sort();
      expect(outcomes).toEqual([`Not enough points: this hint costs ${COST} and you have 0`, "charged"]);
      const [spent, owned] = await pipeline([
        ["HGET", "ctf:hints:spent", P2],
        ["SCARD", `ctf:user:${P2}:hints`],
      ]);
      expect(Number(spent.result)).toBe(COST);
      expect(owned.result).toBe(1);
    } finally {
      balanceRef.value = prior;
      await pipeline([
        ["HDEL", HINT_HASH, ID_A, ID_B],
        ["HDEL", SOLVES_HASH, P2_SOLVE],
        ["HDEL", "ctf:hints:spent", P2],
        ["DEL", `ctf:user:${P2}:hints`],
        ["DEL", `ctf:hints:at:${P2}`],
        ["DEL", `ctf:hints:cost:${P2}`],
      ]);
    }
  });

  // #553 review: the score-lowering bracket's begin/end are single Lua
  // scripts, and a script does not roll back — so the one command that can
  // fail on a sane key (INCR of the revision, if it ever held a non-integer)
  // must run first, leaving nothing written when it throws. Otherwise the
  // counter would stay raised, blocking every purchase, until the stuck-guard
  // expired. Exercised against the real scripts; the keys are the real
  // ones, so the revision is saved and restored around the junk.
  it("beginScoreLowering writes NOTHING when the revision key holds junk, and a clean bracket round-trips", async () => {
    const { SCORE_LOWERING_KEY, SCORE_REV_KEY, beginScoreLowering, endScoreLowering } = await import(
      "@/lib/leaderboard/fold-cache"
    );
    const [saved] = await pipeline([["GET", SCORE_REV_KEY]]);
    try {
      await pipeline([["DEL", SCORE_LOWERING_KEY], ["SET", SCORE_REV_KEY, "not-a-number"]]);
      await expect(beginScoreLowering()).rejects.toThrow();
      const [counter, ttl] = await pipeline([["GET", SCORE_LOWERING_KEY], ["TTL", SCORE_LOWERING_KEY]]);
      expect(counter.result).toBeNull(); // not raised
      expect(ttl.result).toBe(-2); // no key, no guard
      // Sane revision again: begin raises + arms, end lowers + deletes, and
      // the revision moved twice.
      await pipeline([["SET", SCORE_REV_KEY, "10"]]);
      await beginScoreLowering();
      const [c1, t1, r1] = await pipeline([["GET", SCORE_LOWERING_KEY], ["TTL", SCORE_LOWERING_KEY], ["GET", SCORE_REV_KEY]]);
      expect(c1.result).toBe("1");
      expect(Number(t1.result)).toBeGreaterThan(0);
      expect(r1.result).toBe("11");
      await endScoreLowering();
      const [c2, r2] = await pipeline([["GET", SCORE_LOWERING_KEY], ["GET", SCORE_REV_KEY]]);
      expect(c2.result).toBeNull();
      expect(r2.result).toBe("12");
    } finally {
      await pipeline([
        ["DEL", SCORE_LOWERING_KEY],
        saved.result == null ? ["DEL", SCORE_REV_KEY] : ["SET", SCORE_REV_KEY, String(saved.result)],
      ]);
    }
  });

  it("REVEAL_SCRIPT refuses a locked story step's hint, charging nothing, and reveals it once a teammate solved the prerequisite", async () => {
    const { REVEAL_SCRIPT } = await import("@/lib/hint-store");
    const { upstashEval } = await import("@/lib/upstash");
    const k = (n: string) => `ctf-test:hint-lock:${RUN}:${n}`;
    // KEYS[5..6] are the score revision and the in-progress counter (#553),
    // KEYS[7] the settings hash (#566), KEYS[8] the Jeopardy records,
    // KEYS[9..10] the ladder price hash and the per-purchase cost record
    // The story-lock keys follow at KEYS[11..], as (solves hash,
    // user record) pairs, with the team slug in ARGV[11] (#602).
    const [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec, teammate, bob] = [
      "set", "spent", "hints", "at", "rev", "lowering", "cfg", "recs", "costs", "costrec", "bob", "user-bob",
    ].map(k);
    await pipeline([["HSET", hints, "web", "look at the cookie"], ["HSET", bob, "team", "t", "joinedAt", "2026-09-30T00:00:00.000Z"]]);
    const reveal = () =>
      upstashEval(REVEAL_SCRIPT, [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec, teammate, bob], ["web", "classic/web", "alice", 10, "2026-10-01T00:00:00Z", "0", "recon", "100", "0", "", "t"]);

    expect(await reveal()).toEqual(["locked"]);
    const [s1, sp1] = await pipeline([["SCARD", set], ["HGET", spent, "alice"]]);
    expect(s1.result).toBe(0);
    expect(sp1.result).toBeNull();

    await pipeline([["HSET", teammate, "recon", '{"points":1,"at":"2026-09-30T12:00:00.000Z"}']]);
    expect(await reveal()).toEqual(["charged", "look at the cookie", 10, 10]);
    await pipeline([["DEL", set, spent, hints, at, rev, lowering, costs, costrec, teammate, bob]]);
  });

  // #602: a prerequisite solved on another team, before the member joined
  // this one, does not open the next step's hint here either.
  it("REVEAL_SCRIPT refuses a hint whose prerequisite was carried in from another team", async () => {
    const { REVEAL_SCRIPT } = await import("@/lib/hint-store");
    const { upstashEval } = await import("@/lib/upstash");
    const k = (n: string) => `ctf-test:hint-carry:${RUN}:${n}`;
    const [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec, xSolves, x] = ["set", "spent", "hints", "at", "rev", "lowering", "cfg", "recs", "costs", "costrec", "x", "user-x"].map(k);
    try {
      await pipeline([
        ["HSET", hints, "web", "look at the cookie"],
        ["HSET", xSolves, "recon", '{"points":1,"at":"2026-09-30T12:00:00.000Z"}'],
        ["HSET", x, "team", "b", "joinedAt", "2026-09-30T13:00:00.000Z"],
      ]);
      const reveal = () =>
        upstashEval(REVEAL_SCRIPT, [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec, xSolves, x], ["web", "classic/web", "alice", 10, "2026-10-01T00:00:00Z", "0", "recon", "", "", "", "b"]);
      expect(await reveal()).toEqual(["locked"]);
      const [s1, sp1] = await pipeline([["SCARD", set], ["HGET", spent, "alice"]]);
      expect(s1.result).toBe(0);
      expect(sp1.result).toBeNull();
    } finally {
      await pipeline([["DEL", set, spent, hints, at, rev, lowering, costs, costrec, xSolves, x]]);
    }
  });

  it("REVEAL_SCRIPT verifies solved-step exemption against live team membership and refuses when the qualifying teammate leaves", async () => {
    const { REVEAL_SCRIPT } = await import("@/lib/hint-store");
    const { upstashEval } = await import("@/lib/upstash");
    const k = (n: string) => `ctf-test:hint-self-solved:${RUN}:${n}`;
    const [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec, bobSolves, bob] = [
      "set", "spent", "hints", "at", "rev", "lowering", "cfg", "recs", "costs", "costrec", "bob", "user-bob",
    ].map(k);
    const reveal = () =>
      upstashEval(
        REVEAL_SCRIPT,
        [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec, bobSolves, bob],
        ["web", "classic/web", "alice", 10, "2026-10-01T00:00:00Z", "0", "recon", "100", "0", "", "red", "10", "10", "web", "web", ""],
      );
    try {
      await pipeline([
        ["HSET", hints, "web", "look at the cookie"],
        ["HSET", recs, "web", JSON.stringify({ id: "web", title: "Web", points: 10 })],
        ["HSET", bobSolves, "web", '{"points":10,"at":"2026-09-30T12:00:00.000Z"}'],
        ["HSET", bob, "team", "red", "joinedAt", "2026-09-30T13:00:00.000Z"],
      ]);
      // Target solve predates joinedAt (carried in from another team): still locked.
      expect(await reveal()).toEqual(["locked"]);
      // Qualifying solve on the team opens the step even with prerequisite "recon" unsolved.
      await pipeline([["HSET", bob, "joinedAt", "2026-09-30T00:00:00.000Z"]]);
      expect(await reveal()).toEqual(["charged", "look at the cookie", 10, 10]);

      // Reset alice's purchase state and remove the qualifying teammate from the
      // team before EVAL: the same lock-key snapshot must now be refused.
      await pipeline([
        ["DEL", set, spent, at, costrec],
        ["HDEL", bob, "team", "joinedAt"],
      ]);
      expect(await reveal()).toEqual(["locked"]);
      const [s1, sp1] = await pipeline([["SCARD", set], ["HGET", spent, "alice"]]);
      expect(s1.result).toBe(0);
      expect(sp1.result).toBeNull();
    } finally {
      await pipeline([["DEL", set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec, bobSolves, bob]]);
    }
  });

  // #553 review: the gross the gate folded can be outdated by a write on
  // ANOTHER app task while the fold ran. The gross therefore travels with the
  // score revision it was folded under, and the script refuses — before it
  // reads the spend or charges — when the revision has moved, or while a
  // score-lowering operation is still running (the in-progress counter).
  it("REVEAL_SCRIPT refuses a gross folded under a moved revision, or during a score-lowering op, charging nothing", async () => {
    const { REVEAL_SCRIPT } = await import("@/lib/hint-store");
    const { upstashEval } = await import("@/lib/upstash");
    const k = (n: string) => `ctf-test:hint-rev:${RUN}:${n}`;
    const [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec] = [
      "set", "spent", "hints", "at", "rev", "lowering", "cfg", "recs", "costs", "costrec",
    ].map(k);
    try {
      await pipeline([["HSET", hints, "web", "x"], ["SET", rev, "5"]]);
      // ARGV[8] = gross 100 (affordable), ARGV[9] = the revision the gross was folded under.
      const revealWithRev = (revSeen: string) =>
        upstashEval(
          REVEAL_SCRIPT,
          [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec],
          ["web", "classic/web", "alice", 10, "2026-10-01T00:00:00Z", "0", "", "100", revSeen, ""],
        );
      expect(await revealWithRev("4")).toEqual(["stale"]);
      // The current revision, but an operation in progress: still refused.
      await pipeline([["SET", lowering, "1"]]);
      expect(await revealWithRev("5")).toEqual(["stale"]);
      // A free purchase carries no gross or revision, yet must still refuse
      // while an operation is rewriting the state it would write.
      await pipeline([["DEL", set, spent, at]]);
      expect(
        await upstashEval(
          REVEAL_SCRIPT,
          [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec],
          ["web", "classic/web", "alice", 0, "2026-10-01T00:00:00Z", "0", "", "", "", ""],
        ),
      ).toEqual(["stale"]);
      const [s1, sp1] = await pipeline([["SCARD", set], ["HGET", spent, "alice"]]);
      expect(s1.result).toBe(0);
      expect(sp1.result).toBeNull();
      // Operation over (counter back to 0), current revision: charges.
      await pipeline([["SET", lowering, "0"]]);
      expect(await revealWithRev("5")).toEqual(["charged", "x", 10, 10]);
      // Absent keys read as "0" — a gross folded under "0" with nothing running passes.
      await pipeline([["DEL", rev, lowering, set, spent, at]]);
      expect(await revealWithRev("0")).toEqual(["charged", "x", 10, 10]);
    } finally {
      await pipeline([["DEL", set, spent, hints, at, rev, lowering, costs, costrec]]);
    }
  });

  // CodeRabbit #470: the lock comes BEFORE the hint read — a locked step with
  // no hint at all answers `locked`, not `missing`.
  // Contestant secrecy boundary (CodeRabbit pre-merge check on #553): a
  // refusal carries no text, and the existence check that precedes the
  // balance check is a field check, so a missing hint still answers
  // `missing` (not `insufficient`) with an empty balance — nothing about
  // the catalogue leaks through either verdict.
  it("REVEAL_SCRIPT refuses an unaffordable hint with NO text, and still reports a missing one as missing", async () => {
    const { REVEAL_SCRIPT } = await import("@/lib/hint-store");
    const { upstashEval } = await import("@/lib/upstash");
    const k = (n: string) => `ctf-test:hint-secrecy:${RUN}:${n}`;
    const [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec] = [
      "set", "spent", "hints", "at", "rev", "lowering", "cfg", "recs", "costs", "costrec",
    ].map(k);
    try {
      await pipeline([["HSET", hints, "web", "the secret text"]]);
      const call = (id: string, gross: string) =>
        upstashEval(
          REVEAL_SCRIPT,
          [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec],
          [id, `classic/${id}`, "alice", 10, "2026-10-01T00:00:00Z", "0", "", gross, "0", ""],
        );
      // Gross 5 against cost 10: refused, verdict text EMPTY, nothing written.
      expect(await call("web", "5")).toEqual(["insufficient", "", 0, 10]);
      // Same empty balance, hint that does not exist: `missing`, not a
      // balance answer — existence is checked first, without reading text.
      expect(await call("nohint", "5")).toEqual(["missing"]);
      const [owned, spentNow] = await pipeline([
        ["SCARD", set],
        ["HGET", spent, "alice"],
      ]);
      expect(owned.result).toBe(0);
      expect(spentNow.result).toBeNull();
      // And once affordable, the same call reveals and charges — the reorder
      // did not break the happy path.
      expect(await call("web", "100")).toEqual(["charged", "the secret text", 10, 10]);
    } finally {
      await pipeline([["DEL", set, spent, hints, at, costs, costrec]]);
    }
  });

  // The ordered ladder, the per-rung price hash (KEYS[7]) and the
  // client-confirmed quote all live in the script. A level-2 rung is refused
  // until its predecessor is owned; the confirmed quote is checked against the
  // AUTHORITATIVE hash field and a mismatch answers `repriced` with no text
  // read and no charge; and the price actually charged is recorded per
  // purchase (KEYS[10]) so Insights can price every level.
  it("REVEAL_SCRIPT enforces the ordered ladder, the per-rung price hash and the confirmed quote", async () => {
    const { REVEAL_SCRIPT } = await import("@/lib/hint-store");
    const { upstashEval } = await import("@/lib/upstash");
    const k = (n: string) => `ctf-test:hint-ladder:${RUN}:${n}`;
    const [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec] = [
      "set", "spent", "hints", "at", "rev", "lowering", "cfg", "recs", "costs", "costrec",
    ].map(k);
    try {
      await pipeline([
        ["HSET", hints, "web", "rung one"],
        ["HSET", hints, "web#2", "rung two"],
        ["HSET", costs, "web", "5"],
        ["HSET", costs, "web#2", "7"],
        ["HSET", recs, "web", JSON.stringify({ id: "web", title: "Web", points: 10 })],
        ["SET", rev, "0"],
      ]);
      // ARGV[4] is the fallback price (10); ARGV[12] the confirmed quote;
      // ARGV[15] the cost field read from KEYS[9]; ARGV[16] the previous rung.
      const call = (field: string, purchase: string, previous: string, confirmed: string) =>
        upstashEval(
          REVEAL_SCRIPT,
          [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec],
          [field, purchase, "alice", 10, "2026-10-01T00:00:00Z", "0", "", "100", "0", "", "", confirmed, "", "web", field, previous],
        );
      // Level 2 before level 1: refused, no text, nothing charged.
      expect(await call("web#2", "classic/web#2", "classic/web", "7")).toEqual(["order", "", 0]);
      // A stale quote: repriced to the authoritative 5, no text read.
      expect(await call("web", "classic/web", "", "4")).toEqual(["repriced", "", 0, 5]);
      // Confirming the current price charges at the PER-RUNG price, not the
      // event-wide fallback.
      expect(await call("web", "classic/web", "", "5")).toEqual(["charged", "rung one", 5, 5]);
      const [cost] = await pipeline([["HGET", costrec, "classic/web"]]);
      expect(cost.result).toBe("5");
      // Predecessor owned: level 2 requires a quote, then charges its own price.
      expect(await call("web#2", "classic/web#2", "classic/web", "")).toEqual(["repriced", "", 5, 7]);
      expect(await call("web#2", "classic/web#2", "classic/web", "7")).toEqual(["charged", "rung two", 12, 7]);
      const [spentNow] = await pipeline([["HGET", spent, "alice"]]);
      expect(Number(spentNow.result)).toBe(12);
    } finally {
      await pipeline([["DEL", set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec]]);
    }
  });

  // #566 (CodeRabbit #568): the scoring window is enforced at the CHARGE
  // boundary, inside the script, against Redis's own clock (ARGV[10] = the
  // scheduled end, epoch ms) and the live `paused` flag in the settings hash
  // (KEYS[7]) — the gate's check was a round-trip earlier. The end wins over
  // the freeze; an owned hint stays viewable; nothing is written on a refusal.
  it("REVEAL_SCRIPT refuses at the charge boundary once the end has passed or the freeze is on, charging nothing", async () => {
    const { REVEAL_SCRIPT } = await import("@/lib/hint-store");
    const { upstashEval } = await import("@/lib/upstash");
    const k = (n: string) => `ctf-test:hint-window:${RUN}:${n}`;
    const [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec] = ["set", "spent", "hints", "at", "rev", "lowering", "cfg", "recs", "costs", "costrec"].map(k);
    const call = (endsAtMs: string) =>
      upstashEval(REVEAL_SCRIPT, [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec], ["web", "classic/web", "alice", 10, "2026-10-01T00:00:00Z", "0", "", "100", "0", endsAtMs]);
    try {
      await pipeline([["HSET", hints, "web", "the text"]]);
      // Scheduled end a minute ago: ended, nothing written.
      expect(await call(String(Date.now() - 60_000))).toEqual(["closed", "ended"]);
      // Freeze on (settings hash `paused` = "1"), no end: paused.
      await pipeline([["HSET", cfg, "paused", "1"]]);
      expect(await call("")).toEqual(["closed", "paused"]);
      // Both at once: the end wins.
      expect(await call(String(Date.now() - 60_000))).toEqual(["closed", "ended"]);
      const [s1, sp1] = await pipeline([["SCARD", set], ["HGET", spent, "alice"]]);
      expect(s1.result).toBe(0);
      expect(sp1.result).toBeNull();
      // An owned hint is exempt even then — a re-view charges nothing.
      await pipeline([["SADD", set, "classic/web"]]);
      expect(await call(String(Date.now() - 60_000))).toEqual(["owned", "the text", 0]);
      // Freeze off, end an hour ahead, not owned: the live hints switch can
      // still refuse; absent it uses the default (on) and charges.
      await pipeline([["DEL", set], ["HSET", cfg, "paused", "0"], ["HSET", cfg, "hintsEnabled", "0"]]);
      expect(await call(String(Date.now() + 3_600_000))).toEqual(["disabled"]);
      await pipeline([["HDEL", cfg, "hintsEnabled"]]);
      expect(await call(String(Date.now() + 3_600_000))).toEqual(["charged", "the text", 10, 10]);
    } finally {
      await pipeline([["DEL", set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec]]);
    }
  });

  // #557: ARGV[12] is the price the contestant confirmed. A quote that no
  // longer matches the cost being charged is refused before any write, with
  // the new price and no text; a matching quote charges; an owned hint is a
  // free re-view, so a stale quote never blocks it.
  it("REVEAL_SCRIPT refuses a stale quote with the new price, charging nothing, and exempts an owned hint", async () => {
    const { REVEAL_SCRIPT } = await import("@/lib/hint-store");
    const { upstashEval } = await import("@/lib/upstash");
    const k = (n: string) => `ctf-test:hint-quote:${RUN}:${n}`;
    const [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec] = ["set", "spent", "hints", "at", "rev", "lowering", "cfg", "recs", "costs", "costrec"].map(k);
    const call = (quoted: string) =>
      upstashEval(REVEAL_SCRIPT, [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec], ["web", "classic/web", "alice", 25, "2026-10-01T00:00:00Z", "0", "", "100", "0", "", "", quoted]);
    try {
      await pipeline([["HSET", hints, "web", "the text"]]);
      expect(await call("10")).toEqual(["repriced", "", 0, 25]);
      const [s1, sp1] = await pipeline([["SCARD", set], ["HGET", spent, "alice"]]);
      expect(s1.result).toBe(0);
      expect(sp1.result).toBeNull();
      expect(await call("25")).toEqual(["charged", "the text", 25, 25]);
      // Owned now: a quote from an older page still re-views it for free.
      expect(await call("10")).toEqual(["owned", "the text", 25]);
      // No quote at all (an older client): the current price, as before.
      await pipeline([["DEL", set, spent]]);
      expect(await call("")).toEqual(["charged", "the text", 25, 25]);
    } finally {
      await pipeline([["DEL", set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec]]);
    }
  });

  // The price is read from the settings hash (KEYS[7]) inside the script, so
  // an organizer's change landing between the caller's settings read and the
  // charge is still the price compared, checked against the balance, charged
  // and returned. ARGV[4] (what the caller resolved) and ARGV[13] (the
  // default) only stand in when the hash holds no price.
  it("REVEAL_SCRIPT prices from the live settings hash, not the caller's earlier read", async () => {
    const { REVEAL_SCRIPT } = await import("@/lib/hint-store");
    const { upstashEval } = await import("@/lib/upstash");
    const k = (n: string) => `ctf-test:hint-live-price:${RUN}:${n}`;
    const [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec] = ["set", "spent", "hints", "at", "rev", "lowering", "cfg", "recs", "costs", "costrec"].map(k);
    const call = (quoted: string, gross = "100", fallback = "") =>
      upstashEval(REVEAL_SCRIPT, [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec], ["web", "classic/web", "alice", 10, "2026-10-01T00:00:00Z", "0", "", gross, gross ? "0" : "", "", "", quoted, fallback]);
    try {
      await pipeline([["HSET", hints, "web", "the text"], ["HSET", cfg, "hintCost", "25"]]);
      // The caller read 10; the hash says 25. A quote of 10 is stale.
      expect(await call("10")).toEqual(["repriced", "", 0, 25]);
      // Affordability is checked against 25: gross 20 is not enough.
      expect(await call("25", "20")).toEqual(["insufficient", "", 0, 25]);
      // Charged at 25, and the verdict says so.
      expect(await call("25", "100")).toEqual(["charged", "the text", 25, 25]);
      const [sp] = await pipeline([["HGET", spent, "alice"]]);
      expect(sp.result).toBe("25");
      // No price in the hash: the default stands in, then the caller's figure.
      await pipeline([["DEL", set, spent], ["HDEL", cfg, "hintCost"]]);
      expect(await call("", "100", "7")).toEqual(["charged", "the text", 7, 7]);
      await pipeline([["DEL", set, spent]]);
      expect(await call("")).toEqual(["charged", "the text", 10, 10]);
    } finally {
      await pipeline([["DEL", set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec]]);
    }
  });

  // A caller that resolved the hint as free never read a balance (the gate
  // reads one only for a paid price), so ARGV[8] is empty. If the hash now
  // says it costs points, charging would skip affordability: answer
  // repriced so the next request goes through the paid gate.
  it("REVEAL_SCRIPT refuses a hint repriced from free to paid when no balance was read", async () => {
    const { REVEAL_SCRIPT } = await import("@/lib/hint-store");
    const { upstashEval } = await import("@/lib/upstash");
    const k = (n: string) => `ctf-test:hint-free-to-paid:${RUN}:${n}`;
    const [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec] = ["set", "spent", "hints", "at", "rev", "lowering", "cfg", "recs", "costs", "costrec"].map(k);
    const call = (quoted: string) =>
      upstashEval(REVEAL_SCRIPT, [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec], ["web", "classic/web", "alice", 0, "2026-10-01T00:00:00Z", "0", "", "", "", "", "", quoted, "10"]);
    try {
      await pipeline([["HSET", hints, "web", "the text"], ["HSET", cfg, "hintCost", "25"]]);
      expect(await call("")).toEqual(["repriced", "", 0, 25]);
      expect(await call("25")).toEqual(["repriced", "", 0, 25]);
      const [s1, sp1] = await pipeline([["SCARD", set], ["HGET", spent, "alice"]]);
      expect(s1.result).toBe(0);
      expect(sp1.result).toBeNull();
      // Still free in the hash: the free path charges 0, as before.
      await pipeline([["HSET", cfg, "hintCost", "0"]]);
      expect(await call("0")).toEqual(["charged", "the text", 0, 0]);
    } finally {
      await pipeline([["DEL", set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec]]);
    }
  });

  it("REVEAL_SCRIPT skips affordability when the live price is zero", async () => {
    const { REVEAL_SCRIPT } = await import("@/lib/hint-store");
    const { upstashEval } = await import("@/lib/upstash");
    const k = (n: string) => `ctf-test:hint-zero-live:${RUN}:${n}`;
    const [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec] = ["set", "spent", "hints", "at", "rev", "lowering", "cfg", "recs", "costs", "costrec"].map(k);
    const call = () =>
      upstashEval(
        REVEAL_SCRIPT,
        [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec],
        ["web", "classic/web", "alice", 10, "2026-10-01T00:00:00Z", "0", "", "10", "0", "", "", "0", "0", "web", ""],
      );
    try {
      await pipeline([
        ["HSET", hints, "web", "the text"],
        ["HSET", spent, "alice", "15"],
        ["HSET", cfg, "hintCost", "0"],
        ["HSET", recs, "web", JSON.stringify({ id: "web", title: "Web", points: 10 })],
      ]);
      // The earlier gross (10) is below current spend (15), but the live
      // rung is free, so affordability must not refuse it.
      expect(await call()).toEqual(["charged", "the text", 15, 0]);
    } finally {
      await pipeline([["DEL", set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec]]);
    }
  });

  it("REVEAL_SCRIPT re-asks when the live price is paid but the gate read it free", async () => {
    const { REVEAL_SCRIPT } = await import("@/lib/hint-store");
    const { upstashEval } = await import("@/lib/upstash");
    const k = (n: string) => `ctf-test:hint-free-again:${RUN}:${n}`;
    const [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec] = ["set", "spent", "hints", "at", "rev", "lowering", "cfg", "recs", "costs", "costrec"].map(k);
    try {
      await pipeline([["HSET", hints, "web", "the text"], ["HSET", cfg, "hintCost", "10"]]);
      // The request resolved 10 (ARGV[4] = 10) but the gate then saw a free
      // event price and read no balance (ARGV[8] = ""). The script's live
      // price is 10 again, so it must not charge unchecked.
      expect(
        await upstashEval(
          REVEAL_SCRIPT,
          [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec],
          ["web", "classic/web", "alice", 10, "2026-10-01T00:00:00Z", "0", "", "", "", ""],
        ),
      ).toEqual(["repriced", "", 0, 10]);
    } finally {
      await pipeline([["DEL", set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec]]);
    }
  });

  it("REVEAL_SCRIPT checks the lock before reading the hint", async () => {
    const { REVEAL_SCRIPT } = await import("@/lib/hint-store");
    const { upstashEval } = await import("@/lib/upstash");
    const k = (n: string) => `ctf-test:hint-lock2:${RUN}:${n}`;
    const [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec, teammate, bob] = ["set", "spent", "hints", "at", "rev", "lowering", "cfg", "recs", "costs", "costrec", "bob", "user-bob"].map(k);
    expect(
      await upstashEval(
        REVEAL_SCRIPT,
        [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec, teammate, bob],
        ["nohint", "classic/nohint", "alice", 10, "2026-10-01T00:00:00Z", "0", "recon", "", "", "", ""],
      ),
    ).toEqual(["locked"]);
  });
  // A hidden Jeopardy challenge's hint is refused as `missing` (the answer an
  // unknown one gets) from the record in KEYS[8], before the text is read or
  // anything is charged; an owned hint is not exempt. A preview reads it.
  it("REVEAL_SCRIPT refuses a hidden challenge's hint as missing, charging nothing, even when owned", async () => {
    const { REVEAL_SCRIPT } = await import("@/lib/hint-store");
    const { upstashEval } = await import("@/lib/upstash");
    const k = (n: string) => `ctf-test:hint-hidden:${RUN}:${n}`;
    const [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec] = ["set", "spent", "hints", "at", "rev", "lowering", "cfg", "recs", "costs", "costrec"].map(k);
    const call = (dry = "0") =>
      upstashEval(REVEAL_SCRIPT, [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec], ["web", "classic/web", "alice", 10, "2026-10-01T00:00:00Z", dry, "", "", "", "", "", "", "", "web"]);
    try {
      await pipeline([
        ["HSET", hints, "web", "look at the cookie"],
        ["HSET", recs, "web", JSON.stringify({ id: "web", title: "Web", points: 10, enabled: false })],
      ]);
      expect(await call()).toEqual(["missing"]);
      const [s1, sp1, at1] = await pipeline([["SCARD", set], ["HGET", spent, "alice"], ["HLEN", at]]);
      expect(s1.result).toBe(0);
      expect(sp1.result).toBeNull();
      expect(at1.result).toBe(0);
      // A buyer from before it was hidden is refused too.
      await pipeline([["SADD", set, "classic/web"]]);
      expect(await call()).toEqual(["missing"]);
      // The admin preview still reads it, and writes nothing.
      expect(await call("1")).toEqual(["preview", "look at the cookie", "0", 10]);
      // Visible again: the owned hint is re-viewed for free.
      await pipeline([["HSET", recs, "web", JSON.stringify({ id: "web", title: "Web", points: 10 })]]);
      expect(await call()).toEqual(["owned", "look at the cookie", 0]);
    } finally {
      await pipeline([["DEL", set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec]]);
    }
  });
  // A scheduled Jeopardy challenge's hint: refused before its release instant
  // (Redis's clock against the record's `releaseAtMs`), sold after it.
  it("REVEAL_SCRIPT refuses a not-yet-released challenge's hint, charging nothing, and sells it once released", async () => {
    const { REVEAL_SCRIPT } = await import("@/lib/hint-store");
    const { upstashEval } = await import("@/lib/upstash");
    const k = (n: string) => `ctf-test:hint-release:${RUN}:${n}`;
    const [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec] = ["set", "spent", "hints", "at", "rev", "lowering", "cfg", "recs", "costs", "costrec"].map(k);
    const call = () =>
      upstashEval(REVEAL_SCRIPT, [set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec], ["web", "classic/web", "alice", 10, "2026-10-01T00:00:00Z", "0", "", "100", "0", "", "", "", "", "web"]);
    const record = (releaseAtMs: number) =>
      JSON.stringify({ id: "web", title: "Web", points: 10, enabled: false, releaseAt: new Date(releaseAtMs).toISOString(), releaseAtMs });
    try {
      await pipeline([["HSET", hints, "web", "look at the cookie"], ["HSET", recs, "web", record(Date.now() + 3_600_000)]]);
      expect(await call()).toEqual(["missing"]);
      const [s1, sp1] = await pipeline([["SCARD", set], ["HGET", spent, "alice"]]);
      expect(s1.result).toBe(0);
      expect(sp1.result).toBeNull();
      await pipeline([["HSET", recs, "web", record(Date.now() - 2_000)]]);
      expect(await call()).toEqual(["charged", "look at the cookie", 10, 10]);
    } finally {
      await pipeline([["DEL", set, spent, hints, at, rev, lowering, cfg, recs, costs, costrec]]);
    }
  });
});
