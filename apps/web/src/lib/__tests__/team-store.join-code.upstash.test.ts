import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RUN, liveConfigured } from "./live-redis";
import { ADMIN_SETTINGS_KEY } from "@/lib/admin-store";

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

const WINDOW_FIELDS = [
  "teamRegistrationOpen",
  "registrationStartsAt",
  "registrationEndsAt",
  "scoringEndsAt",
] as const;

// Use cryptographically random bytes so concurrent test runs get
// independent collision keys.
const COLLISION_CODE = Array.from(
  randomBytes(6),
  (byte) => ALPHABET[byte % ALPHABET.length],
).join("");
const PLAYER = `vt-${RUN}-collision-player`;
const SLUG = `vt-${RUN}-collision-team`;

const JOIN_CODE_KEY = `ctf:joincode:${COLLISION_CODE}`;
const EXISTING_TEAM = `existing-team-${RUN}`;
const TEAM_KEY = `ctf:team:${SLUG}`;
const MEMBERS_KEY = `${TEAM_KEY}:members`;
const USER_KEY = `ctf:user:${PLAYER}`;

describe.skipIf(!liveConfigured)("join-code collision against live Redis", () => {
  let store: typeof import("@/lib/team-store");
  let pipeline: (typeof import("@/lib/upstash"))["upstashPipeline"];
  let savedWindowSettings: (string | null)[] | undefined;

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

    const [settings] = await pipeline([
      ["HMGET", ADMIN_SETTINGS_KEY, ...WINDOW_FIELDS],
    ]);
    savedWindowSettings = settings.result as (string | null)[];

    await pipeline([
      ["HDEL", ADMIN_SETTINGS_KEY, ...WINDOW_FIELDS],
    ]);

    await pipeline([
      ["DEL", TEAM_KEY, MEMBERS_KEY, USER_KEY],
    ]);
  });

  afterAll(async () => {
    if (pipeline) {
      await pipeline([
        [
          "EVAL",
          "local value = redis.call('GET', KEYS[1]); if value == ARGV[1] or value == ARGV[2] then return redis.call('DEL', KEYS[1]) end; return 0",
          "1",
          JOIN_CODE_KEY,
          EXISTING_TEAM,
          SLUG,
        ],
        ["DEL", TEAM_KEY, MEMBERS_KEY, USER_KEY],
      ]);
    }

    if (pipeline && savedWindowSettings) {
      const restoreCommands: (string | number)[][] = [
        ["HDEL", ADMIN_SETTINGS_KEY, ...WINDOW_FIELDS],
      ];

      for (const [i, field] of WINDOW_FIELDS.entries()) {
        const value = savedWindowSettings[i];
        if (value !== null) {
          restoreCommands.push(["HSET", ADMIN_SETTINGS_KEY, field, value]);
        }
      }

      await pipeline(restoreCommands);
    }

    vi.doUnmock("node:crypto");
    vi.unstubAllEnvs();
  });

  it("does not overwrite an existing join-code mapping after exhausting retries", async () => {
    const [reservation] = await pipeline([
      ["SET", JOIN_CODE_KEY, EXISTING_TEAM, "NX"],
    ]);
    expect(reservation.result).toBe("OK");

    const [before] = await pipeline([["GET", JOIN_CODE_KEY]]);
    expect(before.result).toBe(EXISTING_TEAM);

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
    expect(after.result).toBe(EXISTING_TEAM);

    // A failed reservation must not leave partial team-creation writes.
    expect(team.result).toBe(0);
    expect(members.result).toBe(0);
    expect(user.result).toBe(0);
  });
});
