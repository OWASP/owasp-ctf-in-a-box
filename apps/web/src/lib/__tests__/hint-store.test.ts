// Unit tests for the hint store — most importantly that a hint purchase
// charges exactly once (the SADD guard precedes the HINCRBY inside the Lua
// script) and that everything is keyed by the server-derived login. Upstash
// is mocked; end-to-end Lua behavior is covered by hint-store.upstash.test.ts.

import { inspect } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  upstashEval: vi.fn<(script: string, keys: string[], args: (string | number)[]) => Promise<unknown>>(),
  upstashPipeline: vi.fn<(commands: (string | number)[][]) => Promise<{ result?: unknown; error?: string }[]>>(),
  getAdminSettings: vi.fn(),
  isModuleLive: vi.fn<(id: string) => Promise<boolean>>(),
  hintBalance: vi.fn<(login: string) => Promise<{ gross: number; spent: number; net: number; rev?: string }>>(),
}));

vi.mock("server-only", () => ({}));
// #553: the affordability gate reads the contestant's folded score through
// hint-balance.ts (its own leaf, see that module's header). Mocked here so
// these tests stay about the store; hint-balance.test.ts covers the read.
vi.mock("@/lib/hint-balance", () => ({ hintBalance: mocks.hintBalance }));
/** A contestant who can afford anything — the default so every purchase-path
 *  test below is unaffected by the gate; the gate's own cases override it. */
const RICH = { gross: 1000, spent: 0, net: 1000, rev: "7" };
// #463: no stories on this board unless a test says otherwise.
const storyMocks = vi.hoisted(() => ({
  listStories: vi.fn(async () => [] as unknown[]),
  teamLockKeys: vi.fn(async () => ({ keys: [] as string[], team: "" })),
  getTeamClassicSolvedIds: vi.fn(async () => new Set<string>()),
  // The Jeopardy records the reveal builds the visible story chain from.
  readChallengeRecords: vi.fn(async () =>
    ["recon", "web", "web-robots-only"].map((id) => ({ id, title: id, category: "Web", description: "", points: 10, order: 0 }) as Record<string, unknown>),
  ),
}));
vi.mock("@/lib/classic-store", () => ({
  listStories: storyMocks.listStories,
  readChallengeRecords: storyMocks.readChallengeRecords,
}));
vi.mock("@/lib/classic-team", async (orig) => ({
  getTeamClassicSolvedIds: storyMocks.getTeamClassicSolvedIds,
  storyLockLua: (await orig<typeof import("@/lib/classic-team")>()).storyLockLua,
  teamLockKeys: storyMocks.teamLockKeys,
}));
vi.mock("@/lib/upstash", () => ({
  upstashEval: mocks.upstashEval,
  upstashPipeline: mocks.upstashPipeline,
}));
vi.mock("@/lib/admin-store", () => ({
  getAdminSettings: mocks.getAdminSettings,
}));
vi.mock("@/lib/enabled-modules", () => ({
  isModuleLive: mocks.isModuleLive,
}));

type HintStore = typeof import("@/lib/hint-store");

/** No admin override set — `hintsEnabled: null` is the "organizer has never
 *  touched the toggle" state, which resolves to HINT_DEFAULT_ENABLED. */
const BASE_SETTINGS = {
  paused: false,
  hintsEnabled: null,
  hintCost: null,
  // Gate off by default here so the purchase-path tests below stay focused
  // on charging; the gate has its own describe block.
  hintsMinSolves: 0,
  hintsUnlockAfterMin: 0,
  scoringStartsAt: null,
  updatedBy: null,
  updatedAt: null,
};

/** `HINTS_AVAILABLE` (Upstash credentials present) is read at module load, so
 *  each test re-imports the store with the env it needs.
 *
 *  `enabled` is NOT an env var any more — hints are switched from /admin, so
 *  it maps to the stored `hintsEnabled` override and these tests exercise the
 *  same path an organizer does. Absent means ON (HINT_DEFAULT_ENABLED). */
async function loadStore(enabled = true, { creds = true }: { creds?: boolean } = {}): Promise<HintStore> {
  vi.resetModules();
  vi.stubEnv("UPSTASH_REDIS_REST_URL", creds ? "https://fake.upstash.io" : "");
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", creds ? "fake-token" : "");
  if (!enabled) {
    mocks.getAdminSettings.mockResolvedValue({ ...BASE_SETTINGS, hintsEnabled: false });
  }
  return import("@/lib/hint-store");
}

beforeEach(() => {
  // `mockClear` leaves implementations (including a queued `mockResolvedValueOnce`)
  // in place, so reset the ones these tests queue per case and re-seed the
  // defaults below — a leftover `Once` reply from a previous test otherwise
  // answers the next one's call.
  vi.clearAllMocks();
  for (const fn of [mocks.upstashEval, mocks.upstashPipeline, mocks.getAdminSettings, mocks.isModuleLive, mocks.hintBalance]) {
    fn.mockReset();
  }
  storyMocks.listStories.mockReset();
  storyMocks.teamLockKeys.mockReset();
  storyMocks.getTeamClassicSolvedIds.mockReset();
  // Hints belong to the Secure Development module; every test below assumes
  // it is enabled unless it says otherwise.
  mocks.isModuleLive.mockResolvedValue(true);
  // Default: no admin override present, so every test not exercising the
  // override sees only the baked env default (as before this override existed).
  mocks.getAdminSettings.mockResolvedValue({ ...BASE_SETTINGS });
  mocks.hintBalance.mockResolvedValue(RICH);
  storyMocks.listStories.mockResolvedValue([]);
  storyMocks.teamLockKeys.mockResolvedValue({ keys: [], team: "" });
  storyMocks.getTeamClassicSolvedIds.mockResolvedValue(new Set());
});

/** The pipeline reply `classicHintPrice` reads: the rung's field exists and,
 *  when `cost` is set, its per-rung price. The text itself is never read here
 *  (CodeRabbit #675): a classic reveal resolves existence and price before
 *  the gate, so every classic case needs one of these queued first. */
