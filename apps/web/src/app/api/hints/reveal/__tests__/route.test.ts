// Route-level tests for the hints reveal route. Auth, hint-store, and the
// pre-event gate are all mocked — no Redis or GitHub session needed.
//
// This route is gated like classic/submit and quiz/answer, but is a sharper
// case: an ungated call here doesn't just bank points early, it hands back
// hint TEXT — challenge content leaked before the event opens. The gate
// check must run before revealHint is ever called.

import { beforeEach, describe, expect, it, vi } from "vitest";

const { getSession, revealHint, resolveHintConfig, requireLaunchedApi, launchApiAccess, consumeRateLimit } = vi.hoisted(() => ({
  getSession: vi.fn(),
  revealHint: vi.fn(),
  resolveHintConfig: vi.fn(),
  requireLaunchedApi: vi.fn(),
  launchApiAccess: vi.fn(),
  consumeRateLimit: vi.fn(),
}));

const accountExists = vi.hoisted(() => vi.fn<(id: string) => Promise<boolean>>(async () => true));
vi.mock("@/lib/account-exists", () => ({ accountExists }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession } } }));
vi.mock("@/lib/launch", () => ({ requireLaunchedApi, launchApiAccess }));
vi.mock("@/lib/hint-store", () => ({ revealHint, resolveHintConfig }));
const adminView = vi.hoisted(() => ({ adminSeesHidden: vi.fn<(playerId: string, id: string) => Promise<boolean>>(async () => false) }));
vi.mock("@/lib/classic-visibility", () => adminView);
// Mocked EXPLICITLY rather than left to load for real. The real module fails
// open on any Upstash error, so an unmocked import would quietly make every
// test in this file exercise the error branch and pass — coverage of the one
// path we are not trying to test here.
vi.mock("@/lib/rate-limit-store", () => ({
  consumeRateLimit,
  RATE_LIMITS: { hintReveal: { bucket: "hint-reveal", limit: 30, windowSeconds: 60 } },
}));

import { POST } from "@/app/api/hints/reveal/route";

const ALICE_ID = "0b9e4f3c-1d2a-4c5b-8e6f-7a8b9c0d1e2f";

const req = (body?: unknown) =>
  new Request("http://x/api/hints/reveal", { method: "POST", body: JSON.stringify(body ?? {}) });

const SESSION = { user: { id: ALICE_ID, login: "alice" } };

beforeEach(() => {
  getSession.mockReset();
  revealHint.mockReset();
  resolveHintConfig.mockReset();
  requireLaunchedApi.mockReset();
  consumeRateLimit.mockReset();
  getSession.mockResolvedValue(SESSION);
  requireLaunchedApi.mockResolvedValue(null);
  launchApiAccess.mockImplementation(async (playerId: string) => ({ refused: await requireLaunchedApi(playerId), preview: false }));
  consumeRateLimit.mockResolvedValue({ allowed: true });
  // Deliberately DIFFERENT from the revealHint fixture's charged cost (10):
  // the response must echo the amount revealHint actually charged, so if the
  // route regressed to a second resolveHintConfig() read this mock's 999 would
  // surface and fail the `cost: 10` assertion below.
  resolveHintConfig.mockResolvedValue({ enabled: true, cost: 999 });
});

describe("a deleted player's still-cached session (#822)", () => {
  it("401s and charges nothing once the account row is gone", async () => {
    accountExists.mockResolvedValueOnce(false);
    revealHint.mockResolvedValue({ ok: true, hint: "x", alreadyOwned: false, spent: 10, cost: 10 });
    const res = await POST(req({ app: "quiz", id: "q1" }));
    expect(res.status).toBe(401);
    expect(accountExists).toHaveBeenCalledWith(ALICE_ID);
    expect(revealHint).not.toHaveBeenCalled();
  });
});

