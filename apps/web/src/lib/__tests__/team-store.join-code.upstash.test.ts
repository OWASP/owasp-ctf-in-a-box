import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RUN, liveConfigured } from "./live-redis";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => {
    throw new Error("Cookie fallback must not be used");
  },
}));
vi.mock("@/lib/activity-log", () => ({
  logActivity: vi.fn().mockResolvedValue(undefined),
}));

const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

// Derive a run-specific, valid six-character join code.
const RUN_CODE = RUN.replace(/[^a-z0-9]/g, "");
const COLLISION_CODE = Array.from({ length: 6 }, (_, i) => {
  const char = RUN_CODE[i] ?? "0";
  return ALPHABET[parseInt(char, 36) % ALPHABET.length];
}).join("");

const PLAYER = `vt-${RUN}-collision-player`;
const SLUG = `vt-${RUN}-collision-team`;

const JOIN_CODE_KEY = `ctf:joincode:${COLLISION_CODE}`;
const TEAM_KEY = `ctf:team:${SLUG}`;
const MEMBERS_KEY = `${TEAM_KEY}:members`;
const USER_KEY = `ctf:user:${PLAYER}`;

describe.skipIf(!liveConfigured)("join-code collision against live Redis", () => {
  let store: typeof import("@/lib/team-store");
  let pipeline: (typeof import("@/lib/upstash"))["upstashPipeline"];

  beforeAll(async () => {
    vi.stubEnv("TEAM_WRITES_ENABLED", "true");

    // Generate the same run-specific code for every candidate.
    let draw = 0;
    vi.doMock("node:crypto", async (importOriginal) => {
      const actual = await importOriginal<typeof import("node:crypto")>();
      return {
        ...actual,
        randomInt: () => {
          const char = COLLISION_CODE[draw % 6];
          draw++;
          return ALPHABET.indexOf(char);
        },
      };
    });

    vi.resetModules();

    store = await import("@/lib/team-store");
    ({ upstashPipeline: pipeline } = await import("@/lib/upstash"));

    await pipeline([
      ["DEL", JOIN_CODE_KEY, TEAM_KEY, MEMBERS_KEY, USER_KEY],
    ]);
  });

  afterAll(async () => {
    if (pipeline) {
      await pipeline([
        ["DEL", JOIN_CODE_KEY, TEAM_KEY, MEMBERS_KEY, USER_KEY],
      ]);
    }

    vi.doUnmock("node:crypto");
    vi.unstubAllEnvs();
  });

  it("does not overwrite an existing join-code mapping after exhausting retries", async () => {
    await pipeline([
      ["SET", JOIN_CODE_KEY, "existing-team"],
    ]);

    const [before] = await pipeline([["GET", JOIN_CODE_KEY]]);
    expect(before.result).toBe("existing-team");

    const result = await store.createTeam(
      PLAYER,
      `VT ${RUN} Collision Team`,
    );

    expect(result).toEqual({
      ok: false,
      error: "Couldn't generate a unique join code. Please try again",
    });

    const [after, team, members, user] = await pipeline([
      ["GET", JOIN_CODE_KEY],
      ["EXISTS", TEAM_KEY],
      ["EXISTS", MEMBERS_KEY],
      ["EXISTS", USER_KEY],
    ]);

    // The existing mapping must survive every failed reservation attempt.
    expect(after.result).toBe("existing-team");

    // A failed reservation must not leave partial team-creation writes.
    expect(team.result).toBe(0);
    expect(members.result).toBe(0);
    expect(user.result).toBe(0);
  });
});