function classicHintRead(cost: number | null = null) {
  mocks.upstashPipeline.mockResolvedValueOnce([{ result: 1 }, { result: cost === null ? null : String(cost) }]);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("revealHint", () => {
  it("charges a new hint and returns the text", async () => {
    const store = await loadStore();
    mocks.upstashEval.mockResolvedValueOnce(["charged", "Check the admin route.", 10]);
    const result = await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section");
    expect(result).toEqual({ ok: true, hint: "Check the admin route.", alreadyOwned: false, spent: 10, cost: 10, balance: 990 });
  });

  // The classic target (#190): same charge machinery, its own hint hash and
  // its own module gate. These pin the KEYS the script gets, because the key
  // is the isolation — a classic purchase must never read a scorer hash.
  it("reveals a classic hint from ctf:classic:hints, charged into the shared spend", async () => {
    const store = await loadStore();
    classicHintRead();
    mocks.upstashEval.mockResolvedValueOnce(["charged", "Look at robots.txt.", 10]);
    const result = await store.revealHint("octocat", "classic", "web-robots-only");
    expect(result).toEqual({ ok: true, hint: "Look at robots.txt.", alreadyOwned: false, spent: 10, cost: 10, balance: 990 });
    const [, keys, argv] = mocks.upstashEval.mock.calls[0];
    expect(keys).toEqual([
      "ctf:user:octocat:hints",
      "ctf:hints:spent",
      "ctf:classic:hints",
      "ctf:hints:at:octocat",
      "ctf:admin:score-rev",
      "ctf:admin:score-lowering",
      // The settings hash (#566): the script reads the live `paused` flag
      // at the charge boundary.
      "ctf:admin:settings",
      // The Jeopardy records, for the visibility check.
      "ctf:classic:challenges",
      // The ladder's price hash and the per-purchase record of what was
      // actually charged, ahead of any story-lock keys.
      "ctf:classic:hintcosts",
      "ctf:hints:cost:octocat",
    ]);
    expect(argv[1]).toBe("classic/web-robots-only");
  });

  it("gates classic hints on the CLASSIC module, not secure-development", async () => {
    const store = await loadStore();
    mocks.isModuleLive.mockImplementation(async (id: string) => id === "classic");
    classicHintRead();
    mocks.upstashEval.mockResolvedValueOnce(["charged", "text", 10]);
    // classic on, secure-development off: classic reveals work…
    await expect(store.revealHint("octocat", "classic", "web-robots-only")).resolves.toMatchObject({ ok: true });
    // …and a secure-development reveal is refused.
    await expect(store.revealHint("octocat", "juice-shop", "Challenge-1")).resolves.toMatchObject({ ok: false });
  });


  it("returns an owned hint for free", async () => {
    const store = await loadStore();
    mocks.upstashEval.mockResolvedValueOnce(["owned", "Check the admin route.", "10"]);
    const result = await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section");
    expect(result).toEqual({ ok: true, hint: "Check the admin route.", alreadyOwned: true, spent: 10, cost: 10 });
  });

  it("checks the hint exists and guards with SADD BEFORE charging (atomic)", async () => {
    const store = await loadStore();
    mocks.upstashEval.mockResolvedValueOnce(["charged", "text", 10]);
    await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section");
    const [script] = mocks.upstashEval.mock.calls[0];
    const exists = script.indexOf("HEXISTS', KEYS[3]");
    const sadd = script.indexOf("SADD");
    const charge = script.indexOf("HINCRBY");
    expect(exists).toBeGreaterThan(-1);
    expect(exists).toBeLessThan(sadd);
    expect(sadd).toBeLessThan(charge);
  });

  it("keys the purchase by the server-derived login and app/id pair", async () => {
    const store = await loadStore();
    mocks.upstashEval.mockResolvedValueOnce(["charged", "text", 10]);
    await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section");
    const [, keys, args] = mocks.upstashEval.mock.calls[0];
    expect(keys).toEqual([
      "ctf:user:octocat:hints",
      "ctf:hints:spent",
      "hints:juice-shop",
      // When it was bought (issue #169). A separate key, not a conversion of
      // the SET above — that would be a WRONGTYPE on every live event.
      "ctf:hints:at:octocat",
      // The shared score revision (#553): the script refuses a charge whose
      // gross was folded under a revision that has since moved — and the
      // in-progress counter: refused while any score-lowering op is running.
      "ctf:admin:score-rev",
      "ctf:admin:score-lowering",
      "ctf:admin:settings",
      "ctf:classic:challenges",
      "ctf:classic:hintcosts",
      "ctf:hints:cost:octocat",
    ]);
    expect(args.slice(0, 4)).toEqual([
      "Challenge-5-Admin-Section",
      "juice-shop/Challenge-5-Admin-Section",
      "octocat",
      10,
    ]);
    // The purchase time is the server's, never the caller's.
    expect(String(args[4])).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("stamps the purchase time with HSETNX, so a re-reveal cannot move it", async () => {
    // Re-revealing an owned hint takes the 'owned' branch and charges nothing;
    // HSETNX means it also cannot rewrite when the hint was first bought,
    // which is what the before/after-solve split depends on.
    const store = await loadStore();
    mocks.upstashEval.mockResolvedValueOnce(["owned", "text", 10]);
    await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section");
    const [script] = mocks.upstashEval.mock.calls[0];
    expect(script).toContain("HSETNX");
    // ...and the stamp lives on the charge path only.
    const charged = script.slice(script.indexOf("SADD"), script.indexOf("return {'charged'"));
    expect(charged).toContain("HSETNX");
  });

  it("reports a missing hint without charging", async () => {
    const store = await loadStore();
    mocks.upstashEval.mockResolvedValueOnce(["missing"]);
    const result = await store.revealHint("octocat", "juice-shop", "Challenge-999-Nope");
    expect(result).toEqual({ ok: false, missing: true, error: "No hint available for this challenge" });
  });

  it("rejects an unknown app before touching Upstash", async () => {
    const store = await loadStore();
    const result = await store.revealHint("octocat", "not-an-app", "Challenge-1");
    expect(result).toEqual({ ok: false, error: "Unknown app" });
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });

  it("rejects a malformed challenge id before touching Upstash", async () => {
    const store = await loadStore();
    const result = await store.revealHint("octocat", "juice-shop", "nope/../etc");
    expect(result).toEqual({ ok: false, error: "Invalid challenge id" });
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });

  it("refuses when hints are not enabled", async () => {
    const store = await loadStore(false);
    const result = await store.revealHint("octocat", "juice-shop", "Challenge-1");
    expect(result).toEqual({ ok: false, error: "Hints are not enabled" });
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });

  // Fail-direction pin (issue #232): a settings-read error must never let a
  // purchase through unpriced/ungated. getAdminSettings throws on both a
  // transport failure and a resolved per-command error (see AGENTS.md's
  // upstashPipeline gotcha) — either way this must refuse, never charge.
  it("fails CLOSED (rejects, never charges) when the settings read errors", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockRejectedValueOnce(new Error("redis down"));
    await expect(store.revealHint("octocat", "juice-shop", "Challenge-1")).rejects.toThrow("redis down");
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });

  it("is ON when the organizer has never touched the toggle — absent means default", async () => {
    const store = await loadStore();
    expect((await store.resolveHintConfig()).enabled).toBe(true);

    const off = await loadStore(false, { creds: true });
    expect((await off.resolveHintConfig()).enabled).toBe(false);
    const result = await off.revealHint("octocat", "juice-shop", "Challenge-1");
    expect(result).toEqual({ ok: false, error: "Hints are not enabled" });
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });

  it("stays off without Upstash creds even when the organizer switches hints ON — capability beats policy", async () => {
    const store = await loadStore(true, { creds: false });
    expect(store.HINTS_AVAILABLE).toBe(false);
    mocks.getAdminSettings.mockResolvedValue({ ...BASE_SETTINGS, hintsEnabled: true });
    expect((await store.resolveHintConfig()).enabled).toBe(false);
  });

  // The regression this whole change exists for: the /admin toggle used to
  // govern PURCHASING only, while these three read the env constant directly —
  // so switching hints off blocked buying but left the hint buttons on the
  // challenges page and the penalty column on the leaderboard.
  it("turns OFF every read path, not just purchasing, when the organizer switches hints off", async () => {
    // Spy on console.error so the assertions distinguish "refused because
    // hints are off" from "tried and failed".
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const off = await loadStore(false, { creds: true });
      expect(await off.getViewerHints("octocat")).toEqual({
        purchased: {},
        classic: {},
        classicLevels: {},
        spent: 0,
        count: 0,
      });
      expect(await off.getHintPenalties()).toEqual(new Map());
      // The decisive assertion: no read was even attempted.
      expect(mocks.upstashPipeline).not.toHaveBeenCalled();
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  // Regression: /challenges called resolveHintConfig directly, which reads
  // admin settings, and upstashPipeline THROWS with no Upstash credentials —
  // so the page 500'd on any deployment without Redis. The unit tests missed
  // it because they mock getAdminSettings; the acceptance run caught it.
  it("getHintNotice never reads settings without Upstash creds — /challenges must not 500", async () => {
    const store = await loadStore(true, { creds: false });
    mocks.getAdminSettings.mockRejectedValue(new Error("UPSTASH_REDIS_REST_URL/TOKEN are not set"));
    await expect(store.getHintNotice()).resolves.toEqual({ active: false, cost: 10 });
    expect(mocks.getAdminSettings).not.toHaveBeenCalled();
  });

  // upstashPipeline reports a per-command failure as a value, not a throw: read
  // as data it would be "owns nothing, spent 0".
  it("getViewerHints throws on a per-command error in the ownership or spend read", async () => {
    const store = await loadStore();
    mocks.upstashPipeline.mockResolvedValueOnce([{ error: "WRONGTYPE" }, { result: "10" }]);
    await expect(store.getViewerHints("octocat")).rejects.toThrow(/WRONGTYPE/);
    mocks.upstashPipeline.mockResolvedValueOnce([{ result: [] }, { error: "NOAUTH" }]);
    await expect(store.getViewerHints("octocat")).rejects.toThrow(/NOAUTH/);
  });

  it("getViewerHints throws on a per-command error in an owned hint's text read", async () => {
    const store = await loadStore();
    mocks.upstashPipeline
      .mockResolvedValueOnce([{ result: ["classic/c1"] }, { result: "10" }])
      .mockResolvedValueOnce([{ error: "WRONGTYPE" }]);
    await expect(store.getViewerHints("octocat")).rejects.toThrow(/WRONGTYPE/);
  });

  it("keeps every read path ON when the organizer has set no override", async () => {
    const on = await loadStore();
    mocks.upstashPipeline.mockResolvedValue([{ result: [] }, { result: null }]);
    await on.getViewerHints("octocat");
    expect(mocks.upstashPipeline).toHaveBeenCalled();
  });

  // #553 (absorbing #550's deferred "resulting score"): the reveal reports the
  // contestant's net score AFTER the charge, from the same balance the gate
  // just read, so the page can say "your score is now N" without a second
  // fold. An owned re-view charges nothing, but its balance is omitted: the
  // script returns before the revision check, so the gate's gross may be stale.
  it("reports the net score from the spend the SCRIPT saw after the charge, not the gate's earlier read", async () => {
    const store = await loadStore();
    // The gate read net 40 (gross 50, spent 10). By the time the script ran,
    // a parallel reveal had landed: the script's post-charge total is 30,
    // so the truthful net is 50 − 30 = 20 — not the 40 − 10 = 30 the gate's
    // figures alone would give.
    mocks.hintBalance.mockResolvedValue({ gross: 50, spent: 10, net: 40 });
    mocks.upstashEval.mockResolvedValueOnce(["charged", "text", 30]);
    await expect(store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section")).resolves.toMatchObject({
      balance: 20,
    });
    // An owned re-view charges nothing, and omits a balance that the script's
    // early return could leave stale.
    mocks.upstashEval.mockResolvedValueOnce(["owned", "text", "30"]);
    const owned = await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section");
    expect(owned).toMatchObject({ alreadyOwned: true });
    expect(owned).not.toHaveProperty("balance");
  });

  it("the script's spend total is the case-folded sum, taken before the SADD guard", async () => {
    // One person's spend can sit under two case variants of their login
    // (a mid-event rename). The script sums the hash case-insensitively —
    // the figure both the re-check and the returned total are built on.
    const store = await loadStore();
    mocks.upstashEval.mockResolvedValueOnce(["charged", "text", 10]);
    await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section");
    const [script] = mocks.upstashEval.mock.calls[0];
    const hgetall = script.indexOf("HGETALL");
    expect(hgetall).toBeGreaterThan(-1);
    expect(hgetall).toBeLessThan(script.indexOf("SADD"));
    expect(script.slice(hgetall)).toMatch(/string\.lower/);
  });

  it("re-views an owned hint for free when the balance no longer covers the price, omitting the balance", async () => {
    const store = await loadStore();
    mocks.hintBalance.mockResolvedValue({ gross: 0, spent: 10, net: -10 });
    mocks.upstashPipeline.mockResolvedValueOnce([{ result: 1 }]); // SISMEMBER: owned
    mocks.upstashEval.mockResolvedValueOnce(["owned", "text", "10"]);
    await expect(store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section")).resolves.toEqual({
      ok: true,
      hint: "text",
      alreadyOwned: true,
      spent: 10,
      cost: 10,
    });
  });

  // The gate's read and the script's HINCRBY are two round-trips, so two
  // parallel reveals (two tabs, two hints) could both read the same spend and
  // both charge — the forgiveness case #553 closes, reopened by a race. The
  // script therefore re-checks `gross − HGET spent ≥ cost` ATOMICALLY before
  // its SADD, from the gross the gate hands it; a hint already in the set is
  // exempt there too (a re-view charges nothing).
  it("hands the gate's gross to the script so the charge re-checks the balance atomically", async () => {
    const store = await loadStore();
    mocks.upstashEval.mockResolvedValueOnce(["charged", "text", 10]);
    await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section");
    const [script, , args] = mocks.upstashEval.mock.calls[0];
    expect(args[7]).toBe(RICH.gross);
    // Ordering is the invariant: hint EXISTENCE first (a field check, not a
    // read of the text), then the balance check, then the SADD guard that
    // charges — and the check exempts an owned hint by set membership, not
    // by trusting the caller.
    const exists = script.indexOf("HEXISTS', KEYS[3]");
    const check = script.indexOf("'insufficient'");
    const sadd = script.indexOf("SADD");
    expect(exists).toBeGreaterThan(-1);
    expect(exists).toBeLessThan(check);
    expect(check).toBeLessThan(sadd);
    expect(script.slice(0, check)).toContain("SISMEMBER");
  });

  // Contestant secrecy boundary (CodeRabbit pre-merge check on #553): a
  // reveal the script refuses — stale gross, or a parallel purchase that used
  // the balance first — must not have READ the hint text on its way to the
  // refusal. The text is the protected thing; a refused buyer gets nothing of
  // it, not even into a Lua local. So the charge path's only `HGET` of the
  // catalogue sits AFTER every check that can refuse, and the preview (admin
  // dry-run) branch is the one place a read precedes them.
  it("never reads the hint text before the stale and affordability checks have passed (secrecy boundary)", async () => {
    const store = await loadStore();
    mocks.upstashEval.mockResolvedValueOnce(["charged", "text", 10]);
    await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section");
    const [script] = mocks.upstashEval.mock.calls[0];
    const textRead = script.lastIndexOf("HGET', KEYS[3]");
    const stale = script.lastIndexOf("'stale'");
    const insufficient = script.indexOf("'insufficient'");
    const sadd = script.indexOf("SADD");
    expect(textRead).toBeGreaterThan(-1);
    expect(stale).toBeLessThan(textRead);
    expect(insufficient).toBeLessThan(textRead);
    expect(textRead).toBeLessThan(sadd);
    // Exactly three reads of KEYS[3]: the admin preview (which returns before
    // any check), the free owned re-view (a branch that returns immediately),
    // and the charge path's single read. No REFUSAL verdict has read the text.
    const reads = script.split("HGET', KEYS[3]").length - 1;
    expect(reads).toBe(3);
    const previewLine = script.split("\n").find((l) => l.includes("'preview'")) ?? "";
    expect(previewLine).toContain("HGET', KEYS[3]");
    const ownedBranch = script.slice(script.indexOf("SISMEMBER"), script.indexOf("'stale'"));
    expect(ownedBranch).toContain("HGET', KEYS[3]");
    // Nothing reads the text between the owned branch and the last refusal —
    // the stale/order/repriced/insufficient region is read-free.
    expect(script.slice(script.indexOf("'stale'"), insufficient)).not.toContain("HGET', KEYS[3]");
    // The refusal verdict carries no text, by shape.
    expect(script).toMatch(/return \{'insufficient', '', spent, price\}/);
    expect(script).toMatch(/return \{'stale'\}/);
  });

  // A process-local memo invalidation cannot reach another app task, and even
  // a fresh fold can finish AFTER a write on another task lowered the score.
  // So the gross travels with the score REVISION it was folded under
  // (fold-cache.ts bumps it in Redis on every score-lowering write), the
  // script compares it to the current one before charging, and a mismatch is
  // `stale`: the store re-reads and retries once, then gives up without a
  // charge.
  it("hands the script the revision the gross was folded under, as ARGV[9] against KEYS[5]", async () => {
    const store = await loadStore();
    mocks.upstashEval.mockResolvedValueOnce(["charged", "text", 10]);
    await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section");
    const [script, keys, args] = mocks.upstashEval.mock.calls[0];
    expect(keys[4]).toBe("ctf:admin:score-rev");
    expect(keys[5]).toBe("ctf:admin:score-lowering");
    expect(args[8]).toBe(RICH.rev);
    // Checked before anything is charged: the revision AND the in-progress
    // counter (a wipe still running on another task), both before the SADD
    // guard that would charge and before the authoritative price read.
    const stale = script.indexOf("'stale'");
    const sadd = script.indexOf("SADD");
    expect(stale).toBeGreaterThan(-1);
    expect(stale).toBeLessThan(sadd);
    expect(stale).toBeLessThan(script.indexOf("HINCRBY"));
    expect(script.slice(0, sadd)).toMatch(/GET', KEYS\[5\]/);
    expect(script.slice(0, sadd)).toMatch(/GET', KEYS\[6\]/);
  });

  it("refuses as busy — closed, no retry — while a score-lowering operation is running", async () => {
    // hint-balance rejects with ScoreLoweringInProgress when the in-progress
    // counter is up (a reset mid-flight on any app task). Not an affordability
    // answer and not a retry: the operation may take a while, and the
    // contestant is told what is going on.
    const store = await loadStore();
    mocks.hintBalance.mockRejectedValueOnce(Object.assign(new Error("in progress"), { name: "ScoreLoweringInProgress" }));
    expect(await store.hintGate("octocat", "juice-shop")).toEqual({ allowed: false, reason: "busy" });
    mocks.hintBalance.mockRejectedValueOnce(Object.assign(new Error("in progress"), { name: "ScoreLoweringInProgress" }));
    const result = await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section");
    expect(result).toEqual({ ok: false, error: "Scores are being updated. Try again in a moment" });
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });

  it("retries ONCE on a stale verdict, with a fresh gate read, then charges", async () => {
    const store = await loadStore();
    mocks.hintBalance.mockResolvedValueOnce({ gross: 1000, spent: 0, net: 1000, rev: "7" });
    mocks.hintBalance.mockResolvedValueOnce({ gross: 900, spent: 0, net: 900, rev: "8" });
    mocks.upstashEval.mockResolvedValueOnce(["stale"]);
    mocks.upstashEval.mockResolvedValueOnce(["charged", "text", 10]);
    const result = await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section");
    expect(result).toMatchObject({ ok: true, balance: 890 });
    expect(mocks.hintBalance).toHaveBeenCalledTimes(2);
    expect(mocks.upstashEval).toHaveBeenCalledTimes(2);
    expect(mocks.upstashEval.mock.calls[1][2][8]).toBe("8");
  });

  it("refuses a free purchase while a score-lowering operation is running", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue({ ...BASE_SETTINGS, hintCost: 0 });
    mocks.upstashEval.mockResolvedValueOnce(["charged", "text", 0]);
    await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section");
    const [script, , args] = mocks.upstashEval.mock.calls[0];
    expect(args[7]).toBe("");
    expect(args[8]).toBe("");
    // The in-progress counter is checked unconditionally, not only when a
    // revision accompanies a gross: a free rung still writes state a reset
    // may be deleting.
    const guard = "if (tonumber(redis.call('GET', KEYS[6]) or '0') or 0) > 0 then return {'stale'} end";
    expect(script).toContain(guard);
    expect(script.indexOf(guard)).toBeLessThan(script.indexOf("SADD"));
  });

  it("asks again when the gate saw a free event price but the live price is paid", async () => {
    const { REVEAL_SCRIPT } = await loadStore();
    // The earlier price in ARGV[4] may itself be paid (10 -> 0 -> 10), so the
    // guard keys on the live price and the absent gate balance alone.
    expect(REVEAL_SCRIPT).toContain("if price > 0 and (not ARGV[8] or ARGV[8] == '') then");
    expect(REVEAL_SCRIPT).not.toContain("price > 0 and tonumber(ARGV[4]) == 0");
  });

  it("gives up without charging when the second attempt is stale too", async () => {
    const store = await loadStore();
    mocks.upstashEval.mockResolvedValue(["stale"]);
    const result = await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section");
    expect(result).toEqual({ ok: false, error: "Your score changed while buying this hint. Try again" });
    expect(mocks.upstashEval).toHaveBeenCalledTimes(2);
  });

  it("enforces the live hint switch, later-rung quote and zero-price exemption in Lua", async () => {
    const { REVEAL_SCRIPT } = await loadStore();
    expect(REVEAL_SCRIPT).toContain("if redis.call('HGET', KEYS[7], 'hintsEnabled') == '0' then return {'disabled'} end");
    expect(REVEAL_SCRIPT).toContain("if ARGV[16] and ARGV[16] ~= '' and (not ARGV[12] or ARGV[12] == '') then");
    expect(REVEAL_SCRIPT).toContain("if price > 0 and ARGV[8] and ARGV[8] ~= '' and tonumber(ARGV[8]) - spent < price then");
  });

  it("maps the script's disabled verdict to Hints are not enabled", async () => {
    const store = await loadStore();
    mocks.upstashEval.mockResolvedValueOnce(["disabled"]);
    await expect(store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section")).resolves.toEqual({
      ok: false,
      error: "Hints are not enabled",
    });
  });

  it("hands the script no gross when hints are free, so it skips the balance check", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue({ ...BASE_SETTINGS, hintCost: 0 });
    mocks.upstashEval.mockResolvedValueOnce(["charged", "text", 0]);
    await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section");
    const [, , args] = mocks.upstashEval.mock.calls[0];
    expect(args[7]).toBe("");
    expect(args[8]).toBe(""); // no gross, no revision to vouch for
  });

  // #557: the contestant confirmed a price; the charge must be that price or
  // nothing. The quote goes to the script, which compares it to the cost it
  // charges, atomically with the charge.
  it("hands the script the quoted cost the contestant confirmed, and \"\" when none was sent", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue({ ...BASE_SETTINGS, hintCost: 25 });
    mocks.upstashEval.mockResolvedValue(["charged", "text", 25]);
    await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section", { quotedCost: 10 });
    await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section");
    expect(mocks.upstashEval.mock.calls[0][2][11]).toBe("10");
    expect(mocks.upstashEval.mock.calls[1][2][11]).toBe("");
  });

  it("reports the price the script charged, not the one it read before the call", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue({ ...BASE_SETTINGS, hintCost: 10 });
    mocks.upstashEval.mockResolvedValueOnce(["charged", "text", 25, 25]);
    const result = await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section");
    expect(result).toMatchObject({ ok: true, cost: 25 });
    expect(mocks.upstashEval.mock.calls[0][2][12]).toBe(String(store.HINT_COST));
  });

  // The price rose past what the contestant can afford: the gate refuses
  // before the script runs. A stale quote must still come back as the new
  // price to confirm, not as "not enough points" at a price they never saw.
  it("answers repriced, not insufficient, when the gate refuses a stale quote", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue({ ...BASE_SETTINGS, hintCost: 25 });
    mocks.hintBalance.mockResolvedValue({ gross: 20, spent: 0, net: 20 });
    const result = await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section", { quotedCost: 10 });
    expect(result).toEqual({
      ok: false,
      repriced: true,
      cost: 25,
      error: "This hint now costs 25 points. Confirm again to buy it at the new price.",
    });
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });

  it("still says not enough points when the quote matches the price", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue({ ...BASE_SETTINGS, hintCost: 25 });
    mocks.hintBalance.mockResolvedValue({ gross: 20, spent: 0, net: 20 });
    const result = await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section", { quotedCost: 25 });
    expect(result).toMatchObject({ ok: false, forbidden: true });
    expect(result).not.toHaveProperty("repriced");
  });

  it("maps a repriced verdict to a refusal carrying the new price, charging nothing", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue({ ...BASE_SETTINGS, hintCost: 25 });
    mocks.upstashEval.mockResolvedValueOnce(["repriced", "", 25]);
    const result = await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section", { quotedCost: 10 });
    expect(result).toEqual({
      ok: false,
      repriced: true,
      cost: 25,
      spent: 25,
      error: "This hint now costs 25 points. Confirm again to buy it at the new price.",
    });
  });

  it("maps the script's insufficient verdict to the same 403 message, from the spend it saw", async () => {
    const store = await loadStore();
    // The gate saw net 1000 (RICH) — then a parallel purchase landed first and
    // the script read 995 spent against gross 1000: 5 left, 10 asked.
    mocks.upstashEval.mockResolvedValueOnce(["insufficient", "", "995"]);
    const result = await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section");
    expect(result).toEqual({
      ok: false,
      forbidden: true,
      error: "Not enough points: this hint costs 10 and you have 5",
    });
  });

  it("reports no balance for a preview — nothing was charged and nothing was read", async () => {
    const store = await loadStore();
    mocks.upstashEval.mockResolvedValueOnce(["preview", "text", "0"]);
    const result = await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section", { dryRun: true });
    expect(result).toEqual({ ok: true, hint: "text", alreadyOwned: false, spent: 0, cost: 10, dryRun: true });
    expect(mocks.hintBalance).not.toHaveBeenCalled();
  });

  // A classic rung's price comes from its OWN cost hash field, not the
  // event-wide fallback, and the level travels as the ladder field and the
  // previous-rung purchase key.
  it("prices each classic rung from its own cost hash", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue({ ...BASE_SETTINGS, hintCost: 10 });
    classicHintRead(7);
    mocks.upstashEval.mockResolvedValueOnce(["charged", "Second rung.", 7, "7"]);
    const result = await store.revealHint("octocat", "classic", "web-robots-only", { level: 2 });
    expect(result).toMatchObject({ ok: true, hint: "Second rung.", cost: 7, spent: 7 });
    const [script, keys, args] = mocks.upstashEval.mock.calls[0];
    expect(script).toBeTruthy();
    expect(keys[8]).toBe("ctf:classic:hintcosts");
    expect(keys[9]).toBe("ctf:hints:cost:octocat");
    expect(args[0]).toBe("web-robots-only#2"); // the cost-hash field
    expect(args[11]).toBe(""); // no confirmed quote -> the script resolves it
    expect(args[15]).toBe("classic/web-robots-only"); // the previous rung
  });

  it("judges a rung without an explicit price by the live event price at the gate", async () => {
    const store = await loadStore();
    // The page/config read sees 10, the gate's own read sees the organizer's
    // lowered 5. The rung has no price of its own, so affordability must use 5.
    mocks.getAdminSettings
      .mockResolvedValueOnce({ ...BASE_SETTINGS, hintCost: 10 })
      .mockResolvedValueOnce({ ...BASE_SETTINGS, hintCost: 5 });
    classicHintRead();
    mocks.hintBalance.mockResolvedValueOnce({ gross: 7, spent: 0, net: 7, rev: "0" });
    mocks.upstashEval.mockResolvedValueOnce(["charged", "text", 5, "5"]);
    await expect(store.revealHint("octocat", "classic", "web-robots-only")).resolves.toMatchObject({
      ok: true,
      cost: 5,
    });
    expect(mocks.upstashEval).toHaveBeenCalledOnce();
  });

  it("lets the script refuse an explicit rung the contestant cannot afford", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue({ ...BASE_SETTINGS, hintCost: 5 });
    classicHintRead(7);
    mocks.hintBalance.mockResolvedValueOnce({ gross: 6, spent: 0, net: 6, rev: "0" });
    mocks.upstashEval.mockResolvedValueOnce(["insufficient", "", 0, 7]);
    await expect(store.revealHint("octocat", "classic", "web-robots-only")).resolves.toEqual({
      ok: false,
      forbidden: true,
      error: "Not enough points: this hint costs 7 and you have 6",
    });
    expect(mocks.upstashEval).toHaveBeenCalledOnce();
  });

  it("does not refuse an explicit rung from the earlier price when the live one was lowered", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue({ ...BASE_SETTINGS, hintCost: 5 });
    // The request read the rung at 10; the script's live read sees 5. The
    // short balance must reach the script rather than be refused at 10.
    classicHintRead(10);
    mocks.hintBalance.mockResolvedValueOnce({ gross: 6, spent: 0, net: 6, rev: "0" });
    mocks.upstashEval.mockResolvedValueOnce(["charged", "text", 5, "5"]);
    await expect(store.revealHint("octocat", "classic", "web-robots-only")).resolves.toMatchObject({
      ok: true,
      cost: 5,
    });
    expect(mocks.upstashEval).toHaveBeenCalledOnce();
  });

  it("refuses a stale confirmed quote as repriced, charging nothing", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue({ ...BASE_SETTINGS, hintCost: 10 });
    classicHintRead(7);
    mocks.upstashEval.mockResolvedValueOnce(["repriced", "", 0, "7"]);
    const result = await store.revealHint("octocat", "classic", "web-robots-only", { level: 2, quotedCost: 4 });
    expect(result).toEqual({
      ok: false,
      repriced: true,
      cost: 7,
      error: "This hint now costs 7 points. Confirm again to buy it at the new price.",
    });
    const [, , args] = mocks.upstashEval.mock.calls[0];
    expect(args[11]).toBe("4");
  });

  it("reports the live price when an unquoted rung price rises before EVAL and balance is insufficient", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue({ ...BASE_SETTINGS, hintCost: 10 });
    classicHintRead(5);
    // Gate saw price 5 and balance 10; before EVAL, organizer raised rung price to 15.
    mocks.hintBalance.mockResolvedValueOnce({ gross: 10, spent: 0, net: 10, rev: "0" });
    mocks.upstashEval.mockResolvedValueOnce(["insufficient", "", "0", "15"]);
    const result = await store.revealHint("octocat", "classic", "web-robots-only", { level: 2 });
    expect(result).toEqual({
      ok: false,
      forbidden: true,
      error: "Not enough points: this hint costs 15 and you have 10",
    });
  });

  it("maps the script's order verdict to a forbidden refusal", async () => {
    const store = await loadStore();
    classicHintRead(7);
    mocks.upstashEval.mockResolvedValueOnce(["order", "", 0, "0"]);
    await expect(store.revealHint("octocat", "classic", "web-robots-only", { level: 2 })).resolves.toEqual({
      ok: false,
      forbidden: true,
      error: "Buy the previous hint first",
    });
  });

  it("refuses a level above 1 for the single-hint targets, reading nothing", async () => {
    const store = await loadStore();
    await expect(store.revealHint("octocat", "juice-shop", "Challenge-1", { level: 2 })).resolves.toEqual({
      ok: false,
      missing: true,
      error: "No hint available for this challenge",
    });
    expect(mocks.upstashEval).not.toHaveBeenCalled();
    expect(mocks.upstashPipeline).not.toHaveBeenCalled();
  });

  it("degrades to a friendly error when Upstash fails", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = await loadStore();
    mocks.upstashEval.mockRejectedValueOnce(new Error("upstash down"));
    const result = await store.revealHint("octocat", "juice-shop", "Challenge-1");
    expect(result).toEqual({ ok: false, error: "Hint reveal failed. Try again" });
    consoleError.mockRestore();
  });
});

