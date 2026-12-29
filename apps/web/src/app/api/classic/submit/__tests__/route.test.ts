// Route-level tests for the classic (flag) module's contestant submission
// route. Auth and classic-store are mocked — no Redis or GitHub session
// needed.
//
// login is ALWAYS derived from the session server-side; a body-supplied
// login must be ignored, since trusting it would be an account-impersonation
// hole. No response from this route may ever carry the submitted flag or a
// stored one — pinned explicitly below, not just inferred from status codes.

import { beforeEach, describe, expect, it } from "vitest";
// The activity log, so the dry-run test below can see that nothing was logged.
const activityLog = vi.hoisted(() => ({ logActivity: vi.fn(async () => {}) }));
const recentSolves = vi.hoisted(() => ({
  captureRecentSolvesGeneration: vi.fn(async () => "0"),
  recordRecentSolve: vi.fn(async () => {}),
}));
const accountExists = vi.hoisted(() => vi.fn<(id: string) => Promise<boolean>>(async () => true));
vi.mock("@/lib/account-exists", () => ({ accountExists }));
vi.mock("@/lib/activity-log", () => activityLog);
vi.mock("@/lib/recent-solves", () => recentSolves);
import { vi } from "vitest";

const { getSession, submitFlag, requireLaunchedApi, launchApiAccess, hasTeam, isModuleLive, CLASSIC_ID_RE } = vi.hoisted(() => ({
  getSession: vi.fn(),
  isModuleLive: vi.fn<(id: string) => Promise<boolean>>(),
  submitFlag: vi.fn(),
  requireLaunchedApi: vi.fn(),
  launchApiAccess: vi.fn(),
  hasTeam: vi.fn(),
  CLASSIC_ID_RE: /^[\w-]{1,64}$/,
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession } } }));
vi.mock("@/lib/launch", () => ({ requireLaunchedApi, launchApiAccess }));
vi.mock("@/lib/classic-store", () => ({ submitFlag, CLASSIC_ID_RE }));
vi.mock("@/lib/team-store", () => ({ hasTeam }));
vi.mock("@/lib/enabled-modules", () => ({ isModuleLive }));
// Whether this viewer is an admin looking at a hidden challenge: its own
// suite (classic-visibility.test.ts) pins the answer; here, what the route
// does with it.
const adminView = vi.hoisted(() => ({ adminSeesHidden: vi.fn<(playerId: string, id: string) => Promise<boolean>>(async () => false) }));
vi.mock("@/lib/classic-visibility", () => adminView);
// Admins are the only callers whose body is read before the team check.
const adminAuth = vi.hoisted(() => ({ isAdminPlayer: vi.fn<(playerId: string | undefined) => Promise<boolean>>(async () => false) }));
vi.mock("@/lib/admin-auth", () => adminAuth);
// The first-blood hook (#590): asserted below, and mocked so no test can
// reach the real announcer (Redis + Discord).
const announceNotify = vi.hoisted(() => ({ notifyFirstBlood: vi.fn(async () => {}) }));
vi.mock("@/lib/announce/notify", () => announceNotify);

import { POST } from "@/app/api/classic/submit/route";

const req = (body?: unknown) =>
  new Request("http://x/api/classic/submit", { method: "POST", body: JSON.stringify(body ?? {}) });

const ALICE_ID = "0b9e4f3c-1d2a-4c5b-8e6f-7a8b9c0d1e2f";
const IDS: Record<string, string> = { alice: ALICE_ID, boss: "3e2b7c6f-4a5d-4f8e-b192-adbecf203152" };
const SESSION = { user: { id: ALICE_ID, login: "alice" } };

function session(login: string) {
  getSession.mockResolvedValue({ user: { id: IDS[login], login } });
}

function noSession() {
  getSession.mockResolvedValue(null);
}

function storeReturns(result: unknown) {
  submitFlag.mockResolvedValue(result);
}

beforeEach(() => {
  getSession.mockReset();
  submitFlag.mockReset();
  requireLaunchedApi.mockReset();
  hasTeam.mockReset();
  getSession.mockResolvedValue(SESSION);
  requireLaunchedApi.mockResolvedValue(null);
  launchApiAccess.mockImplementation(async (playerId: string) => ({ refused: await requireLaunchedApi(playerId), preview: false }));
  hasTeam.mockResolvedValue(true);
  isModuleLive.mockReset();
  isModuleLive.mockResolvedValue(true);
  adminAuth.isAdminPlayer.mockReset();
  adminAuth.isAdminPlayer.mockResolvedValue(false);
  adminView.adminSeesHidden.mockClear();
  activityLog.logActivity.mockClear();
  recentSolves.captureRecentSolvesGeneration.mockReset();
  recentSolves.captureRecentSolvesGeneration.mockResolvedValue("0");
  recentSolves.recordRecentSolve.mockClear();
  announceNotify.notifyFirstBlood.mockReset();
  announceNotify.notifyFirstBlood.mockResolvedValue(undefined);
});

