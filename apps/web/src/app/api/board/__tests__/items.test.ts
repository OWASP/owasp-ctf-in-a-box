// /api/board/items — the expanded leaderboard rows' per-item quiz/classic
// completion. The pins that matter: player-id validation (this is a public
// route), the members' UNION for team rosters, module gating, and that
// nothing grading-shaped can reach the payload.
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isModuleLive: vi.fn<(id: string) => Promise<boolean>>(),
  listQuestions: vi.fn(),
  getViewerQuiz: vi.fn(),
  listChallenges: vi.fn(),
  getViewerClassic: vi.fn(),
  getSession: vi.fn(),
  requireLaunchedApi: vi.fn(),
  listStories: vi.fn(async () => [] as { id: string; title: string; intro: string; steps: string[] }[]),
  getTeamClassicSolvedIds: vi.fn(async () => new Set<string>()),
  unlockingSolvedIds: vi.fn(async () => new Set<string>()),
}));
vi.mock("@/lib/classic-team", () => ({
  getTeamClassicSolvedIds: mocks.getTeamClassicSolvedIds,
  unlockingSolvedIds: mocks.unlockingSolvedIds,
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: mocks.getSession } } }));
vi.mock("@/lib/launch", () => ({ requireLaunchedApi: mocks.requireLaunchedApi }));
vi.mock("@/lib/enabled-modules", () => ({ isModuleLive: mocks.isModuleLive }));
vi.mock("@/lib/quiz-store", () => ({ listQuestions: mocks.listQuestions, getViewerQuiz: mocks.getViewerQuiz }));
vi.mock("@/lib/classic-store", () => ({
  listChallenges: mocks.listChallenges,
  getViewerClassic: mocks.getViewerClassic,
  listStories: mocks.listStories,
}));

import { GET } from "@/app/api/board/items/route";

// Rows carry player ids; the tests name them for readability.
const P: Record<string, string> = {
  alice: "a11ce000-0000-4000-8000-000000000001",
  bob: "b0b00000-0000-4000-8000-000000000002",
  leader: "1eade500-0000-4000-8000-000000000003",
};
const ids = (names: string) => names.split(",").map((n) => P[n] ?? n).join(",");
const req = (names: string) => new Request(`http://box/api/board/items?players=${encodeURIComponent(ids(names))}`);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isModuleLive.mockResolvedValue(true);
  mocks.getSession.mockResolvedValue(null);
  mocks.requireLaunchedApi.mockResolvedValue(null);
  mocks.listQuestions.mockResolvedValue([{ id: "q1", prompt: "What is XSS?", points: 50 }]);
  mocks.getViewerQuiz.mockResolvedValue({ answered: {}, attempts: {} });
  mocks.listChallenges.mockResolvedValue([{ id: "c1", title: "Robots Only", points: 50 }]);
  mocks.getViewerClassic.mockResolvedValue({ solved: {}, attempts: {} });
});