// The anti-burner gate: a throwaway account can eat the hint penalty and relay
// the text, so price alone can't stop hint farming — earned progress can.
describe("hintGate", () => {
  const settings = (over: Record<string, unknown> = {}) => ({
    paused: false,
    hintsEnabled: null,
    hintCost: null,
    hintsMinSolves: 1,
    hintsUnlockAfterMin: 0,
    scoringStartsAt: null,
    updatedBy: null,
    updatedAt: null,
    ...over,
  });
  /** HKEYS reply for ctf:solves:<target>: fields are `<author>:<challengeId>`. */
  const solves = (...fields: string[]) => mocks.upstashPipeline.mockResolvedValueOnce([{ result: fields }]);

  it("refuses outright when the secure-development module is disabled", async () => {
    const store = await loadStore();
    mocks.isModuleLive.mockImplementation(async (id) => id !== "secure-development");
    mocks.getAdminSettings.mockResolvedValue(settings({ hintsMinSolves: 0, hintsEnabled: true }));
    expect(await store.hintGate("octocat", "juice-shop")).toEqual({ allowed: false, reason: "disabled" });
    // Refuses on the module answer alone — makes no second read (settings or
    // Redis) once that answer is known.
    expect(mocks.getAdminSettings).not.toHaveBeenCalled();
    expect(mocks.upstashPipeline).not.toHaveBeenCalled();
  });

  // The module read fails OPEN to the deployment default inside
  // enabled-modules.ts on a settings-read failure — but that fallback lives
  // INSIDE isModuleLive. An unexpected throw escaping that wrapper (a bug, an
  // infra error) is a different case, and must not be swallowed into "live":
  // no charge may run and no hint may be revealed off the back of it.
  it("propagates a rejected live-module lookup instead of treating it as live", async () => {
    const store = await loadStore();
    mocks.isModuleLive.mockRejectedValueOnce(new Error("settings unreachable"));
    await expect(store.hintGate("alice", "classic")).rejects.toThrow("settings unreachable");
    // Bails before the config read — the gate never reaches resolveHintConfig.
    expect(mocks.getAdminSettings).not.toHaveBeenCalled();
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });

  it("charges nothing when the live-module lookup rejects", async () => {
    const store = await loadStore();
    classicHintRead();
    mocks.isModuleLive.mockRejectedValueOnce(new Error("settings unreachable"));
    await expect(store.revealHint("alice", "classic", "web-robots-only")).rejects.toThrow(
      "settings unreachable",
    );
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });

  // #566: a paid reveal is a scoring action — it lowers the buyer's net — so
  // it closes with the scoring window exactly as a flag or quiz submit does.
  // Checked right after "hints on" and before the time/progress/affordability
  // gates: a closed event answers "closed", not "solve more" or "not enough".
  // Order matters for cost too — no fold is read for a refusal the schedule
  // already made. The ONE exemption: an already-owned hint stays viewable
  // (a re-view charges nothing, so there is nothing to freeze).
  describe("scoring window (#566)", () => {
    it("refuses while scoring is manually paused, before reading progress or balance", async () => {
      const store = await loadStore();
      mocks.getAdminSettings.mockResolvedValue(settings({ paused: true, hintsMinSolves: 1, hintCost: 10 }));
      expect(await store.hintGate("octocat", "classic")).toEqual({ allowed: false, reason: "paused" });
      expect(mocks.upstashPipeline).not.toHaveBeenCalled();
      expect(mocks.hintBalance).not.toHaveBeenCalled();
    });

    it("refuses with `ended` once the scheduled scoring end has passed", async () => {
      const store = await loadStore();
      mocks.getAdminSettings.mockResolvedValue(
        settings({
          hintsMinSolves: 0,
          hintCost: 10,
          scoringStartsAt: new Date(Date.now() - 7_200_000).toISOString(),
          scoringEndsAt: new Date(Date.now() - 60_000).toISOString(),
        }),
      );
      expect(await store.hintGate("octocat", "classic")).toEqual({ allowed: false, reason: "ended" });
      expect(mocks.hintBalance).not.toHaveBeenCalled();
    });

    it("does NOT refuse before launch — the route's launch lock owns that case (#464)", async () => {
      // `scoringStartsAt: null` is every other test's default here; an admin
      // preview and a not-yet-launched box must keep working as before.
      const store = await loadStore();
      mocks.getAdminSettings.mockResolvedValue(settings({ hintsMinSolves: 0, hintCost: 0, scoringStartsAt: null }));
      expect(await store.hintGate("octocat", "classic")).toEqual({ allowed: true });
    });

    it("lets an already-owned hint through while paused — a re-view charges nothing", async () => {
      const store = await loadStore();
      mocks.getAdminSettings.mockResolvedValue(settings({ paused: true, hintsMinSolves: 0, hintCost: 10 }));
      mocks.upstashPipeline.mockResolvedValueOnce([{ result: 1 }]); // SISMEMBER: owned
      expect(await store.hintGate("octocat", "classic", { id: "web" })).toEqual({ allowed: true });
      expect(mocks.hintBalance).not.toHaveBeenCalled();
    });

    it("still refuses an UNOWNED hint while paused when the caller names it", async () => {
      const store = await loadStore();
      mocks.getAdminSettings.mockResolvedValue(settings({ paused: true, hintsMinSolves: 0, hintCost: 10 }));
      mocks.upstashPipeline.mockResolvedValueOnce([{ result: 0 }]); // SISMEMBER: not owned
      expect(await store.hintGate("octocat", "classic", { id: "web" })).toEqual({ allowed: false, reason: "paused" });
    });

    it("gives the end precedence over the freeze — both at once is still the end (CodeRabbit #568)", async () => {
      const store = await loadStore();
      mocks.getAdminSettings.mockResolvedValue(
        settings({
          paused: true,
          hintsMinSolves: 0,
          hintCost: 10,
          scoringStartsAt: new Date(Date.now() - 7_200_000).toISOString(),
          scoringEndsAt: new Date(Date.now() - 60_000).toISOString(),
        }),
      );
      expect(await store.hintGate("octocat", "classic")).toEqual({ allowed: false, reason: "ended" });
    });

    // The gate's check is a separate round-trip, so the SCRIPT re-checks the
    // window at the charge boundary (CodeRabbit #568): it gets the scheduled
    // end as epoch ms (ARGV[10]) to compare against Redis's own clock, and
    // the settings hash (KEYS[7]) for the live `paused` flag.
    it("hands the script the scheduled end as ARGV[10] and the settings hash as KEYS[7], lock keys after it", async () => {
      const store = await loadStore();
      const endsAt = new Date(Date.now() + 3_600_000).toISOString();
      mocks.getAdminSettings.mockResolvedValue(settings({ hintsMinSolves: 0, scoringEndsAt: endsAt }));
      classicHintRead();
      mocks.upstashEval.mockResolvedValueOnce(["charged", "text", 10]);
      await store.revealHint("octocat", "classic", "web-robots-only");
      const [script, keys, args] = mocks.upstashEval.mock.calls[0];
      expect(keys[6]).toBe("ctf:admin:settings");
      expect(keys[6]).toBe(store.HINT_SETTINGS_KEY);
      expect(args[9]).toBe(String(Date.parse(endsAt)));
      // The lock loop starts AFTER the settings key and the records key.
      expect(script).toContain("for i = 11, #KEYS");
      expect(script).toMatch(/HGET', KEYS\[7\], 'paused'/);
      expect(script).toContain("redis.call('TIME')");
      // Checked before the spend is read and before the text is read.
      const closed = script.indexOf("'closed'");
      expect(closed).toBeGreaterThan(-1);
      // The spend read (for an owned re-view's total) precedes it; the text
      // read and every write follow it.
      expect(closed).toBeLessThan(script.indexOf("SADD"));
      expect(closed).toBeLessThan(script.lastIndexOf("HGET', KEYS[3]"));
    });

    it("hands the script an empty ARGV[10] when no end is scheduled", async () => {
      const store = await loadStore();
      classicHintRead();
      mocks.upstashEval.mockResolvedValueOnce(["charged", "text", 10]);
      await store.revealHint("octocat", "classic", "web-robots-only");
      expect(mocks.upstashEval.mock.calls[0][2][9]).toBe("");
    });

    it("maps the script's `closed` verdict to the same two messages, as forbidden", async () => {
      const store = await loadStore();
      classicHintRead();
      mocks.upstashEval.mockResolvedValueOnce(["closed", "ended"]);
      expect(await store.revealHint("octocat", "classic", "web-robots-only")).toEqual({
        ok: false,
        forbidden: true,
        error: "Scoring has closed — the event has ended, so hints can no longer be bought",
      });
      classicHintRead();
      mocks.upstashEval.mockResolvedValueOnce(["closed", "paused"]);
      expect(await store.revealHint("octocat", "classic", "web-robots-only")).toEqual({
        ok: false,
        forbidden: true,
        error: "Scoring is paused right now — hints can't be bought until it resumes",
      });
    });

    it("exempts an admin dry run — the preview happens exactly while scoring is closed", async () => {
      const store = await loadStore();
      mocks.getAdminSettings.mockResolvedValue(settings({ paused: true, hintsMinSolves: 1, hintCost: 10 }));
      expect(await store.hintGate("octocat", "classic", { dryRun: true })).toEqual({ allowed: true });
    });

    it("revealHint words the two closures apart and charges nothing", async () => {
      const store = await loadStore();
      mocks.getAdminSettings.mockResolvedValue(settings({ paused: true, hintsMinSolves: 0, hintCost: 10 }));
      classicHintRead();
      mocks.upstashPipeline.mockResolvedValueOnce([{ result: 0 }]); // SISMEMBER in the gate: not owned
      const paused = await store.revealHint("octocat", "classic", "web");
      expect(paused).toEqual({ ok: false, forbidden: true, error: "Scoring is paused right now — hints can't be bought until it resumes" });
      mocks.getAdminSettings.mockResolvedValue(
        settings({
          hintsMinSolves: 0,
          hintCost: 10,
          scoringStartsAt: new Date(Date.now() - 7_200_000).toISOString(),
          scoringEndsAt: new Date(Date.now() - 60_000).toISOString(),
        }),
      );
      classicHintRead();
      mocks.upstashPipeline.mockResolvedValueOnce([{ result: 0 }]);
      const ended = await store.revealHint("octocat", "classic", "web");
      expect(ended).toEqual({ ok: false, forbidden: true, error: "Scoring has closed — the event has ended, so hints can no longer be bought" });
      expect(mocks.upstashEval).not.toHaveBeenCalled();
    });
  });

  it("blocks an account with no solves on the target (the burner case)", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue(settings());
    solves("someone-else:challenge-1");
    expect(await store.hintGate("burner", "juice-shop")).toEqual({
      allowed: false,
      reason: "no-progress",
      needed: 1,
      have: 0,
    });
  });

  it("allows an account that has earned a solve on that target", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue(settings());
    solves("octocat:challenge-1", "other:challenge-2");
    expect(await store.hintGate("octocat", "juice-shop")).toEqual({ allowed: true, balance: RICH });
  });

  it("matches the login case-insensitively (GitHub logins are)", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue(settings());
    solves("OctoCat:challenge-1");
    expect(await store.hintGate("octocat", "juice-shop")).toEqual({ allowed: true, balance: RICH });
  });

  it("counts solves per target, so progress elsewhere does not unlock this one", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue(settings({ hintsMinSolves: 2 }));
    solves("octocat:challenge-1"); // only one on this target
    expect(await store.hintGate("octocat", "juice-shop")).toMatchObject({
      allowed: false,
      reason: "no-progress",
      needed: 2,
      have: 1,
    });
  });

  it("locks every hint until the time phase opens", async () => {
    const store = await loadStore();
    const startsAt = new Date(Date.now() - 10 * 60_000).toISOString(); // started 10m ago
    mocks.getAdminSettings.mockResolvedValue(settings({ hintsUnlockAfterMin: 60, scoringStartsAt: startsAt }));
    const gate = await store.hintGate("octocat", "juice-shop");
    expect(gate).toMatchObject({ allowed: false, reason: "locked" });
    // Locked short-circuits before any solve lookup.
    expect(mocks.upstashPipeline).not.toHaveBeenCalled();
  });

  it("opens once the unlock delay has elapsed", async () => {
    const store = await loadStore();
    const startsAt = new Date(Date.now() - 90 * 60_000).toISOString(); // started 90m ago
    mocks.getAdminSettings.mockResolvedValue(settings({ hintsUnlockAfterMin: 60, scoringStartsAt: startsAt }));
    solves("octocat:challenge-1");
    expect(await store.hintGate("octocat", "juice-shop")).toEqual({ allowed: true, balance: RICH });
  });

  it("ignores the time phase when no scoring start is configured", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue(settings({ hintsUnlockAfterMin: 60, scoringStartsAt: null }));
    solves("octocat:challenge-1");
    expect(await store.hintGate("octocat", "juice-shop")).toEqual({ allowed: true, balance: RICH });
  });

  it("skips the progress gate entirely when hintsMinSolves is 0", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue(settings({ hintsMinSolves: 0 }));
    expect(await store.hintGate("burner", "juice-shop")).toEqual({ allowed: true, balance: RICH });
    expect(mocks.upstashPipeline).not.toHaveBeenCalled();
  });

  it("fails CLOSED when the solve lookup errors — a hint is a paid reveal", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue(settings());
    mocks.upstashPipeline.mockRejectedValueOnce(new Error("upstash down"));
    expect(await store.hintGate("octocat", "juice-shop")).toMatchObject({ allowed: false, reason: "no-progress" });
    consoleError.mockRestore();
  });

  it("revealHint enforces the gate and never reaches the charge script", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue(settings());
    solves("someone-else:challenge-1");
    const result = await store.revealHint("burner", "juice-shop", "Challenge-5-Admin-Section");
    expect(result).toMatchObject({ ok: false, forbidden: true });
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });

  // ── affordability (#553) ────────────────────────────────────────────────
  //
  // A hint's price used to be charged regardless of the contestant's score:
  // the leaderboard floors the net at 0, so a contestant at 5 pts could buy a
  // 10-pt hint, show 0, and have the other 5 pts quietly forgiven. The gate
  // now refuses what cannot be paid for, against the folded all-module total
  // net of spend (hint-balance.ts) — the same figure the board shows.
  it("refuses a hint the contestant cannot afford, naming the price and the balance", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue(settings({ hintsMinSolves: 0 }));
    mocks.hintBalance.mockResolvedValue({ gross: 20, spent: 15, net: 5 });
    expect(await store.hintGate("octocat", "juice-shop")).toEqual({
      allowed: false,
      reason: "insufficient",
      needed: 10,
      have: 5,
    });
  });

  it("allows a hint the contestant can exactly afford, and hands the balance on", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue(settings({ hintsMinSolves: 0 }));
    const exact = { gross: 30, spent: 20, net: 10 };
    mocks.hintBalance.mockResolvedValue(exact);
    expect(await store.hintGate("octocat", "juice-shop")).toEqual({ allowed: true, balance: exact });
  });

  it("clamps a negative balance to 0 in the refusal — nobody is told they owe points", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue(settings({ hintsMinSolves: 0 }));
    mocks.hintBalance.mockResolvedValue({ gross: 0, spent: 10, net: -10 });
    expect(await store.hintGate("octocat", "juice-shop")).toMatchObject({ reason: "insufficient", have: 0 });
  });

  it("checks affordability against the organizer's configured price, not the baked default", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue(settings({ hintsMinSolves: 0, hintCost: 25 }));
    mocks.hintBalance.mockResolvedValue({ gross: 20, spent: 0, net: 20 });
    expect(await store.hintGate("octocat", "juice-shop")).toMatchObject({ reason: "insufficient", needed: 25, have: 20 });
  });

  it("skips the balance read when hints are free (cost 0)", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue(settings({ hintsMinSolves: 0, hintCost: 0 }));
    expect(await store.hintGate("octocat", "juice-shop")).toEqual({ allowed: true });
    expect(mocks.hintBalance).not.toHaveBeenCalled();
  });

  it("runs the progress gate first, so a burner is told about solves, not points", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue(settings());
    solves("someone-else:challenge-1");
    expect(await store.hintGate("burner", "juice-shop")).toMatchObject({ reason: "no-progress" });
    expect(mocks.hintBalance).not.toHaveBeenCalled();
  });

  it("does not read the balance for a preview — nothing is being bought", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue(settings({ hintsMinSolves: 0 }));
    expect(await store.hintGate("octocat", "juice-shop", { dryRun: true })).toEqual({ allowed: true });
    expect(mocks.hintBalance).not.toHaveBeenCalled();
  });

  it("fails CLOSED when the balance lookup errors — as `unavailable`, never a fabricated balance", async () => {
    // A fold or Redis failure must refuse (a hint is a paid reveal), but
    // "you have 0" would be an invented figure: the contestant may well have
    // the points, the server just could not verify it. A distinct reason,
    // and a retry-oriented message downstream.
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue(settings({ hintsMinSolves: 0 }));
    mocks.hintBalance.mockRejectedValueOnce(new Error("scorer down"));
    expect(await store.hintGate("octocat", "juice-shop")).toEqual({ allowed: false, reason: "unavailable" });
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("revealHint reports an unverifiable balance as a retry, not as a shortfall, before the charge script", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue(settings({ hintsMinSolves: 0 }));
    mocks.hintBalance.mockRejectedValueOnce(new Error("scorer down"));
    const result = await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section");
    expect(result).toEqual({ ok: false, error: "Couldn't check your score right now. Try again" });
    expect(mocks.upstashEval).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  // A reveal of a hint ALREADY BOUGHT charges nothing (the script's `owned`
  // branch), so the price must not stand in its way: with the id in hand the
  // gate checks ownership when the balance is short, and lets an owned hint
  // through. Without an id (no specific hint) it stays a plain refusal.
  it("lets an owned hint through the affordability gate — a re-view is free, not a purchase", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue(settings({ hintsMinSolves: 0 }));
    const broke = { gross: 20, spent: 15, net: 5 };
    mocks.hintBalance.mockResolvedValue(broke);
    mocks.upstashPipeline.mockResolvedValueOnce([{ result: 1 }]); // SISMEMBER: owned
    expect(await store.hintGate("octocat", "juice-shop", { id: "Challenge-5-Admin-Section" })).toEqual({
      allowed: true,
      balance: broke,
    });
    expect(mocks.upstashPipeline).toHaveBeenCalledWith([
      ["SISMEMBER", "ctf:user:octocat:hints", "juice-shop/Challenge-5-Admin-Section"],
    ]);
  });

  it("still refuses an unowned hint when the id is given and the balance is short", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue(settings({ hintsMinSolves: 0 }));
    mocks.hintBalance.mockResolvedValue({ gross: 20, spent: 15, net: 5 });
    mocks.upstashPipeline.mockResolvedValueOnce([{ result: 0 }]); // SISMEMBER: not owned
    expect(await store.hintGate("octocat", "juice-shop", { id: "Challenge-5-Admin-Section" })).toMatchObject({
      allowed: false,
      reason: "insufficient",
    });
  });

  it("refuses when the ownership check itself fails — closed, like every other hint read", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue(settings({ hintsMinSolves: 0 }));
    mocks.hintBalance.mockResolvedValue({ gross: 20, spent: 15, net: 5 });
    mocks.upstashPipeline.mockResolvedValueOnce([{ error: "NOAUTH" }]);
    expect(await store.hintGate("octocat", "juice-shop", { id: "Challenge-5-Admin-Section" })).toMatchObject({
      allowed: false,
      reason: "insufficient",
    });
    consoleError.mockRestore();
  });

  it("revealHint refuses an unaffordable hint as forbidden, with a plain message, before the charge script", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue(settings({ hintsMinSolves: 0 }));
    mocks.hintBalance.mockResolvedValue({ gross: 20, spent: 15, net: 5 });
    mocks.upstashPipeline.mockResolvedValueOnce([{ result: 0 }]); // not owned
    const result = await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section");
    expect(result).toEqual({
      ok: false,
      forbidden: true,
      error: "Not enough points: this hint costs 10 and you have 5",
    });
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });
});