describe("POST /api/hints/reveal rate limiting", () => {
  it("429s without revealing anything once the budget is spent", async () => {
    consumeRateLimit.mockResolvedValue({ allowed: false, retryAfterSeconds: 42 });
    const res = await POST(req({ app: "quiz", id: "q1" }));
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("42");
    // The whole point: the refusal must come BEFORE the store is touched, so
    // it can never follow a charge that already landed.
    expect(revealHint).not.toHaveBeenCalled();
  });

  it("charges the budget against the session player, not anything client-supplied", async () => {
    revealHint.mockResolvedValue({ ok: true, hint: "look at the query", alreadyOwned: false, spent: 10, cost: 10 });
    await POST(req({ app: "quiz", id: "q1", login: "someone-else" }));
    expect(consumeRateLimit).toHaveBeenCalledWith("hint-reveal", ALICE_ID, 30, 60);
  });

  it("does not charge an unauthenticated caller", async () => {
    getSession.mockResolvedValue(null);
    await POST(req({ app: "quiz", id: "q1" }));
    expect(consumeRateLimit).not.toHaveBeenCalled();
  });

  it("stays behind the pre-event gate — a gated call is refused before it is charged", async () => {
    requireLaunchedApi.mockResolvedValue(Response.json({ error: "not-launched" }, { status: 403 }));
    const res = await POST(req({ app: "quiz", id: "q1" }));
    expect(res.status).toBe(403);
    expect(consumeRateLimit).not.toHaveBeenCalled();
  });
});