describe("POST /api/classic/submit", () => {
  // --- the module switch (issue #495) ---------------------------------------
  //
  // An organizer who switches classic off in /admin meant "no more flags":
  // the board 404s, and this route must refuse too, or a flag typed into an
  // open tab (or curl) still banks points that reappear on re-enable.

  it("403s with { error: \"unavailable\" } when classic is switched off, before the session is read or the store is touched (#495)", async () => {
    isModuleLive.mockResolvedValue(false);
    storeReturns({ ok: true, correct: true, points: 100 });
    const res = await POST(req({ challengeId: "c-1", flag: "flag{right}" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "unavailable" });
    expect(isModuleLive).toHaveBeenCalledWith("classic");
    expect(getSession).not.toHaveBeenCalled();
    expect(submitFlag).not.toHaveBeenCalled();
    expect(activityLog.logActivity).not.toHaveBeenCalled();
  });

  it("refuses an admin preview too when classic is switched off — a dry run of a board that is not served (#495)", async () => {
    isModuleLive.mockResolvedValue(false);
    launchApiAccess.mockResolvedValue({ refused: null, preview: true });
    const res = await POST(req({ challengeId: "c-1", flag: "flag{right}" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "unavailable" });
    expect(submitFlag).not.toHaveBeenCalled();
  });

  it("gates on classic alone — another module being off does not refuse a flag (#495)", async () => {
    isModuleLive.mockImplementation(async (id: string) => id === "classic");
    storeReturns({ ok: true, correct: true, points: 100 });
    const res = await POST(req({ challengeId: "c-1", flag: "flag{right}" }));
    expect(res.status).toBe(200);
    expect(submitFlag).toHaveBeenCalledOnce();
  });

  it("401s an unauthenticated request without touching the store", async () => {
    noSession();
    const res = await POST(req({ challengeId: "c-1", flag: "x" }));
    expect(res.status).toBe(401);
    expect(submitFlag).not.toHaveBeenCalled();
  });

  it("401s a session whose user id is not a player id, without touching the store", async () => {
    getSession.mockResolvedValue({ user: { id: "alice", login: "alice" } });
    const res = await POST(req({ challengeId: "c-1", flag: "x" }));
    expect(res.status).toBe(401);
    expect(submitFlag).not.toHaveBeenCalled();
  });

  it("403s with { error: \"not-launched\" } before launch (#464), without touching the store", async () => {
    session("alice");
    requireLaunchedApi.mockResolvedValue(Response.json({ error: "not-launched" }, { status: 403 }));
    const res = await POST(req({ challengeId: "c-1", flag: "x" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "not-launched" });
    expect(submitFlag).not.toHaveBeenCalled();
  });

  // Covers both "launched" and "admin preview" — at this boundary they're the
  // same case (requireLaunchedApi resolves null either way); the distinction
  // is exercised directly in lib/__tests__/launch.test.ts.
  it("proceeds normally once launched (or for an admin preview)", async () => {
    session("alice");
    requireLaunchedApi.mockResolvedValue(null);
    storeReturns({ ok: true, correct: true, points: 50 });
    const res = await POST(req({ challengeId: "c-1", flag: "CTF{x}" }));
    expect(res.status).toBe(200);
    expect(submitFlag).toHaveBeenCalledWith(ALICE_ID, "c-1", "CTF{x}", { dryRun: false });
    // The lock is asked about THIS session's GitHub login: admin preview is
    // decided on it (an admin passes as preview).
    expect(requireLaunchedApi).toHaveBeenCalledWith(ALICE_ID);
    // The activity line names the player by id, with their name at the time.
    expect(activityLog.logActivity).toHaveBeenCalledWith(
      "classic-solve",
      expect.objectContaining({ id: ALICE_ID, name: "alice" }),
      "c-1",
    );
  });

  // --- the team requirement (issue #153) ------------------------------------
  //
  // Scoring is per team: a teamless login's banked points fold into no team
  // total, so a solve that "counts" for nobody is worse than a refusal.

  it("403s with { error: \"no-team\" } for a teamless login, without touching the store", async () => {
    hasTeam.mockResolvedValue(false);
    const res = await POST(req({ challengeId: "c-1", flag: "CTF{x}" }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "no-team" });
    expect(submitFlag).not.toHaveBeenCalled();
  });

  it("refuses a teamless caller IDENTICALLY for a right and a wrong flag", async () => {
    // The refusal lands before the body is even parsed, so it cannot become an
    // oracle: a teamless caller must not be able to tell a correct flag from a
    // wrong one by the shape of the rejection.
    hasTeam.mockResolvedValue(false);
    const right = await POST(req({ challengeId: "c-1", flag: "CTF{correct}" }));
    const wrong = await POST(req({ challengeId: "c-1", flag: "nope" }));
    expect(right.status).toBe(wrong.status);
    expect(await right.json()).toEqual(await wrong.json());
  });

  it("asks about the SESSION's login, never a body-supplied one", async () => {
    hasTeam.mockResolvedValue(false);
    session("alice");
    await POST(req({ challengeId: "c-1", flag: "x", login: "mallory" }));
    expect(hasTeam).toHaveBeenCalledWith(ALICE_ID);
  });

  it("checks the launch lock BEFORE the team, so a pre-launch caller is told that first", async () => {
    requireLaunchedApi.mockResolvedValue(Response.json({ error: "not-launched" }, { status: 403 }));
    hasTeam.mockResolvedValue(false);
    const res = await POST(req({ challengeId: "c-1", flag: "x" }));
    expect(await res.json()).toEqual({ error: "not-launched" });
    expect(hasTeam).not.toHaveBeenCalled();
  });

  it("derives login from the session and IGNORES any login in the body", async () => {
    session("alice");
    storeReturns({ ok: true, correct: false });
    await POST(req({ challengeId: "c-1", flag: "x", login: "mallory" }));
    expect(submitFlag).toHaveBeenCalledWith(ALICE_ID, "c-1", "x", { dryRun: false });
  });

  it("400s a malformed challenge id and 404s an unknown one", async () => {
    session("alice");
    expect((await POST(req({ challengeId: "../etc", flag: "x" }))).status).toBe(400);
    expect(submitFlag).not.toHaveBeenCalled();

    storeReturns({ ok: false, reason: "invalid" });
    expect((await POST(req({ challengeId: "c-1", flag: "x" }))).status).toBe(404);
  });

  it("400s a missing/empty flag, without touching the store", async () => {
    session("alice");
    expect((await POST(req({ challengeId: "c-1" }))).status).toBe(400);
    expect((await POST(req({ challengeId: "c-1", flag: "" }))).status).toBe(400);
    expect((await POST(req({ challengeId: "c-1", flag: "   " }))).status).toBe(400);
    expect(submitFlag).not.toHaveBeenCalled();
  });

  it("400s a flag over the length cap, without touching the store", async () => {
    session("alice");
    const res = await POST(req({ challengeId: "c-1", flag: "x".repeat(513) }));
    expect(res.status).toBe(400);
    expect(submitFlag).not.toHaveBeenCalled();
  });

  it("never echoes the submitted flag back", async () => {
    session("alice");
    storeReturns({ ok: true, correct: false });
    const body = await (await POST(req({ challengeId: "c-1", flag: "CTF{secret}" }))).json();
    expect(JSON.stringify(body)).not.toContain("CTF{secret}");
  });

  it("401s and banks nothing once the account row is gone (#822)", async () => {
    session("alice");
    storeReturns({ ok: true, correct: true, points: 50 });
    accountExists.mockResolvedValueOnce(false);
    const res = await POST(req({ challengeId: "c-1", flag: "CTF{x}" }));
    expect(res.status).toBe(401);
    expect(submitFlag).not.toHaveBeenCalled();
  });

  it("200s with correct:true and points for a correct flag", async () => {
    session("alice");
    storeReturns({ ok: true, correct: true, points: 50 });
    const res = await POST(req({ challengeId: "c-1", flag: "CTF{x}" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ correct: true, points: 50 });
  });

  it("carries `already` through for a re-submitted correct flag", async () => {
    session("alice");
    storeReturns({ ok: true, correct: true, points: 0, already: true });
    const res = await POST(req({ challengeId: "c-1", flag: "CTF{x}" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ correct: true, points: 0, already: true });
  });

  it.each(["paused", "solved", "unavailable"] as const)(
    "403s a %s gate refusal",
    async (reason) => {
      session("alice");
      storeReturns({ ok: false, reason });
      const res = await POST(req({ challengeId: "c-1", flag: "x" }));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: reason });
    },
  );

  it("429s a cooldown refusal with Retry-After header and carries retryAt through", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-19T09:59:18.800Z"));
    try {
      session("alice");
      const retryAt = "2026-08-19T10:00:00.000Z";
      storeReturns({ ok: false, reason: "cooldown", retryAt });
      const res = await POST(req({ challengeId: "c-1", flag: "x" }));
      expect(res.status).toBe(429);
      expect(res.headers.get("Retry-After")).toBe("42");
      expect(await res.json()).toEqual({ error: "cooldown", retryAt });
    } finally {
      vi.useRealTimers();
    }
  });

  it("503s when the grading script itself fails", async () => {
    session("alice");
    storeReturns({ ok: false, reason: "error" });
    const res = await POST(req({ challengeId: "c-1", flag: "x" }));
    expect(res.status).toBe(503);
  });
});

describe("POST /api/classic/submit admin preview (#464)", () => {
  it("grades a preview admin's flag as a dry run", async () => {
    session("alice");
    launchApiAccess.mockResolvedValueOnce({ refused: null, preview: true });
    storeReturns({ ok: true, correct: true, points: 50, dryRun: true });
    const res = await POST(req({ challengeId: "c-1", flag: "CTF{x}" }));
    expect(res.status).toBe(200);
    expect(submitFlag).toHaveBeenCalledWith(ALICE_ID, "c-1", "CTF{x}", { dryRun: true });
  });

  it("never asks for a dry run once launched", async () => {
    session("alice");
    launchApiAccess.mockResolvedValueOnce({ refused: null, preview: false });
    storeReturns({ ok: true, correct: true, points: 50 });
    await POST(req({ challengeId: "c-1", flag: "CTF{x}" }));
    expect(submitFlag).toHaveBeenCalledWith(ALICE_ID, "c-1", "CTF{x}", { dryRun: false });
  });
});

describe("a dry-run answer (#464 admin preview)", () => {
  it("says dryRun and writes no activity-log line", async () => {
    activityLog.logActivity.mockClear();
    session("alice");
    launchApiAccess.mockResolvedValueOnce({ refused: null, preview: true });
    storeReturns({ ok: true, correct: true, points: 50, dryRun: true });
    const res = await POST(req({ challengeId: "c-1", flag: "CTF{x}" }));
    expect((await res.json()).dryRun).toBe(true);
    expect(activityLog.logActivity).not.toHaveBeenCalled();
  });
});

describe("a teamless admin preview (#464)", () => {
  it("is graded (dry) even with no team — a dry run banks nothing to fold into one", async () => {
    session("alice");
    launchApiAccess.mockResolvedValueOnce({ refused: null, preview: true });
    hasTeam.mockResolvedValue(false);
    storeReturns({ ok: true, correct: true, points: 50, dryRun: true });
    const res = await POST(req({ challengeId: "c-1", flag: "CTF{x}" }));
    expect(res.status).toBe(200);
    expect(submitFlag).toHaveBeenCalledWith(ALICE_ID, "c-1", "CTF{x}", { dryRun: true });
  });
});

describe("a locked story step (#463)", () => {
  // CodeRabbit #470 (secrecy boundary): the store reports a locked step as
  // an unknown challenge, so the route's answer is the same 404 — a guessed
  // id cannot be confirmed as a hidden step.
  it("answers a locked step exactly as an unknown challenge", async () => {
    session("alice");
    storeReturns({ ok: false, reason: "invalid" });
    const res = await POST(req({ challengeId: "c-1", flag: "CTF{x}" }));
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "challenge not found" });
  });
});