describe("runtime hint override", () => {
  it("charges the overridden cost when set", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue({
      paused: false,
      hintsEnabled: null,
      hintCost: 25,
      hintsMinSolves: 0,
      hintsUnlockAfterMin: 0,
      scoringStartsAt: null,
      updatedBy: null,
      updatedAt: null,
    });
    mocks.upstashEval.mockResolvedValue(["charged", "the hint", 25]);
    const r = await store.revealHint("alice", "juice-shop", "Challenge-1-X");
    expect(r).toMatchObject({ ok: true, spent: 25 });
    const [, , args] = mocks.upstashEval.mock.calls[0];
    expect(args).toContain(25);
  });

  it("honors an enabled=false override even when the env default is on", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue({
      paused: false,
      hintsEnabled: false,
      hintCost: null,
      updatedBy: null,
      updatedAt: null,
    });
    const r = await store.revealHint("alice", "juice-shop", "Challenge-1-X");
    expect(r).toEqual({ ok: false, error: "Hints are not enabled" });
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });

  it("falls back to the baked default when no override is present", async () => {
    const store = await loadStore();
    mocks.getAdminSettings.mockResolvedValue({
      paused: false,
      hintsEnabled: null,
      hintCost: null,
      hintsMinSolves: 0,
      hintsUnlockAfterMin: 0,
      scoringStartsAt: null,
      updatedBy: null,
      updatedAt: null,
    });
    mocks.upstashEval.mockResolvedValue(["charged", "the hint", 10]);
    const r = await store.revealHint("alice", "juice-shop", "Challenge-1-X");
    expect(r).toMatchObject({ ok: true, spent: 10 });
  });
});