describe("GET /api/board/items", () => {
  it("refuses malformed, empty, and oversized player lists", async () => {
    expect((await GET(req(""))).status).toBe(400);
    expect((await GET(req("not a player!"))).status).toBe(400);
    const nine = Array.from({ length: 9 }, (_, i) => `0000000${i}-0000-4000-8000-000000000000`);
    expect((await GET(req(nine.slice(0, 8).join(",")))).status).toBe(200);
    expect((await GET(req(nine.join(",")))).status).toBe(400);
  });

  it("takes player ids, not GitHub logins, under `players`", async () => {
    expect((await GET(req("octocat"))).status).toBe(400);
    const legacy = new Request(`http://box/api/board/items?logins=${P.alice}`);
    expect((await GET(legacy)).status).toBe(400);
    expect((await GET(req("alice"))).status).toBe(200);
  });

  it("unions a roster: an item any member completed is done, with the banked points", async () => {
    mocks.getViewerQuiz.mockImplementation(async (login: string) => ({
      answered: login === P.bob ? { q1: { points: 50, at: "2026-08-24T00:00:00.000Z" } } : {},
      attempts: {},
    }));
    const res = await GET(req("alice,bob"));
    const body = await res.json();
    expect(body.quiz).toEqual([{ id: "q1", label: "What is XSS?", points: 50, done: true, earnedPoints: 50 }]);
    expect(body.classic).toEqual([{ id: "c1", label: "Robots Only", points: 50, done: false }]);
    expect(Object.keys(body).sort()).toEqual(["classic", "classicHiddenSolved", "quiz"]);
  });

  it("returns null for a module that is not live, and never reads its store", async () => {
    mocks.isModuleLive.mockImplementation(async (id: string) => id === "quiz");
    const body = await (await GET(req("alice"))).json();
    expect(body.classic).toBeNull();
    expect(mocks.listChallenges).not.toHaveBeenCalled();
    expect(mocks.getViewerClassic).not.toHaveBeenCalled();
  });

  // Simulates the leak this route must be immune to: a store record that
  // somehow carries grading material. Items are built field by field, so a
  // flag or an answer key on the source object has no path into the payload.
  it("never echoes grading fields from the public records", async () => {
    mocks.listChallenges.mockResolvedValue([
      { id: "c1", title: "Robots Only", points: 50, flag: "CTF{leak}", flagnorm: "ctf{leak}" },
    ]);
    mocks.listQuestions.mockResolvedValue([
      { id: "q1", prompt: "What is XSS?", points: 50, correct: ["a"] },
    ]);
    const text = await (await GET(req("alice"))).text();
    expect(text).not.toContain("CTF{leak}");
    expect(text).not.toContain("ctf{leak}");
    expect(text).not.toContain("correct");
  });
});