// An admin may open a hidden or scheduled challenge after launch, and submit
// on it as a dry run: nothing is recorded for the admin, whatever the answer.
describe("an admin on a hidden challenge after launch", () => {
  it("refuses a teamless contestant before the body is read, and never looks up the challenge", async () => {
    hasTeam.mockResolvedValue(false);
    const request = req({ challengeId: "c-1", flag: "CTF{x}" });
    const res = await POST(request);
    expect(res.status).toBe(403);
    expect(request.bodyUsed).toBe(false);
    expect(adminView.adminSeesHidden).not.toHaveBeenCalled();
  });

  it("is graded as a dry run, even without a team", async () => {
    session("boss");
    adminAuth.isAdminPlayer.mockResolvedValue(true);
    hasTeam.mockResolvedValue(false);
    adminView.adminSeesHidden.mockResolvedValueOnce(true);
    storeReturns({ ok: true, correct: true, points: 50, dryRun: true });
    const res = await POST(req({ challengeId: "c-1", flag: "CTF{x}" }));
    expect(res.status).toBe(200);
    expect(adminView.adminSeesHidden).toHaveBeenLastCalledWith(IDS.boss, "c-1");
    expect(submitFlag).toHaveBeenCalledWith(IDS.boss, "c-1", "CTF{x}", { dryRun: true });
    expect((await res.json()).dryRun).toBe(true);
  });

  it("leaves a contestant on the normal path: graded live, refused like an unknown id by the store", async () => {
    session("alice");
    adminView.adminSeesHidden.mockResolvedValueOnce(false);
    storeReturns({ ok: false, reason: "invalid" });
    const res = await POST(req({ challengeId: "c-1", flag: "CTF{x}" }));
    expect(submitFlag).toHaveBeenCalledWith(ALICE_ID, "c-1", "CTF{x}", { dryRun: false });
    expect(res.status).toBe(404);
  });
});