describe("isHintTarget", () => {
  it("accepts classic as a hint target", async () => {
    const store = await loadStore();
    expect(store.isHintTarget("classic")).toBe(true);
  });

  it("rejects a similar-looking string", async () => {
    const store = await loadStore();
    expect(store.isHintTarget("hints:classic")).toBe(false);
  });
});

describe("getClassicHintIds", () => {
  it("returns the HKEYS of ctf:classic:hints when the classic module is enabled", async () => {
    const store = await loadStore();
    mocks.isModuleLive.mockImplementation(async (id) => id === "classic");
    mocks.upstashPipeline.mockResolvedValueOnce([{ result: ["sql-injection-1"] }]);
    expect(await store.getClassicHintIds()).toEqual(["sql-injection-1"]);
    expect(mocks.upstashPipeline).toHaveBeenCalledWith([["HKEYS", "ctf:classic:hints"]]);
  });

  it("returns [] when the classic module is disabled", async () => {
    const store = await loadStore();
    mocks.isModuleLive.mockResolvedValue(false);
    expect(await store.getClassicHintIds()).toEqual([]);
    expect(mocks.upstashPipeline).not.toHaveBeenCalled();
  });

  // resolveHintConfig() (→ getAdminSettings) runs INSIDE the try, so a
  // settings-read rejection degrades to [] instead of rejecting the
  // Promise.all the /flags page runs it under.
  it("degrades to [] when the settings read (resolveHintConfig) rejects", async () => {
    const store = await loadStore();
    mocks.isModuleLive.mockImplementation(async (id) => id === "classic");
    mocks.getAdminSettings.mockRejectedValueOnce(new Error("upstash down"));
    await expect(store.getClassicHintIds()).resolves.toEqual([]);
    expect(mocks.upstashPipeline).not.toHaveBeenCalled();
  });
});