describe("POST /api/hints/reveal", () => {
  it("401s an unauthenticated request without touching the store", async () => {
    getSession.mockResolvedValue(null);
    const res = await POST(req({ app: "quiz", id: "q1" }));
    expect(res.status).toBe(401);
    expect(revealHint).not.toHaveBeenCalled();
  });

  it("401s a session whose user id is not a player id, without touching the store", async () => {
    getSession.mockResolvedValue({ user: { id: "alice", login: "alice" } });
    const res = await POST(req({ app: "quiz", id: "q1" }));
    expect(res.status).toBe(401);
    expect(revealHint).not.toHaveBeenCalled();
  });

  it("403s with { error: \"not-launched\" } before launch (#464), without revealing anything", async () => {
    requireLaunchedApi.mockResolvedValue(Response.json({ error: "not-launched" }, { status: 403 }));
    const res = await POST(req({ app: "quiz", id: "q1" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "not-launched" });
    expect(revealHint).not.toHaveBeenCalled();
  });

  // Covers both "launched" and "admin preview" — at this boundary they're the
  // same case (requireLaunchedApi resolves null either way); the distinction
  // is exercised directly in lib/__tests__/launch.test.ts.
  it("proceeds normally once launched (or for an admin preview)", async () => {
    requireLaunchedApi.mockResolvedValue(null);
    revealHint.mockResolvedValue({ ok: true, hint: "look under the rug", alreadyOwned: false, spent: 10, cost: 10, balance: 90 });
    const res = await POST(req({ app: "quiz", id: "q1" }));
    expect(res.status).toBe(200);
    expect(revealHint).toHaveBeenCalledWith(ALICE_ID, "quiz", "q1", { dryRun: false, level: 1 });
    // `balance` (#553) is the store's post-charge net score, passed through so
    // the page can acknowledge the resulting score next to the deduction.
    expect(await res.json()).toEqual({ hint: "look under the rug", alreadyOwned: false, spent: 10, cost: 10, balance: 90 });
  });

  it("omits balance when the store reports none, rather than sending null or 0", async () => {
    revealHint.mockResolvedValue({ ok: true, hint: "x", alreadyOwned: false, spent: 10, cost: 10 });
    const res = await POST(req({ app: "quiz", id: "q1" }));
    expect(await res.json()).not.toHaveProperty("balance");
  });

  it("403s an unaffordable hint with the store's message intact (#553)", async () => {
    revealHint.mockResolvedValue({
      ok: false,
      forbidden: true,
      error: "Not enough points: this hint costs 10 and you have 5",
    });
    const res = await POST(req({ app: "quiz", id: "q1" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Not enough points: this hint costs 10 and you have 5" });
  });

  // Contestant secrecy boundary: a refusal is the error and nothing else —
  // even if the store's result object ever carried a `hint` field alongside
  // `ok: false`, the response must not. The contestant-facing shape is
  // pinned here, the script's no-read ordering in hint-store.test.ts.
  it("a refused reveal's body carries only the error, never a hint, cost or balance", async () => {
    revealHint.mockResolvedValue({
      ok: false,
      forbidden: true,
      error: "Not enough points: this hint costs 10 and you have 5",
      hint: "LEAKED",
      cost: 10,
      balance: 5,
    } as never);
    const res = await POST(req({ app: "quiz", id: "q1" }));
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(Object.keys(body)).toEqual(["error"]);
    expect(JSON.stringify(body)).not.toContain("LEAKED");
  });

  it("404s when the hint is missing", async () => {
    revealHint.mockResolvedValue({ ok: false, error: "missing", missing: true });
    const res = await POST(req({ app: "quiz", id: "nope" }));
    expect(res.status).toBe(404);
  });

  it("403s when the store forbids the reveal (anti-burner gate)", async () => {
    revealHint.mockResolvedValue({ ok: false, error: "forbidden", forbidden: true });
    const res = await POST(req({ app: "quiz", id: "q1" }));
    expect(res.status).toBe(403);
  });

  // The ladder level is validated at the boundary (a positive integer),
  // defaulting to 1 so an older client keeps working.
  it("passes a rung's level through to the store", async () => {
    revealHint.mockResolvedValue({ ok: true, hint: "x", alreadyOwned: false, spent: 10, cost: 10 });
    await POST(req({ app: "classic", id: "c1", level: 3 }));
    expect(revealHint).toHaveBeenCalledWith(ALICE_ID, "classic", "c1", { dryRun: false, level: 3 });
  });

  it("400s a level that is not a positive integer, without touching the store", async () => {
    for (const level of [0, -1, 1.5, "2"]) {
      const res = await POST(req({ app: "classic", id: "c1", level }));
      expect(res.status).toBe(400);
    }
    expect(revealHint).not.toHaveBeenCalled();
  });

  // #557: a present confirmed quote must be a finite number, and it rides
  // through to the store's authoritative re-check.
  it("passes a confirmed price through when it is a number", async () => {
    revealHint.mockResolvedValue({ ok: true, hint: "x", alreadyOwned: false, spent: 10, cost: 10 });
    await POST(req({ app: "classic", id: "c1", level: 2, quotedCost: 7 }));
    expect(revealHint).toHaveBeenCalledWith(ALICE_ID, "classic", "c1", { dryRun: false, level: 2, quotedCost: 7 });
  });

  it("400s a present non-number confirmed price, without touching the store", async () => {
    for (const quotedCost of ["7", null, NaN]) {
      const res = await POST(req({ app: "classic", id: "c1", quotedCost }));
      expect(res.status).toBe(400);
    }
    expect(revealHint).not.toHaveBeenCalled();
  });

  // A stale quote is a 409 with the authoritative price, so the UI can
  // re-confirm — never a silent charge at the new figure.
  it("409s a repriced reveal with the authoritative cost", async () => {
    revealHint.mockResolvedValue({ ok: false, repriced: true, cost: 7, error: "This hint now costs 7 points." });
    const res = await POST(req({ app: "classic", id: "c1", level: 2, quotedCost: 4 }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "This hint now costs 7 points.", repriced: true, cost: 7 });
  });
});

// #557: the price the contestant confirmed travels with the purchase; a
// changed price is a 409 carrying the new one, so the control can ask again.
describe("POST /api/hints/reveal quoted cost (#557)", () => {
  it("passes the confirmed price to the store", async () => {
    revealHint.mockResolvedValue({ ok: true, hint: "x", alreadyOwned: false, spent: 10, cost: 10 });
    await POST(req({ app: "classic", id: "web", quotedCost: 10 }));
    expect(revealHint).toHaveBeenCalledWith(ALICE_ID, "classic", "web", { dryRun: false, level: 1, quotedCost: 10 });
  });

  it("passes no quote when the body has none", async () => {
    revealHint.mockResolvedValue({ ok: true, hint: "x", alreadyOwned: false, spent: 10, cost: 10 });
    await POST(req({ app: "classic", id: "web" }));
    expect(revealHint).toHaveBeenCalledWith(ALICE_ID, "classic", "web", { dryRun: false, level: 1 });
  });

  it.each([["a string", "10"], ["a negative", -1], ["a fraction", 2.5], ["NaN-like", null]])(
    "400s %s quote without touching the store",
    async (_what, quotedCost) => {
      const res = await POST(req({ app: "classic", id: "web", quotedCost }));
      expect(res.status).toBe(400);
      expect(revealHint).not.toHaveBeenCalled();
    },
  );

  it("409s a changed price with the new price and nothing else", async () => {
    revealHint.mockResolvedValue({ ok: false, repriced: true, cost: 25, error: "This hint now costs 25 pts. Confirm again to buy it at the new price." });
    const res = await POST(req({ app: "classic", id: "web", quotedCost: 10 }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: "This hint now costs 25 pts. Confirm again to buy it at the new price.", repriced: true, cost: 25 });
  });
});

describe("POST /api/hints/reveal admin preview (#464)", () => {
  it("reveals a preview admin's hint as a dry run (nothing charged)", async () => {
    launchApiAccess.mockResolvedValueOnce({ refused: null, preview: true });
    revealHint.mockResolvedValue({ ok: true, hint: "look at the query", alreadyOwned: false, spent: 0, dryRun: true });
    const res = await POST(req({ app: "classic", id: "c1" }));
    expect(res.status).toBe(200);
    expect(revealHint).toHaveBeenCalledWith(expect.any(String), "classic", "c1", { dryRun: true, level: 1 });
    // The UI says "not charged" off this flag.
    expect((await res.json()).dryRun).toBe(true);
  });

  it("never asks for a dry run once launched", async () => {
    revealHint.mockResolvedValue({ ok: true, hint: "x", alreadyOwned: false, spent: 10 });
    await POST(req({ app: "classic", id: "c1" }));
    expect(revealHint).toHaveBeenCalledWith(expect.any(String), "classic", "c1", { dryRun: false, level: 1 });
  });
});

// An admin viewing a hidden Jeopardy challenge after launch reads its hint as
// a dry run: shown, never charged.
describe("an admin on a hidden challenge after launch", () => {
  it("reveals a classic hint as a dry run", async () => {
    adminView.adminSeesHidden.mockResolvedValueOnce(true);
    revealHint.mockResolvedValue({ ok: true, hint: "h", alreadyOwned: false, spent: 0, cost: 10, dryRun: true });
    await POST(req({ app: "classic", id: "c-1" }));
    expect(adminView.adminSeesHidden).toHaveBeenLastCalledWith(ALICE_ID, "c-1");
    expect(revealHint).toHaveBeenCalledWith(ALICE_ID, "classic", "c-1", { dryRun: true, level: 1 });
  });

  it("never asks about another module's target", async () => {
    adminView.adminSeesHidden.mockClear();
    revealHint.mockResolvedValue({ ok: true, hint: "h", alreadyOwned: false, spent: 0, cost: 10 });
    await POST(req({ app: "juice-shop", id: "a-1" }));
    expect(adminView.adminSeesHidden).not.toHaveBeenCalled();
    expect(revealHint).toHaveBeenCalledWith(ALICE_ID, "juice-shop", "a-1", { dryRun: false, level: 1 });
  });
});