// First blood (#590): the hook fires for a FRESH solve only, carries the
// SESSION's login, and must never be able to fail the solve that already
// banked its points (non-blocking by contract).
describe("the first-blood hook (#590)", () => {
  it("announces a fresh solve with the session's login, module and id", async () => {
    session("alice");
    storeReturns({ ok: true, correct: true, points: 50 });
    await POST(req({ challengeId: "c-1", flag: "CTF{x}" }));
    expect(announceNotify.notifyFirstBlood).toHaveBeenCalledTimes(1);
    expect(announceNotify.notifyFirstBlood).toHaveBeenCalledWith({ module: "classic", challengeId: "c-1", playerId: ALICE_ID, points: 50 });
  });

  it("does NOT announce an idempotent re-submission (it banked nothing)", async () => {
    session("alice");
    storeReturns({ ok: true, correct: true, points: 0, already: true });
    await POST(req({ challengeId: "c-1", flag: "CTF{x}" }));
    expect(announceNotify.notifyFirstBlood).not.toHaveBeenCalled();
  });

  it("does NOT announce a dry run (an admin preview is not a solve)", async () => {
    session("boss");
    adminAuth.isAdminPlayer.mockResolvedValue(true);
    adminView.adminSeesHidden.mockResolvedValueOnce(true);
    storeReturns({ ok: true, correct: true, points: 50, dryRun: true });
    await POST(req({ challengeId: "c-1", flag: "CTF{x}" }));
    expect(announceNotify.notifyFirstBlood).not.toHaveBeenCalled();
  });

  it("does NOT announce a wrong flag or a gate refusal", async () => {
    session("alice");
    storeReturns({ ok: true, correct: false });
    await POST(req({ challengeId: "c-1", flag: "CTF{x}" }));
    storeReturns({ ok: false, reason: "paused" });
    await POST(req({ challengeId: "c-1", flag: "CTF{x}" }));
    expect(announceNotify.notifyFirstBlood).not.toHaveBeenCalled();
  });

  it("the hook never blocks the response — a notify that never settles still yields 200", async () => {
    session("alice");
    storeReturns({ ok: true, correct: true, points: 50 });
    announceNotify.notifyFirstBlood.mockReturnValue(new Promise<never>(() => {}));
    const res = await POST(req({ challengeId: "c-1", flag: "CTF{x}" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ correct: true, points: 50 });
  });
});

describe("the recent-solves feed hook", () => {
  it("records a fresh solve with playerId and the pre-grading generation", async () => {
    session("alice");
    recentSolves.captureRecentSolvesGeneration.mockResolvedValueOnce("4");
    storeReturns({ ok: true, correct: true, points: 50 });
    await POST(req({ challengeId: "c-1", flag: "CTF{x}" }));
    expect(recentSolves.captureRecentSolvesGeneration.mock.invocationCallOrder[0]).toBeLessThan(
      submitFlag.mock.invocationCallOrder[0],
    );
    expect(recentSolves.recordRecentSolve).toHaveBeenCalledWith({
      module: "classic",
      challengeId: "c-1",
      points: 50,
      playerId: ALICE_ID,
      generation: "4",
    });
  });

  it("does not record an idempotent re-submission or a dry run", async () => {
    session("alice");
    storeReturns({ ok: true, correct: true, points: 0, already: true });
    await POST(req({ challengeId: "c-1", flag: "CTF{x}" }));
    expect(recentSolves.recordRecentSolve).not.toHaveBeenCalled();

    session("boss");
    adminAuth.isAdminPlayer.mockResolvedValue(true);
    adminView.adminSeesHidden.mockResolvedValueOnce(true);
    storeReturns({ ok: true, correct: true, points: 50, dryRun: true });
    await POST(req({ challengeId: "c-1", flag: "CTF{x}" }));
    expect(recentSolves.recordRecentSolve).not.toHaveBeenCalled();
  });
});