describe("getViewerHints", () => {
  it("resolves bought hints with their texts, grouped by app", async () => {
    const store = await loadStore();
    mocks.upstashPipeline
      .mockResolvedValueOnce([
        { result: ["juice-shop/Challenge-5-Admin-Section", "dvwa/brute-low"] },
        { result: "20" },
      ])
      .mockResolvedValueOnce([{ result: "Admin hint." }, { result: "Brute hint." }]);
    const result = await store.getViewerHints("octocat");
    expect(result).toEqual({
      purchased: {
        "juice-shop": { "Challenge-5-Admin-Section": "Admin hint." },
        dvwa: { "brute-low": "Brute hint." },
      },
      classic: {},
      classicLevels: {},
      spent: 20,
      count: 2,
    });
  });

  // Proves the parse routes "classic/<id>" into its own bucket rather than
  // `purchased`, beside a member that goes to `purchased`.
  it("buckets a purchased classic hint into its own bucket, beside a secure-development one", async () => {
    const store = await loadStore();
    mocks.upstashPipeline
      .mockResolvedValueOnce([
        { result: ["classic/web-robots-only", "juice-shop/Challenge-5-Admin-Section"] },
        { result: "20" },
      ])
      .mockResolvedValueOnce([{ result: "Look at robots.txt." }, { result: "Admin hint." }]);
    const result = await store.getViewerHints("octocat");
    expect(result).toEqual({
      purchased: { "juice-shop": { "Challenge-5-Admin-Section": "Admin hint." } },
      classic: { "web-robots-only": "Look at robots.txt." },
      classicLevels: { "web-robots-only": { 1: "Look at robots.txt." } },
      spent: 20,
      count: 2,
    });
  });

  it("maps a level-2 classic purchase into classicLevels, keeping classic level-1 only", async () => {
    const store = await loadStore();
    mocks.upstashPipeline
      .mockResolvedValueOnce([{ result: ["classic/web-robots-only", "classic/web-robots-only#2"] }, { result: "15" }])
      .mockResolvedValueOnce([{ result: "first rung" }, { result: "second rung" }]);
    const result = await store.getViewerHints("octocat");
    expect(result).toEqual({
      purchased: {},
      classic: { "web-robots-only": "first rung" },
      classicLevels: { "web-robots-only": { 1: "first rung", 2: "second rung" } },
      spent: 15,
      count: 2,
    });
  });

  it("keeps __proto__ purchases prototype-free so unowned viewers never inherit owned text", async () => {
    const store = await loadStore();
    mocks.upstashPipeline
      .mockResolvedValueOnce([{ result: ["classic/__proto__", "classic/__proto__#2"] }, { result: "20" }])
      .mockResolvedValueOnce([{ result: "secret rung 1" }, { result: "secret rung 2" }]);
    const buyer = await store.getViewerHints("buyer");
    expect(Object.getPrototypeOf(buyer.classicLevels)).toBeNull();
    expect(Object.getPrototypeOf(buyer.classicLevels["__proto__"])).toBeNull();
    expect(Object.hasOwn(Object.prototype, "1")).toBe(false);
    expect(Object.hasOwn(Object.prototype, "2")).toBe(false);

    mocks.upstashPipeline.mockResolvedValueOnce([{ result: [] }, { result: null }]);
    const otherViewer = await store.getViewerHints("other");
    expect(Object.hasOwn(otherViewer.classicLevels, "__proto__")).toBe(false);
    expect(otherViewer.classicLevels["__proto__"]).toBeUndefined();
  });

  it("still counts a purchase whose hint text was later deleted", async () => {
    const store = await loadStore();
    mocks.upstashPipeline
      .mockResolvedValueOnce([{ result: ["juice-shop/Challenge-Gone"] }, { result: "10" }])
      .mockResolvedValueOnce([{ result: null }]);
    const result = await store.getViewerHints("octocat");
    expect(result).toEqual({ purchased: {}, classic: {}, classicLevels: {}, spent: 10, count: 1 });
  });

  it("skips malformed members and unknown apps", async () => {
    const store = await loadStore();
    mocks.upstashPipeline.mockResolvedValueOnce([
      { result: ["no-slash", "not-an-app/Challenge-1"] },
      { result: null },
    ]);
    const result = await store.getViewerHints("octocat");
    expect(result).toEqual({ purchased: {}, classic: {}, classicLevels: {}, spent: 0, count: 0 });
    expect(mocks.upstashPipeline).toHaveBeenCalledTimes(1);
  });

  it("returns zeros when hints are not enabled", async () => {
    const store = await loadStore(false);
    expect(await store.getViewerHints("octocat")).toEqual({
      purchased: {},
      classic: {},
      classicLevels: {},
      spent: 0,
      count: 0,
    });
    expect(mocks.upstashPipeline).not.toHaveBeenCalled();
  });
});