describe("GET /api/board/items and a failed quiz read", () => {
  it("still ships the classic list, with quiz null and marked unavailable", async () => {
    mocks.listQuestions.mockRejectedValue(new Error("quiz question read failed: NOAUTH"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await GET(req("alice"));
    spy.mockRestore();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.classic).toEqual([{ id: "c1", label: "Robots Only", points: 50, done: false }]);
    expect(body.quiz).toBeNull();
    expect(body.quizUnavailable).toBe(true);
  });

  it("contains a failed viewer read the same way", async () => {
    mocks.getViewerQuiz.mockRejectedValue(new Error("quiz viewer read failed: NOAUTH"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const body = await (await GET(req("alice"))).json();
    spy.mockRestore();
    expect(body.classic).toHaveLength(1);
    expect(body.quiz).toBeNull();
    expect(body.quizUnavailable).toBe(true);
  });

  it("says nothing about availability when the quiz module is simply off", async () => {
    mocks.isModuleLive.mockImplementation(async (id: string) => id === "classic");
    const body = await (await GET(req("alice"))).json();
    expect(body.quiz).toBeNull();
    expect(body).not.toHaveProperty("quizUnavailable");
  });
});

describe("GET /api/board/items and a failed Jeopardy read", () => {
  it("still ships the quiz list, with classic null and marked unavailable", async () => {
    mocks.listChallenges.mockRejectedValue(new Error("classic challenge read failed: NOAUTH"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await GET(req("alice"));
    spy.mockRestore();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.quiz).toEqual([{ id: "q1", label: "What is XSS?", points: 50, done: false }]);
    expect(body.classic).toBeNull();
    expect(body.classicUnavailable).toBe(true);
  });

  it("contains a failed viewer read the same way", async () => {
    mocks.getViewerClassic.mockRejectedValue(new Error("classic viewer read failed: NOAUTH"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const body = await (await GET(req("alice"))).json();
    spy.mockRestore();
    expect(body.quiz).toHaveLength(1);
    expect(body.classic).toBeNull();
    expect(body.classicUnavailable).toBe(true);
  });

  // An unread story list would otherwise ship every step unredacted.
  it("contains a failed story read the same way, shipping no challenge", async () => {
    mocks.listStories.mockRejectedValueOnce(new Error("classic stories read failed: NOAUTH"));
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const text = await (await GET(req("alice"))).text();
    spy.mockRestore();
    expect(text).not.toContain("Robots Only");
    expect(JSON.parse(text).classicUnavailable).toBe(true);
  });

  it("says nothing about availability when the classic module is simply off", async () => {
    mocks.isModuleLive.mockImplementation(async (id: string) => id === "quiz");
    const body = await (await GET(req("alice"))).json();
    expect(body.classic).toBeNull();
    expect(body).not.toHaveProperty("classicUnavailable");
  });
});

describe("GET /api/board/items pre-launch lock (#464)", () => {
  it("refuses with 403 not-launched before launch, reading no challenge list", async () => {
    mocks.requireLaunchedApi.mockResolvedValue(Response.json({ error: "not-launched" }, { status: 403 }));
    const res = await GET(req("alice"));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "not-launched" });
    expect(mocks.listChallenges).not.toHaveBeenCalled();
    expect(mocks.listQuestions).not.toHaveBeenCalled();
  });

  it("asks the lock about the caller session player id, so an admin preview works", async () => {
    mocks.getSession.mockResolvedValue({ user: { id: "3e2b7c6f-4a5d-4f8e-b192-adbecf203152", login: "organizer" } });
    await GET(req("alice"));
    expect(mocks.requireLaunchedApi).toHaveBeenCalledWith("3e2b7c6f-4a5d-4f8e-b192-adbecf203152");
  });

  it("treats a failed session read as signed out, not as an error", async () => {
    mocks.getSession.mockRejectedValue(new Error("bad cookie"));
    const res = await GET(req("alice"));
    expect(res.status).toBe(200);
    expect(mocks.requireLaunchedApi).toHaveBeenCalledWith(undefined);
  });
});

describe("GET /api/board/items and a locked story step (#463)", () => {
  it("redacts a step the team has not unlocked — label, points AND id (ids are derived from titles)", async () => {
    mocks.listChallenges.mockResolvedValue([
      { id: "recon-ab12cd", title: "Recon", points: 10 },
      { id: "secret-sqli-cd34ef", title: "Secret SQLi", points: 50 },
    ]);
    mocks.listStories.mockResolvedValue([{ id: "op", title: "Op", intro: "", steps: ["recon-ab12cd", "secret-sqli-cd34ef"] }]);
    mocks.getViewerClassic.mockResolvedValue({ solved: {}, attempts: {} });
    const body = JSON.stringify(await (await GET(req("alice"))).json());
    expect(body).not.toContain("Secret SQLi");
    expect(body).not.toContain("secret-sqli");
    expect(body).toContain("??? — step 2 of 2");
  });

  it("shows the step once any of the given players (the team) has solved the one before it", async () => {
    mocks.listChallenges.mockResolvedValue([
      { id: "recon-ab12cd", title: "Recon", points: 10 },
      { id: "secret-sqli-cd34ef", title: "Secret SQLi", points: 50 },
    ]);
    mocks.listStories.mockResolvedValue([{ id: "op", title: "Op", intro: "", steps: ["recon-ab12cd", "secret-sqli-cd34ef"] }]);
    mocks.getViewerClassic.mockImplementation(async (l: string) =>
      l === P.bob ? { solved: { "recon-ab12cd": { points: 10, at: "x" } }, attempts: {} } : { solved: {}, attempts: {} },
    );
    // The viewer is on that team (their own team has it open too — review C2).
    mocks.getSession.mockResolvedValue({ user: { id: "0b9e4f3c-1d2a-4c5b-8e6f-7a8b9c0d1e2f", login: "alice" } });
    mocks.getTeamClassicSolvedIds.mockResolvedValue(new Set(["recon-ab12cd"]));
    mocks.unlockingSolvedIds.mockResolvedValue(new Set(["recon-ab12cd"]));
    const body = JSON.stringify(await (await GET(req("alice,bob"))).json());
    expect(body).toContain("Secret SQLi");
    expect(mocks.getTeamClassicSolvedIds).toHaveBeenCalledWith("0b9e4f3c-1d2a-4c5b-8e6f-7a8b9c0d1e2f");
    expect(mocks.unlockingSolvedIds).toHaveBeenCalledWith([P.alice, P.bob]);
  });

  // #602: bob solved step 1 on another team and then joined this one. The
  // solve still counts toward the team's points (bob's row is in the union),
  // but it is older than bob's join here, so it opens step 2 for nobody.
  it("keeps the next step hidden when the team's only solve of the one before it was carried in", async () => {
    mocks.listChallenges.mockResolvedValue([
      { id: "recon-ab12cd", title: "Recon", points: 10 },
      { id: "secret-sqli-cd34ef", title: "Secret SQLi", points: 50 },
    ]);
    mocks.listStories.mockResolvedValue([{ id: "op", title: "Op", intro: "", steps: ["recon-ab12cd", "secret-sqli-cd34ef"] }]);
    mocks.getViewerClassic.mockImplementation(async (l: string) =>
      l === P.bob ? { solved: { "recon-ab12cd": { points: 10, at: "x" } }, attempts: {} } : { solved: {}, attempts: {} },
    );
    // The viewer's OWN team has step 2 open, so only the queried team's
    // carried solve is in question.
    mocks.getSession.mockResolvedValue({ user: { id: "4f3c8d7a-5b6e-4a9f-8203-becfd0314263", login: "carol" } });
    mocks.getTeamClassicSolvedIds.mockResolvedValue(new Set(["recon-ab12cd"]));
    mocks.unlockingSolvedIds.mockResolvedValue(new Set());
    const body = await (await GET(req("alice,bob"))).json();
    expect(JSON.stringify(body)).not.toContain("Secret SQLi");
    expect(body.classic[0]).toMatchObject({ id: "recon-ab12cd", done: true });
  });
});

describe("GET /api/board/items redacts for the VIEWER too (#463, review C2)", () => {
  const setup = () => {
    mocks.listChallenges.mockResolvedValue([
      { id: "recon-ab12cd", title: "Recon", points: 10 },
      { id: "secret-sqli-cd34ef", title: "Secret SQLi", points: 50 },
    ]);
    mocks.listStories.mockResolvedValue([{ id: "op", title: "Op", intro: "", steps: ["recon-ab12cd", "secret-sqli-cd34ef"] }]);
    // The LEADING team has unlocked step 2…
    mocks.getViewerClassic.mockResolvedValue({ solved: { "recon-ab12cd": { points: 10, at: "x" } }, attempts: {} });
    mocks.unlockingSolvedIds.mockResolvedValue(new Set(["recon-ab12cd"]));
  };

  it("never shows a signed-out visitor a step the queried team unlocked but they have not", async () => {
    setup();
    mocks.getSession.mockResolvedValue(null);
    const body = JSON.stringify(await (await GET(req("leader"))).json());
    expect(body).not.toContain("Secret SQLi");
    expect(body).toContain("??? — step 2 of 2");
  });

  it("shows it to a viewer whose OWN team has unlocked it", async () => {
    setup();
    mocks.getSession.mockResolvedValue({ user: { id: "0b9e4f3c-1d2a-4c5b-8e6f-7a8b9c0d1e2f", login: "alice" } });
    mocks.getTeamClassicSolvedIds.mockResolvedValue(new Set(["recon-ab12cd"]));
    const body = JSON.stringify(await (await GET(req("leader"))).json());
    expect(body).toContain("Secret SQLi");
  });
});

// A row that says "8 / 12 solved" over a list showing 3 is the contradiction
// #584 reported. The hidden steps stay placeholders with nothing per position
// (ADR 60: not which ones the team solved, not their points); what crosses is
// ONE count of hidden steps the queried team solved, which the row's own
// solved figure already implies. The caller derives their point total from
// the row's points.
describe("GET /api/board/items reports hidden solved steps as one count (#584)", () => {
  const setup = () => {
    mocks.listChallenges.mockResolvedValue([
      { id: "recon-ab12cd", title: "Recon", points: 10 },
      { id: "secret-sqli-cd34ef", title: "Secret SQLi", points: 1337 },
      { id: "final-ef56gh", title: "Final Boss", points: 4242 },
    ]);
    mocks.listStories.mockResolvedValue([
      { id: "op", title: "Op", intro: "", steps: ["recon-ab12cd", "secret-sqli-cd34ef", "final-ef56gh"] },
    ]);
    // The queried team solved steps 1 and 2; step 3 is open to them but unsolved.
    mocks.getViewerClassic.mockResolvedValue({
      solved: { "recon-ab12cd": { points: 10, at: "x" }, "secret-sqli-cd34ef": { points: 1337, at: "y" } },
      attempts: {},
    });
    mocks.unlockingSolvedIds.mockResolvedValue(new Set(["recon-ab12cd", "secret-sqli-cd34ef"]));
    mocks.getSession.mockResolvedValue(null);
  };
  type Body = { classic: Record<string, unknown>[]; classicHiddenSolved?: number };
  const bodyOf = async (names: string) => (await (await GET(req(names))).json()) as Body;

  it("counts the hidden steps the queried team solved, without saying which", async () => {
    setup();
    const body = await bodyOf("leader");
    expect(body.classicHiddenSolved).toBe(1);
    expect(body.classic).toEqual([
      { id: "recon-ab12cd", label: "Recon", points: 10, done: true, earnedPoints: 10 },
      { id: "locked:op:2", label: "??? — step 2 of 3", points: 0, done: false, hidden: true },
      { id: "locked:op:3", label: "??? — step 3 of 3", points: 0, done: false, hidden: true },
    ]);
  });

  it("never sends a hidden step's points, solved or not", async () => {
    setup();
    const body = JSON.stringify(await (await GET(req("leader"))).json());
    expect(body).not.toContain("1337");
    expect(body).not.toContain("4242");
    expect(body).not.toContain("Secret SQLi");
  });

  it("reports 0 when the team solved no hidden step", async () => {
    setup();
    mocks.getViewerClassic.mockResolvedValue({ solved: { "recon-ab12cd": { points: 10, at: "x" } }, attempts: {} });
    expect((await bodyOf("leader")).classicHiddenSolved).toBe(0);
  });
});

// A hidden challenge does not exist in an expanded row either: absent from the
// payload, for its solvers too, and a story's chain closes up around it.
describe("GET /api/board/items and hidden challenges", () => {
  it("leaves a disabled challenge out, even for a team that solved it", async () => {
    mocks.listChallenges.mockResolvedValue([
      { id: "c1", title: "Robots Only", points: 50 },
      { id: "gone", title: "Withdrawn-title-q7", points: 30, enabled: false },
    ]);
    mocks.getViewerClassic.mockResolvedValue({ solved: { gone: { points: 30, at: "2026-10-01T00:00:00.000Z" } }, attempts: {} });
    const res = await GET(req("alice"));
    const body = await res.json();
    expect(body.classic).toEqual([{ id: "c1", label: "Robots Only", points: 50, done: false }]);
    expect(JSON.stringify(body)).not.toContain("gone");
    expect(JSON.stringify(body)).not.toContain("Withdrawn-title-q7");
    expect(body.classicHiddenSolved).toBe(0);
  });

  it("closes a story's chain around a hidden step", async () => {
    mocks.listStories.mockResolvedValue([{ id: "op", title: "Op", intro: "", steps: ["one", "gone", "three"] }]);
    mocks.listChallenges.mockResolvedValue([
      { id: "one", title: "One", points: 10 },
      { id: "gone", title: "Gone", points: 10, enabled: false },
      { id: "three", title: "Three", points: 10 },
    ]);
    mocks.unlockingSolvedIds.mockResolvedValue(new Set(["one"]));
    mocks.getSession.mockResolvedValue({ user: { id: "0b9e4f3c-1d2a-4c5b-8e6f-7a8b9c0d1e2f", login: "alice" } });
    mocks.getTeamClassicSolvedIds.mockResolvedValue(new Set(["one"]));
    const body = await (await GET(req("alice"))).json();
    expect(body.classic.map((i: { id: string }) => i.id)).toEqual(["one", "three"]);
    mocks.listStories.mockResolvedValue([]);
  });
});
