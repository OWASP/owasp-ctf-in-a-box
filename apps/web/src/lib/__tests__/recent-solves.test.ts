// The projector feed's contracts:
//
//   1. The WRITE is fail-open, resolves the team from the player id, and
//      stores only the team's immutable id + incarnation (`createdAt`) — never
//      a player id or login. Deduplication uses the separate seen set.
//   2. The READ is a field-by-field public projection: team names and
//      incarnations are resolved at display time (so renames appear
//      immediately, disbanded teams are omitted, and a recreated team reusing
//      a slug cannot inherit old rows), a hidden module, deleted item,
//      disabled target or locked classic story step is DROPPED, not redacted,
//      and a failed Redis read throws for the route to 503.
//   3. Support progress reset clears feed rows and seen entries unless another
//      teammate still holds the solve. The snapshot it works from throws on a
//      failed read, so the reset stops before it deletes anything.
import { inspect } from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  RECENT_SOLVES_DATA_KEY,
  RECENT_SOLVES_GENERATION_KEY,
  RECENT_SOLVES_KEY,
  RECENT_SOLVES_MAX,
  RECENT_SOLVES_SEEN_KEY,
} from "@/lib/recent-solves-keys";

const mocks = vi.hoisted(() => ({
  getViewerTeam: vi.fn(),
  upstashEval: vi.fn(),
  upstashPipeline: vi.fn(),
  getAdminSettings: vi.fn(),
  listChallenges: vi.fn(),
  listStories: vi.fn(),
  listQuestions: vi.fn(),
  getChallengeCatalog: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/team-store", () => ({ getViewerTeam: mocks.getViewerTeam }));
vi.mock("@/lib/upstash", async (importOriginal) => ({
  assertPipelineOk: (await importOriginal<typeof import("@/lib/upstash")>()).assertPipelineOk,
  upstashEval: mocks.upstashEval,
  upstashPipeline: mocks.upstashPipeline,
}));
vi.mock("@/lib/admin-store", () => ({ getAdminSettings: mocks.getAdminSettings }));
vi.mock("@/lib/classic-store", () => ({
  listChallenges: mocks.listChallenges,
  listStories: mocks.listStories,
}));
vi.mock("@/lib/quiz-store", () => ({ listQuestions: mocks.listQuestions }));
vi.mock("@/lib/challenges", () => ({ getChallengeCatalog: mocks.getChallengeCatalog }));

import {
  captureRecentSolvesGeneration,
  clearPlayerRecentSolves,
  listRecentSolves,
  recentSolveEventId,
  recordRecentSolve,
  snapshotPlayerFeedContext,
} from "@/lib/recent-solves";

const T = "2026-08-24T10:00:00.000Z";
const TEAM_CREATED = "2026-08-24T08:00:00.000Z";
const ALICE_ID = "11111111-1111-4111-8111-111111111111";
const BOB_ID = "22222222-2222-4222-8222-222222222222";

type Event = {
  module: "classic" | "quiz" | "secure-development";
  app?: string;
  challengeId: string;
  points: number;
  teamId: string;
  teamCreatedAt: string;
  at: string;
};

const stored = (over: Partial<Event> = {}): Event => ({
  module: "classic",
  challengeId: "c1",
  points: 50,
  teamId: "red",
  teamCreatedAt: TEAM_CREATED,
  at: T,
  ...over,
});

const DEFAULT_TEAMS: Record<string, { name: string; createdAt: string } | null> = {
  red: { name: "Red Team", createdAt: TEAM_CREATED },
  blue: { name: "Blue Team", createdAt: TEAM_CREATED },
};

/** Feed ids in stored order + their raw hash values + live team info. */
function readReturns(
  rows: [id: string, event: unknown][],
  teams: Record<string, { name: string; createdAt: string } | null> = DEFAULT_TEAMS,
) {
  mocks.upstashPipeline.mockImplementation(async (commands: string[][]) => {
    if (commands[0][0] === "ZREVRANGE") {
      const start = Number(commands[0][2]);
      const stop = Number(commands[0][3]);
      const ids = rows.map(([id]) => id);
      const end = stop < 0 ? ids.length + stop : stop;
      return [{ result: ids.slice(start, end + 1) }];
    }
    if (commands[0][0] === "HMGET" && commands[0][1] === RECENT_SOLVES_DATA_KEY) {
      const ids = commands[0].slice(2);
      return [{ result: ids.map((id) => rows.find(([rowId]) => rowId === id)?.[1] ?? null) }];
    }
    if (commands[0][0] === "HMGET" && String(commands[0][1]).startsWith("ctf:team:")) {
      return commands.map((cmd) => {
        const slug = String(cmd[1]).replace(/^ctf:team:/, "");
        const team = slug in teams ? teams[slug] : null;
        return { result: team ? [team.name, team.createdAt] : [null, null] };
      });
    }
    throw new Error(`unexpected command ${commands[0][0]}`);
  });
}

function readDefaults() {
  process.env.SCORE_IMAGE = "ghcr.io/owasp/ctf-scorer:test";
  mocks.getAdminSettings.mockResolvedValue({
    enabledModuleIds: ["classic", "quiz", "secure-development"],
    secureDevTargets: ["dvwa"],
  });
  mocks.listChallenges.mockResolvedValue([{ id: "c1", title: "Robots Only", points: 50 }]);
  mocks.listStories.mockResolvedValue([]);
  mocks.listQuestions.mockResolvedValue([{ id: "q1", prompt: "What is XSS?", points: 10 }]);
  mocks.getChallengeCatalog.mockResolvedValue({
    byApp: {
      dvwa: [{ app: "dvwa", id: "s1", description: "SQL Injection", points: 30 }],
      webgoat: [{ app: "webgoat", id: "w1", description: "Disabled target", points: 40 }],
    },
    total: 2,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  readDefaults();
  mocks.getViewerTeam.mockResolvedValue({ slug: "red", name: "Red Team", members: [ALICE_ID] });
  mocks.upstashPipeline.mockResolvedValue([{ result: TEAM_CREATED }]);
  mocks.upstashEval.mockResolvedValue({ result: 1 });
});

describe("recordRecentSolve", () => {
  it("resolves the team from playerId and stores teamId + teamCreatedAt with the seen-set key", async () => {
    await recordRecentSolve({
      module: "classic",
      challengeId: "c1",
      points: 50,
      playerId: ALICE_ID,
      at: T,
      generation: "7",
    });
    expect(mocks.getViewerTeam).toHaveBeenCalledWith(ALICE_ID);
    expect(mocks.upstashEval).toHaveBeenCalledTimes(1);
    const [, keys, args] = mocks.upstashEval.mock.calls[0];
    expect(keys).toEqual([
      RECENT_SOLVES_KEY,
      RECENT_SOLVES_DATA_KEY,
      RECENT_SOLVES_GENERATION_KEY,
      RECENT_SOLVES_SEEN_KEY,
    ]);
    expect(args[0]).toBe(`classic:-:c1:red:${TEAM_CREATED}`);
    expect(args[1]).toBe(String(Date.parse(T)));
    expect(args[3]).toBe(String(RECENT_SOLVES_MAX));
    expect(args[4]).toBe("7");
    const event = JSON.parse(String(args[2]));
    expect(event).toEqual({
      module: "classic",
      challengeId: "c1",
      points: 50,
      teamId: "red",
      teamCreatedAt: TEAM_CREATED,
      at: T,
    });
    expect(JSON.stringify(event)).not.toContain(ALICE_ID);
    expect(JSON.stringify(event)).not.toContain("Red Team");
  });

  it("writes no line for a teamless solve or a team missing createdAt", async () => {
    mocks.getViewerTeam.mockResolvedValueOnce(null);
    await recordRecentSolve({ module: "quiz", challengeId: "q1", points: 10, playerId: ALICE_ID, generation: "0" });
    expect(mocks.upstashEval).not.toHaveBeenCalled();

    mocks.upstashPipeline.mockResolvedValueOnce([{ result: null }]);
    await recordRecentSolve({ module: "quiz", challengeId: "q1", points: 10, playerId: ALICE_ID, generation: "0" });
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });

  it("writes nothing when the reset-generation capture failed", async () => {
    await recordRecentSolve({ module: "classic", challengeId: "c1", points: 50, playerId: ALICE_ID, generation: null });
    expect(mocks.getViewerTeam).not.toHaveBeenCalled();
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });

  it("resolves at the write timeout even when the store hangs", async () => {
    vi.useFakeTimers();
    try {
      mocks.upstashEval.mockReturnValue(new Promise(() => {}));
      const pending = recordRecentSolve({
        module: "classic",
        challengeId: "c1",
        points: 50,
        playerId: ALICE_ID,
        generation: "0",
      });
      await vi.advanceTimersByTimeAsync(1500);
      await expect(pending).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts the deadline before a slow team lookup and never writes after it", async () => {
    vi.useFakeTimers();
    try {
      mocks.getViewerTeam.mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(() => resolve({ slug: "red", name: "Red Team", members: [ALICE_ID] }), 5000),
          ),
      );
      let settled = false;
      const pending = recordRecentSolve({
        module: "classic",
        challengeId: "c1",
        points: 50,
        playerId: ALICE_ID,
        generation: "0",
      }).then(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(1499);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toBeUndefined();
      expect(settled).toBe(true);

      await vi.advanceTimersByTimeAsync(5000);
      expect(mocks.upstashEval).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("swallows a team lookup rejection that arrives after the deadline", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let rejectTeam: (err: Error) => void = () => {};
      mocks.getViewerTeam.mockImplementation(
        () =>
          new Promise((_, reject) => {
            rejectTeam = reject;
          }),
      );
      const pending = recordRecentSolve({
        module: "classic",
        challengeId: "c1",
        points: 50,
        playerId: ALICE_ID,
        generation: "0",
      });
      await vi.advanceTimersByTimeAsync(1500);
      await expect(pending).resolves.toBeUndefined();

      rejectTeam(new Error("late team read failure"));
      await vi.advanceTimersByTimeAsync(0);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      warn.mockRestore();
    }
  });

  it("fails open when the team read or the write fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mocks.getViewerTeam.mockRejectedValueOnce(new Error("redis down"));
      await expect(
        recordRecentSolve({ module: "classic", challengeId: "c1", points: 50, playerId: ALICE_ID, generation: "0" }),
      ).resolves.toBeUndefined();

      mocks.upstashEval.mockRejectedValueOnce(new Error("redis down"));
      await expect(
        recordRecentSolve({ module: "classic", challengeId: "c1", points: 50, playerId: ALICE_ID, generation: "0" }),
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it("never logs flags, tokens or own properties when recording fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const secretErr = new Error("upstash connection reset");
      Object.assign(secretErr, {
        command: ["EVAL", "RECORD_SCRIPT"],
        flag: "CTF{super_secret_flag}",
        token: "bearer-secret-token",
        cause: { internalKey: "secret-key-12345" },
      });
      mocks.upstashEval.mockRejectedValueOnce(secretErr);

      await recordRecentSolve({
        module: "classic",
        challengeId: "c1",
        points: 50,
        playerId: ALICE_ID,
        generation: "0",
      });

      expect(warn).toHaveBeenCalled();
      for (const call of warn.mock.calls) {
        for (const arg of call) {
          expect(typeof arg).toBe("string");
        }
      }
      const logged = warn.mock.calls.map((call) => call.map((arg) => inspect(arg, { depth: 5 })).join(" ")).join("\n");
      expect(logged).not.toContain("CTF{super_secret_flag}");
      expect(logged).not.toContain("bearer-secret-token");
      expect(logged).not.toContain("secret-key-12345");
    } finally {
      warn.mockRestore();
    }
  });

  it("sanitizes non-Error throws so thrown strings or objects never leak into logs", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mocks.upstashEval.mockRejectedValueOnce("CTF{thrown_string_flag}");
      await recordRecentSolve({ module: "classic", challengeId: "c1", points: 50, playerId: ALICE_ID, generation: "0" });

      mocks.upstashEval.mockRejectedValueOnce({ leak: "CTF{thrown_object_flag}" });
      await recordRecentSolve({ module: "classic", challengeId: "c1", points: 50, playerId: ALICE_ID, generation: "0" });

      const logged = warn.mock.calls.map((call) => call.map((arg) => inspect(arg, { depth: 5 })).join(" ")).join("\n");
      expect(logged).not.toContain("CTF{thrown_string_flag}");
      expect(logged).not.toContain("CTF{thrown_object_flag}");
      expect(logged).toContain("non-Error throw");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("captureRecentSolvesGeneration", () => {
  it("returns the stored generation with a short explicit timeout, treating an absent key as 0", async () => {
    mocks.upstashPipeline.mockResolvedValueOnce([{ result: "5" }]);
    await expect(captureRecentSolvesGeneration()).resolves.toBe("5");
    expect(mocks.upstashPipeline).toHaveBeenLastCalledWith(
      [["GET", RECENT_SOLVES_GENERATION_KEY]],
      { timeoutMs: 1500 },
    );

    mocks.upstashPipeline.mockResolvedValueOnce([{ result: null }]);
    await expect(captureRecentSolvesGeneration()).resolves.toBe("0");
  });

  it("returns null on a failed read instead of throwing into the solve route", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      mocks.upstashPipeline.mockResolvedValueOnce([{ error: "READONLY" }]);
      await expect(captureRecentSolvesGeneration()).resolves.toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("listRecentSolves", () => {
  it("resolves current team names and public titles, and drops deleted, disabled and malformed lines", async () => {
    readReturns([
      [`classic:-:c1:red:${TEAM_CREATED}`, JSON.stringify(stored())],
      [`classic:-:gone:red:${TEAM_CREATED}`, JSON.stringify(stored({ challengeId: "gone" }))],
      [`quiz:-:q1:red:${TEAM_CREATED}`, JSON.stringify(stored({ module: "quiz", challengeId: "q1", points: 10 }))],
      [
        `secure-development:dvwa:s1:red:${TEAM_CREATED}`,
        JSON.stringify(
          stored({ module: "secure-development", app: "dvwa", challengeId: "s1", points: 30 }),
        ),
      ],
      [
        `secure-development:webgoat:w1:red:${TEAM_CREATED}`,
        JSON.stringify(
          stored({ module: "secure-development", app: "webgoat", challengeId: "w1", points: 40 }),
        ),
      ],
      [`classic:-:bad:red:${TEAM_CREATED}`, "{not json"],
    ]);

    expect(await listRecentSolves()).toEqual([
      { team: "Red Team", title: "Robots Only", module: "classic", points: 50, at: T },
      { team: "Red Team", title: "What is XSS?", module: "quiz", points: 10, at: T },
      { team: "Red Team", title: "SQL Injection", module: "secure-development", points: 30, at: T },
    ]);
    const body = JSON.stringify(await listRecentSolves());
    for (const secret of ["red", ALICE_ID, "c1", "dvwa", "s1", TEAM_CREATED]) expect(body).not.toContain(secret);
  });

  it("shows a renamed team's current name, omits disbanded teams, and rejects reused slugs with a new createdAt", async () => {
    const NEW_CREATED = "2026-08-24T11:30:00.000Z";
    const rows: [string, string][] = [
      [`classic:-:c1:red:${TEAM_CREATED}`, JSON.stringify(stored({ teamId: "red", teamCreatedAt: TEAM_CREATED }))],
      [
        `quiz:-:q1:reused-slug:${TEAM_CREATED}`,
        JSON.stringify(stored({ module: "quiz", challengeId: "q1", points: 10, teamId: "reused-slug", teamCreatedAt: TEAM_CREATED })),
      ],
      [
        `secure-development:dvwa:s1:disbanded-slug:${TEAM_CREATED}`,
        JSON.stringify(stored({ module: "secure-development", app: "dvwa", challengeId: "s1", points: 30, teamId: "disbanded-slug", teamCreatedAt: TEAM_CREATED })),
      ],
    ];
    readReturns(rows, {
      red: { name: "Crimson Squad", createdAt: TEAM_CREATED },
      "reused-slug": { name: "Replacement Team", createdAt: NEW_CREATED },
    });

    const out = await listRecentSolves();
    expect(out).toEqual([{ team: "Crimson Squad", title: "Robots Only", module: "classic", points: 50, at: T }]);
    expect(JSON.stringify(out)).not.toContain("Replacement Team");
    expect(JSON.stringify(out)).not.toContain("disbanded-slug");
  });

  it("drops classic story steps beyond the first for an anonymous projector", async () => {
    mocks.listChallenges.mockResolvedValue([
      { id: "c1", title: "Step One", points: 10 },
      { id: "c2", title: "Hidden Step Two", points: 20 },
    ]);
    mocks.listStories.mockResolvedValue([{ id: "s", title: "Story", intro: "", steps: ["c1", "c2"] }]);
    readReturns([
      [`classic:-:c2:red:${TEAM_CREATED}`, JSON.stringify(stored({ challengeId: "c2", points: 20 }))],
      [`classic:-:c1:red:${TEAM_CREATED}`, JSON.stringify(stored({ challengeId: "c1", points: 10 }))],
    ]);

    const out = await listRecentSolves();
    expect(out).toEqual([{ team: "Red Team", title: "Step One", module: "classic", points: 10, at: T }]);
    expect(JSON.stringify(out)).not.toContain("Hidden Step Two");
    expect(out.map((item) => item.points)).not.toContain(20);
  });

  it("filters unreleased classic challenges before calculating story positions", async () => {
    const futureMs = Date.now() + 1_000_000;
    mocks.listChallenges.mockResolvedValue([
      { id: "c1", title: "Unreleased Step One", points: 10, enabled: false, releaseAt: new Date(futureMs).toISOString() },
      { id: "c2", title: "Step Two", points: 20 },
    ]);
    mocks.listStories.mockResolvedValue([{ id: "s", title: "Story", intro: "", steps: ["c1", "c2"] }]);
    readReturns([
      [`classic:-:c2:red:${TEAM_CREATED}`, JSON.stringify(stored({ challengeId: "c2", points: 20 }))],
      [`classic:-:c1:red:${TEAM_CREATED}`, JSON.stringify(stored({ challengeId: "c1", points: 10 }))],
    ]);

    const out = await listRecentSolves();
    expect(out).toEqual([{ team: "Red Team", title: "Step Two", module: "classic", points: 20, at: T }]);
  });

  it("fails closed on lister and visibility-settings rejections", async () => {
    readReturns([
      [`classic:-:c1:red:${TEAM_CREATED}`, JSON.stringify(stored())],
      [`quiz:-:q1:red:${TEAM_CREATED}`, JSON.stringify(stored({ module: "quiz", challengeId: "q1", points: 10 }))],
      [
        `secure-development:dvwa:s1:red:${TEAM_CREATED}`,
        JSON.stringify(stored({ module: "secure-development", app: "dvwa", challengeId: "s1", points: 30 })),
      ],
    ]);

    mocks.listChallenges.mockRejectedValueOnce(new Error("disk error"));
    expect((await listRecentSolves()).map((s) => s.module)).toEqual(["quiz", "secure-development"]);

    mocks.listStories.mockRejectedValueOnce(new Error("stories unavailable"));
    expect((await listRecentSolves()).map((s) => s.module)).toEqual(["quiz", "secure-development"]);

    mocks.listQuestions.mockRejectedValueOnce(new Error("quiz store down"));
    expect((await listRecentSolves()).map((s) => s.module)).toEqual(["classic", "secure-development"]);

    mocks.getChallengeCatalog.mockRejectedValueOnce(new Error("catalog unavailable"));
    expect((await listRecentSolves()).map((s) => s.module)).toEqual(["classic", "quiz"]);

    mocks.getAdminSettings.mockRejectedValueOnce(new Error("settings unavailable"));
    expect(await listRecentSolves()).toEqual([]);
  });

  it("applies SCORE_IMAGE defaults only after a successful settings read with no overrides", async () => {
    readReturns([
      [
        `secure-development:webgoat:w1:red:${TEAM_CREATED}`,
        JSON.stringify(stored({ module: "secure-development", app: "webgoat", challengeId: "w1", points: 40 })),
      ],
    ]);

    mocks.getAdminSettings.mockRejectedValueOnce(new Error("redis blip"));
    expect(await listRecentSolves()).toEqual([]);

    mocks.getAdminSettings.mockResolvedValueOnce({ enabledModuleIds: null, secureDevTargets: null });
    expect(await listRecentSolves()).toEqual([
      { team: "Red Team", title: "Disabled target", module: "secure-development", points: 40, at: T },
    ]);
  });

  it("does not let hidden newest lines consume the projector's slots", async () => {
    mocks.listChallenges.mockResolvedValue([
      { id: "step1", title: "Step One", points: 10 },
      { id: "step2", title: "Locked Two", points: 20 },
      { id: "step3", title: "Locked Three", points: 30 },
    ]);
    mocks.listStories.mockResolvedValue([{ id: "s", title: "Story", intro: "", steps: ["step1", "step2", "step3"] }]);
    mocks.listQuestions.mockResolvedValue(
      Array.from({ length: 6 }, (_, i) => ({ id: `q${i + 1}`, prompt: `Question ${i + 1}`, points: 10 })),
    );
    const quizRows = Array.from(
      { length: 6 },
      (_, i): [string, string] => [
        `quiz:-:q${i + 1}:red:${TEAM_CREATED}`,
        JSON.stringify(stored({ module: "quiz", challengeId: `q${i + 1}`, points: 10 })),
      ],
    );
    readReturns([
      [`classic:-:step2:red:${TEAM_CREATED}`, JSON.stringify(stored({ challengeId: "step2", points: 20 }))],
      [`classic:-:step3:blue:${TEAM_CREATED}`, JSON.stringify(stored({ challengeId: "step3", points: 30, teamId: "blue" }))],
      [`classic:-:gone:red:${TEAM_CREATED}`, JSON.stringify(stored({ challengeId: "gone" }))],
      ...quizRows,
    ]);

    const out = await listRecentSolves();
    expect(out.map((item) => item.title)).toEqual([
      "Question 1",
      "Question 2",
      "Question 3",
      "Question 4",
      "Question 5",
    ]);
    expect(JSON.stringify(out)).not.toContain("Locked");
  });

  it("drops every line whose module is switched off", async () => {
    mocks.getAdminSettings.mockResolvedValue({
      enabledModuleIds: ["quiz"],
      secureDevTargets: ["dvwa"],
    });
    readReturns([
      [`classic:-:c1:red:${TEAM_CREATED}`, JSON.stringify(stored())],
      [`quiz:-:q1:red:${TEAM_CREATED}`, JSON.stringify(stored({ module: "quiz", challengeId: "q1", points: 10 }))],
    ]);

    expect(await listRecentSolves()).toEqual([
      { team: "Red Team", title: "What is XSS?", module: "quiz", points: 10, at: T },
    ]);
  });

  it("throws on a failed sorted-set, hash, or team-info read, so the route can 503", async () => {
    mocks.upstashPipeline.mockResolvedValueOnce([{ error: "NOAUTH" }]);
    await expect(listRecentSolves()).rejects.toThrow("recent solves read failed");

    mocks.upstashPipeline
      .mockResolvedValueOnce([{ result: [`classic:-:c1:red:${TEAM_CREATED}`] }])
      .mockResolvedValueOnce([{ error: "NOAUTH" }]);
    await expect(listRecentSolves()).rejects.toThrow("recent solves read failed");

    mocks.upstashPipeline
      .mockResolvedValueOnce([{ result: [`classic:-:c1:red:${TEAM_CREATED}`] }])
      .mockResolvedValueOnce([{ result: [JSON.stringify(stored())] }])
      .mockResolvedValueOnce([{ error: "NOAUTH" }]);
    await expect(listRecentSolves()).rejects.toThrow("recent solves read failed");
  });

  it("reads the bounded retained window and never asks for zero", async () => {
    readReturns([]);
    expect(await listRecentSolves(0)).toEqual([]);
    expect(mocks.upstashPipeline).not.toHaveBeenCalled();

    readReturns([]);
    await listRecentSolves();
    expect(mocks.upstashPipeline.mock.calls[0][0][0]).toEqual([
      "ZREVRANGE",
      RECENT_SOLVES_KEY,
      0,
      RECENT_SOLVES_MAX - 1,
    ]);
  });
});

describe("support progress reset feed cleanup", () => {
  it("removes feed rows and seen entries for solves no remaining teammate holds, while preserving teammate-held solves", async () => {
    mocks.upstashPipeline
      // snapshotPlayerFeedContext: team + classic HKEYS + quiz HKEYS
      .mockResolvedValueOnce([
        { result: "red" },
        { result: ["c1", "c2"] },
        { result: ["q1"] },
      ])
      // snapshotPlayerFeedContext: team createdAt + members
      .mockResolvedValueOnce([
        { result: TEAM_CREATED },
        { result: [ALICE_ID, BOB_ID] },
      ])
      // clearPlayerRecentSolves: teammate HEXISTS checks for c1 (Bob has it=1), c2 (0), q1 (0), dvwa:s1 (0)
      .mockResolvedValueOnce([
        { result: 1 },
        { result: 0 },
        { result: 0 },
        { result: 0 },
      ])
      // clearPlayerRecentSolves: ZREM + HDEL + SREM
      .mockResolvedValueOnce([{ result: 3 }, { result: 3 }, { result: 3 }]);

    const snap = await snapshotPlayerFeedContext(ALICE_ID);
    expect(snap).toEqual({
      teamId: "red",
      teamCreatedAt: TEAM_CREATED,
      teammates: [BOB_ID],
      classicIds: ["c1", "c2"],
      quizIds: ["q1"],
    });

    await clearPlayerRecentSolves(snap, [{ target: "dvwa", challengeId: "s1" }]);

    const expectedRemoved = [
      recentSolveEventId("classic", undefined, "c2", "red", TEAM_CREATED),
      recentSolveEventId("quiz", undefined, "q1", "red", TEAM_CREATED),
      recentSolveEventId("secure-development", "dvwa", "s1", "red", TEAM_CREATED),
    ];
    expect(mocks.upstashPipeline).toHaveBeenLastCalledWith([
      ["ZREM", RECENT_SOLVES_KEY, ...expectedRemoved],
      ["HDEL", RECENT_SOLVES_DATA_KEY, ...expectedRemoved],
      ["SREM", RECENT_SOLVES_SEEN_KEY, ...expectedRemoved],
    ]);
  });

  it("throws when a snapshot read fails, instead of answering null as for a player without a team", async () => {
    const team = [{ result: "red" }, { result: ["c1"] }, { result: ["q1"] }];

    mocks.upstashPipeline.mockRejectedValueOnce(new Error("redis down"));
    await expect(snapshotPlayerFeedContext(ALICE_ID)).rejects.toThrow("redis down");

    mocks.upstashPipeline.mockResolvedValueOnce([{ result: "red" }, { error: "WRONGTYPE" }, { result: [] }]);
    await expect(snapshotPlayerFeedContext(ALICE_ID)).rejects.toThrow(/\(reset feed snapshot\): WRONGTYPE/);

    mocks.upstashPipeline.mockResolvedValueOnce(team).mockRejectedValueOnce(new Error("redis down"));
    await expect(snapshotPlayerFeedContext(ALICE_ID)).rejects.toThrow("redis down");

    mocks.upstashPipeline
      .mockResolvedValueOnce(team)
      .mockResolvedValueOnce([{ result: TEAM_CREATED }, { error: "WRONGTYPE" }]);
    await expect(snapshotPlayerFeedContext(ALICE_ID)).rejects.toThrow(/\(reset feed snapshot team\): WRONGTYPE/);
  });

  it("answers null for a player without a team and for a team without createdAt", async () => {
    mocks.upstashPipeline.mockResolvedValueOnce([{ result: null }, { result: ["c1"] }, { result: [] }]);
    await expect(snapshotPlayerFeedContext(ALICE_ID)).resolves.toBeNull();

    mocks.upstashPipeline
      .mockResolvedValueOnce([{ result: "red" }, { result: ["c1"] }, { result: [] }])
      .mockResolvedValueOnce([{ result: null }, { result: [ALICE_ID] }]);
    await expect(snapshotPlayerFeedContext(ALICE_ID)).resolves.toBeNull();
  });
});