describe("getHintPenalties", () => {
  it("parses the spent hash into a login → points map", async () => {
    const store = await loadStore();
    mocks.upstashPipeline.mockResolvedValueOnce([{ result: ["octocat", "30", "dcotelo", "10"] }]);
    const penalties = await store.getHintPenalties();
    expect(penalties).toEqual(new Map([["octocat", 30], ["dcotelo", 10]]));
  });

  it("drops non-numeric and non-positive values", async () => {
    const store = await loadStore();
    mocks.upstashPipeline.mockResolvedValueOnce([{ result: ["a", "oops", "b", "0", "c", "10"] }]);
    expect(await store.getHintPenalties()).toEqual(new Map([["c", 10]]));
  });

  it.each([
    ["missing reply", []],
    ["null result", [{ result: null }]],
    ["truncated hash", [{ result: ["octocat"] }]],
  ])("rejects %s when requireComplete is true", async (_what, replies) => {
    const store = await loadStore();
    mocks.upstashPipeline.mockResolvedValueOnce(replies);
    await expect(store.getHintPenalties(true)).rejects.toThrow("Incomplete hint penalties");
    if (replies.length > 0) {
      mocks.upstashPipeline.mockResolvedValueOnce(replies);
      expect(await store.getHintPenalties()).toEqual(new Map());
    }
  });

  it.each([
    ["non-numeric", ["octocat", "oops"]],
    ["blank", ["octocat", "   "]],
    ["negative", ["octocat", "-10"]],
    ["non-string value", ["octocat", 10]],
    ["non-string field", [42, "10"]],
  ])("rejects %s entries when requireComplete is true", async (_what, result) => {
    const store = await loadStore();
    mocks.upstashPipeline.mockResolvedValueOnce([{ result }]);
    await expect(store.getHintPenalties(true)).rejects.toThrow("Invalid hint penalty");
  });

  it("allows explicit zero spend when requireComplete is true", async () => {
    const store = await loadStore();
    mocks.upstashPipeline.mockResolvedValueOnce([{ result: ["octocat", "0", "dcotelo", "10"] }]);
    expect(await store.getHintPenalties(true)).toEqual(new Map([["dcotelo", 10]]));
  });

  it("returns an empty map when hints are not enabled", async () => {
    const store = await loadStore(false);
    expect(await store.getHintPenalties()).toEqual(new Map());
    expect(mocks.upstashPipeline).not.toHaveBeenCalled();
  });

  // #523: an errored read of the spend hash is not "nobody bought a hint".
  it("throws when the spent-hash read fails, instead of reading it as no penalties", async () => {
    const store = await loadStore();
    mocks.upstashPipeline.mockResolvedValueOnce([{ error: "WRONGTYPE" }]);
    await expect(store.getHintPenalties()).rejects.toThrow(/hint penalties/);
  });
});

describe("classic hint lookups never read the text hash", () => {
  const textReads = new Set(["HGET", "HMGET", "HGETALL"]);

  function expectNoTextRead(commands: (string | number)[][]) {
    for (const [op, key] of commands) {
      if (key === "ctf:classic:hints") expect(textReads.has(String(op))).toBe(false);
    }
  }

  it("prices a reveal with HEXISTS and the cost hash alone", async () => {
    const store = await loadStore();
    classicHintRead(25);
    mocks.upstashEval.mockResolvedValueOnce(["charged", "text", 25]);
    await store.revealHint("octocat", "classic", "web-robots-only");
    const commands = mocks.upstashPipeline.mock.calls.flatMap(([batch]) => batch);
    expect(commands).toContainEqual(["HEXISTS", "ctf:classic:hints", "web-robots-only"]);
    expect(commands).toContainEqual(["HGET", "ctf:classic:hintcosts", "web-robots-only"]);
    expectNoTextRead(commands);
  });

  // The price/existence gate runs before the charge script. If it cannot
  // answer, the reveal closes: no eval, no charge, a retryable refusal.
  it("fails closed when the price read rejects, without running the charge script", async () => {
    const store = await loadStore();
    mocks.upstashPipeline.mockRejectedValueOnce(new Error("NOAUTH"));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(store.revealHint("octocat", "classic", "web-robots-only")).resolves.toEqual({
        ok: false,
        error: "Hint reveal failed. Try again",
      });
      expect(mocks.upstashEval).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("fails closed on a resolved per-command price-read error, without running the charge script", async () => {
    const store = await loadStore();
    mocks.upstashPipeline.mockResolvedValueOnce([{ error: "WRONGTYPE" }, { result: null }]);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(store.revealHint("octocat", "classic", "web-robots-only")).resolves.toEqual({
        ok: false,
        error: "Hint reveal failed. Try again",
      });
      expect(mocks.upstashEval).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("builds the ladder from presence and per-rung prices, stopping at the first gap", async () => {
    const store = await loadStore();
    const reads: { result?: unknown; error?: string }[] = [];
    for (let level = 1; level <= 10; level += 1) {
      reads.push({ result: level <= 3 ? 1 : 0 });
      reads.push({ result: level <= 3 ? [String(level * 10)] : [null] });
    }
    mocks.upstashPipeline.mockResolvedValueOnce(reads);
    await expect(store.getClassicHintLadder("web-robots-only", 5)).resolves.toEqual([
      { level: 1, price: 10 },
      { level: 2, price: 20 },
      { level: 3, price: 30 },
    ]);
    const commands = mocks.upstashPipeline.mock.calls.flatMap(([batch]) => batch);
    expectNoTextRead(commands);
  });

  it("falls back to the event-wide price when per-rung cost is unpriced, and preserves price 0", async () => {
    const store = await loadStore();
    const reads: { result?: unknown; error?: string }[] = [];
    for (let level = 1; level <= 10; level += 1) {
      reads.push({ result: level <= 2 ? 1 : 0 });
      reads.push({ result: level === 1 ? [null] : level === 2 ? ["0"] : [null] });
    }
    mocks.upstashPipeline.mockResolvedValueOnce(reads);
    await expect(store.getClassicHintLadder("web-robots-only", 15)).resolves.toEqual([
      { level: 1, price: 15 },
      { level: 2, price: 0 },
    ]);
  });
});

describe("the story lock on classic hints (#463)", () => {
  it("hands the script the prerequisite, the teammates' lock pairs and the team, and reports `locked` exactly as a missing hint", async () => {
    const store = await loadStore();
    storyMocks.listStories.mockResolvedValue([{ id: "op", title: "Op", intro: "", steps: ["recon", "web"] }]);
    storyMocks.getTeamClassicSolvedIds.mockResolvedValue(new Set(["recon"]));
    storyMocks.teamLockKeys.mockResolvedValue({
      team: "red",
      keys: ["ctf:classic:solves:alice", "ctf:user:alice", "ctf:classic:solves:bob", "ctf:user:bob"],
    });
    classicHintRead();
    mocks.upstashEval.mockResolvedValueOnce(["locked"]);
    const result = await store.revealHint("alice", "classic", "web");
    // No oracle (CodeRabbit #470): a locked step's hint is indistinguishable
    // from a challenge with no hint.
    expect(result).toEqual({ ok: false, missing: true, error: "No hint available for this challenge" });
    const [, keys, argv] = mocks.upstashEval.mock.calls.at(-1)!;
    // After the six fixed reads, settings and the challenge records (#566),
    // The ladder price hash and the per-purchase cost record, come the
    // teammates' lock keys.
    expect(keys[7]).toBe("ctf:classic:challenges");
    expect(keys[8]).toBe("ctf:classic:hintcosts");
    expect(keys[9]).toBe("ctf:hints:cost:alice");
    expect(keys.slice(10)).toEqual(["ctf:classic:solves:alice", "ctf:user:alice", "ctf:classic:solves:bob", "ctf:user:bob"]);
    expect(argv[6]).toBe("recon");
    expect(argv[10]).toBe("red");
  });

  it("keeps a solved story step open when its prerequisite is unsolved", async () => {
    const store = await loadStore();
    storyMocks.listStories.mockResolvedValue([{ id: "op", title: "Op", intro: "", steps: ["recon", "web"] }]);
    storyMocks.getTeamClassicSolvedIds.mockResolvedValue(new Set(["web"]));
    storyMocks.teamLockKeys.mockResolvedValue({
      team: "red",
      keys: ["ctf:classic:solves:alice", "ctf:user:alice", "ctf:classic:solves:bob", "ctf:user:bob"],
    });
    classicHintRead();
    mocks.upstashEval.mockResolvedValueOnce(["charged", "text", 10]);
    await expect(store.revealHint("alice", "classic", "web")).resolves.toMatchObject({ ok: true });
    const [, keys, argv] = mocks.upstashEval.mock.calls.at(-1)!;
    expect(keys.slice(10)).toEqual(["ctf:classic:solves:alice", "ctf:user:alice", "ctf:classic:solves:bob", "ctf:user:bob"]);
    expect(argv[6]).toBe("recon");
    expect(argv[10]).toBe("red");
    expect(argv[13]).toBe("web");
    expect(argv).toHaveLength(16);
  });

  it("refuses a story-locked challenge as missing before price or balance checks", async () => {
    const store = await loadStore();
    storyMocks.listStories.mockResolvedValueOnce([{ id: "op", title: "Op", intro: "", steps: ["recon", "web"] }]);
    mocks.hintBalance.mockResolvedValueOnce({ gross: 0, spent: 0, net: 0, rev: "0" });
    expect(await store.revealHint("alice", "classic", "web")).toEqual({
      ok: false,
      missing: true,
      error: "No hint available for this challenge",
    });
    expect(mocks.upstashPipeline).not.toHaveBeenCalled();
    expect(mocks.hintBalance).not.toHaveBeenCalled();
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });

  it("refuses (closed) when the stories cannot be read, without running the script", async () => {
    const store = await loadStore();
    storyMocks.listStories.mockRejectedValueOnce(new Error("NOAUTH"));
    mocks.upstashEval.mockClear();
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await store.revealHint("alice", "classic", "web")).ok).toBe(false);
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });

  it("re-resolves the story lock after the gate, before the script", async () => {
    const store = await loadStore();
    classicHintRead();
    // The early check saw no story; by the post-gate read the organizer added
    // one whose prerequisite this contestant has not solved.
    storyMocks.listStories
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: "op", title: "Op", intro: "", steps: ["recon", "web-robots-only"] }]);
    expect(await store.revealHint("alice", "classic", "web-robots-only")).toEqual({
      ok: false,
      missing: true,
      error: "No hint available for this challenge",
    });
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });
});

// #500 (S7): the four catch sites that used to hand `console.error` the caught
// value itself. A driver can decorate its error with the request it failed on
// (`command`, `cause`), and the reveal script's ARGV carries the login and the
// hint id, so each site must log `errorLabel(err)` and nothing else. Every case
// asserts BOTH that the log line happened (non-vacuous) and that the planted
// secret is absent from every argument, rendered deep.
describe("hint-store log redaction (#500)", () => {
  const SECRET = "PLANTED-hint-secret-7f3a";
  const decorated = () =>
    Object.assign(new Error("upstash down"), {
      command: ["EVAL", "...", SECRET],
      cause: new Error(`while sending ${SECRET}`),
    });

  async function logged(run: (store: HintStore) => Promise<unknown>): Promise<string> {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const store = await loadStore();
      await run(store);
      expect(consoleError).toHaveBeenCalled();
      // The label, never the caught value: a raw Error argument is exactly
      // what hands the logger its decorated `command` / `cause`.
      const errorArgs = consoleError.mock.calls.flat().filter((a) => a instanceof Error);
      expect(errorArgs).toEqual([]);
      return consoleError.mock.calls
        .map((args) => args.map((a) => (typeof a === "string" ? a : inspect(a, { depth: 10, showHidden: true }))).join(" "))
        .join("\n");
    } finally {
      consoleError.mockRestore();
    }
  }

  it("hintGate's solve-lookup failure logs the label, not the error", async () => {
    const out = await logged(async (store) => {
      mocks.getAdminSettings.mockResolvedValue({ ...BASE_SETTINGS, hintsMinSolves: 1 });
      mocks.upstashPipeline.mockRejectedValueOnce(decorated());
      expect(await store.hintGate("octocat", "juice-shop")).toMatchObject({ allowed: false });
    });
    expect(out).toContain("upstash down");
    expect(out).not.toContain(SECRET);
  });

  it("revealHint's script failure logs the label, not the error", async () => {
    const out = await logged(async (store) => {
      mocks.upstashEval.mockRejectedValueOnce(decorated());
      expect(await store.revealHint("octocat", "juice-shop", "Challenge-1")).toEqual({
        ok: false,
        error: "Hint reveal failed. Try again",
      });
    });
    expect(out).toContain("upstash down");
    expect(out).not.toContain(SECRET);
  });

  it("getClassicHintIds' read failure logs the label, not the error", async () => {
    const out = await logged(async (store) => {
      mocks.upstashPipeline.mockRejectedValueOnce(decorated());
      expect(await store.getClassicHintIds()).toEqual([]);
    });
    expect(out).toContain("upstash down");
    expect(out).not.toContain(SECRET);
  });

});

// A hidden Jeopardy challenge does not exist for a contestant: its hint is
// refused by the script, from the record in KEYS[8], before anything else.
describe("hidden challenges", () => {
  it("asks the script to check visibility for a classic hint, and never for another target", async () => {
    const store = await loadStore();
    classicHintRead();
    mocks.upstashEval.mockResolvedValueOnce(["charged", "text", 10]);
    await store.revealHint("octocat", "classic", "web-robots-only");
    expect(mocks.upstashEval.mock.calls[0][2][13]).toBe("web-robots-only");
    mocks.upstashEval.mockResolvedValueOnce(["charged", "text", 10]);
    await store.revealHint("octocat", "juice-shop", "Challenge-5-Admin-Section");
    expect(mocks.upstashEval.mock.calls[1][2][13]).toBe("");
  });

  it("checks visibility first in the script: before the lock, the hint read and every write, skipped on a preview", async () => {
    const { REVEAL_SCRIPT } = await loadStore();
    const check = REVEAL_SCRIPT.indexOf("if not rec or classicHidden(rec)");
    expect(check).toBeGreaterThan(-1);
    const before = REVEAL_SCRIPT.slice(0, check);
    expect(before).toContain("ARGV[6] ~= '1' and ARGV[14] and ARGV[14] ~= ''");
    expect(before).toContain("redis.call('HGET', KEYS[8], ARGV[14])");
    for (const later of ["for i = 11, #KEYS", "HEXISTS', KEYS[3]", "HGET', KEYS[3]", "SADD", "HINCRBY"]) {
      expect(check).toBeLessThan(REVEAL_SCRIPT.indexOf(later));
    }
  });

  it("requires a current challenge record at commit, not just the rung fields", async () => {
    const { REVEAL_SCRIPT } = await loadStore();
    // deleteChallenge removes the challenge record before the hint fields;
    // the absent record must refuse the reveal like a hidden one.
    expect(REVEAL_SCRIPT).toMatch(/local rec = redis\.call\('HGET', KEYS\[8\], ARGV\[14\]\)/);
    expect(REVEAL_SCRIPT).toContain("if not rec or classicHidden(rec) then return {'missing'} end");
    expect(REVEAL_SCRIPT.indexOf("if not rec or classicHidden(rec)")).toBeLessThan(
      REVEAL_SCRIPT.indexOf("HEXISTS', KEYS[3]"),
    );
  });

  it("refuses a hidden challenge as missing before price or balance checks, while previews still read it", async () => {
    const store = await loadStore();
    storyMocks.readChallengeRecords.mockResolvedValueOnce([
      { id: "web-robots-only", title: "w", category: "Web", description: "", points: 10, order: 0, enabled: false },
    ]);
    mocks.hintBalance.mockResolvedValueOnce({ gross: 0, spent: 0, net: 0, rev: "0" });
    expect(await store.revealHint("octocat", "classic", "web-robots-only")).toEqual({
      ok: false,
      missing: true,
      error: "No hint available for this challenge",
    });
    expect(mocks.upstashPipeline).not.toHaveBeenCalled();
    expect(mocks.hintBalance).not.toHaveBeenCalled();
    expect(mocks.upstashEval).not.toHaveBeenCalled();

    classicHintRead(7);
    mocks.upstashEval.mockResolvedValueOnce(["preview", "secret", "0", "7"]);
    expect(await store.revealHint("octocat", "classic", "web-robots-only", { dryRun: true })).toEqual({
      ok: true,
      hint: "secret",
      alreadyOwned: false,
      spent: 0,
      cost: 7,
      dryRun: true,
    });
  });

  it("closes the story chain around a hidden step", async () => {
    const store = await loadStore();
    storyMocks.listStories.mockResolvedValue([{ id: "op", title: "Op", intro: "", steps: ["recon", "web", "web-robots-only"] }]);
    storyMocks.readChallengeRecords.mockResolvedValue(
      ["recon", "web", "web-robots-only"].map((id) => ({
        id, title: id, category: "Web", description: "", points: 10, order: 0, ...(id === "web" ? { enabled: false } : {}),
      })),
    );
    storyMocks.getTeamClassicSolvedIds.mockResolvedValue(new Set(["recon"]));
    classicHintRead();
    mocks.upstashEval.mockResolvedValueOnce(["charged", "text", 10]);
    await store.revealHint("octocat", "classic", "web-robots-only");
    expect(mocks.upstashEval.mock.calls.at(-1)![2][6]).toBe("recon");
  });

  it("refuses (closed) when the records cannot be read, without running the script", async () => {
    const store = await loadStore();
    storyMocks.readChallengeRecords.mockRejectedValueOnce(new Error("NOAUTH"));
    mocks.upstashEval.mockClear();
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await store.revealHint("octocat", "classic", "web-robots-only")).ok).toBe(false);
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });
});
