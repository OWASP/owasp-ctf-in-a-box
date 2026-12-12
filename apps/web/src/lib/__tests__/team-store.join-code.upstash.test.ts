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

const REGEN_SLUG = `vt-${RUN}-regen-team`;
const REGEN_CAPTAIN = `vt-${RUN}-regen-captain`;
const REGEN_OLD_CODE = Array.from(
  randomBytes(6),
  (byte) => ALPHABET[byte % ALPHABET.length],
).join("");
const REGEN_TEAM_KEY = `ctf:team:${REGEN_SLUG}`;
const REGEN_OLD_CODE_KEY = `ctf:joincode:${REGEN_OLD_CODE}`;

describe.skipIf(!liveConfigured)("join-code collision against live Redis", () => {
  let store: typeof import("@/lib/team-store");
  let pipeline: (typeof import("@/lib/upstash"))["upstashPipeline"];
  let assertPipelineOk: (typeof import("@/lib/upstash"))["assertPipelineOk"];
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
    ({ upstashPipeline: pipeline, assertPipelineOk } = await import("@/lib/upstash"));

    const [settings] = assertPipelineOk(
      await pipeline([["HMGET", ADMIN_SETTINGS_KEY, ...WINDOW_FIELDS]]),
      "join-code test: save window settings",
    );
    savedWindowSettings = settings.result as (string | null)[];

    assertPipelineOk(
      await pipeline([["HDEL", ADMIN_SETTINGS_KEY, ...WINDOW_FIELDS]]),
      "join-code test: clear window settings",
    );

    assertPipelineOk(
      await pipeline([["DEL", TEAM_KEY, MEMBERS_KEY, USER_KEY]]),
      "join-code test: clear fixtures",
    );
  });

  afterAll(async () => {
    try {
      if (pipeline) {
        try {
          assertPipelineOk(
            await pipeline([
              [
                "EVAL",
                "local value = redis.call('GET', KEYS[1]); if value == ARGV[1] or value == ARGV[2] then return redis.call('DEL', KEYS[1]) end; return 0",
                "1",
                JOIN_CODE_KEY,
                EXISTING_TEAM,
                SLUG,
              ],
              [
                "EVAL",
                "local value = redis.call('GET', KEYS[1]); if value == ARGV[1] then return redis.call('DEL', KEYS[1]) end; return 0",
                "1",
                REGEN_OLD_CODE_KEY,
                REGEN_SLUG,
              ],
              ["DEL", TEAM_KEY, MEMBERS_KEY, USER_KEY, REGEN_TEAM_KEY],
            ]),
            "join-code test: clean fixtures",
          );
        } finally {
          if (savedWindowSettings) {
            const restoreCommands: (string | number)[][] = [
              ["HDEL", ADMIN_SETTINGS_KEY, ...WINDOW_FIELDS],
            ];

            for (const [i, field] of WINDOW_FIELDS.entries()) {
              const value = savedWindowSettings[i];
              if (value !== null) {
                restoreCommands.push(["HSET", ADMIN_SETTINGS_KEY, field, value]);
              }
            }

            assertPipelineOk(
              await pipeline(restoreCommands),
              "join-code test: restore window settings",
            );
          }
        }
      }
    } finally {
      vi.doUnmock("node:crypto");
      vi.unstubAllEnvs();
    }
  });

  it("does not overwrite an existing join-code mapping after exhausting retries", async () => {
    const [reservation] = assertPipelineOk(
      await pipeline([["SET", JOIN_CODE_KEY, EXISTING_TEAM, "NX"]]),
      "join-code test: reserve collision code",
    );
    expect(reservation.result).toBe("OK");

    const [before] = assertPipelineOk(
      await pipeline([["GET", JOIN_CODE_KEY]]),
      "join-code test: read initial mapping",
    );
    expect(before.result).toBe(EXISTING_TEAM);

    const result = await store.createTeam(
      PLAYER,
      `VT ${RUN} Collision Team`,
    );

    expect(result).toEqual({
      ok: false,
      error: "Couldn't generate a unique join code. Try again",
    });

    const [after, team, members, user] = assertPipelineOk(
      await pipeline([
        ["GET", JOIN_CODE_KEY],
        ["EXISTS", TEAM_KEY],
        ["EXISTS", MEMBERS_KEY],
        ["EXISTS", USER_KEY],
      ]),
      "join-code test: verify collision result",
    );

    // The existing mapping must survive every failed reservation attempt.
    expect(after.result).toBe(EXISTING_TEAM);

    // A failed reservation must not leave partial team-creation writes.
    expect(team.result).toBe(0);
    expect(members.result).toBe(0);
    expect(user.result).toBe(0);

    assertPipelineOk(
      await pipeline([
        [
          "EVAL",
          "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end; return 0",
          "1",
          JOIN_CODE_KEY,
          EXISTING_TEAM,
        ],
      ]),
      "join-code test: release collision reservation",
    );
  });

  it("preserves the current join code when regeneration exhausts collision retries", async () => {
    const [reservation, team, oldReservation] = assertPipelineOk(
      await pipeline([
        ["SET", JOIN_CODE_KEY, EXISTING_TEAM, "NX"],
        ["HSET", REGEN_TEAM_KEY, "captain", REGEN_CAPTAIN, "joinCode", REGEN_OLD_CODE],
        ["SET", REGEN_OLD_CODE_KEY, REGEN_SLUG, "NX"],
      ]),
      "join-code regeneration test: seed fixtures",
    );

    expect(reservation.result).toBe("OK");
    expect(team.result).toBe(2);
    expect(oldReservation.result).toBe("OK");
    expect(REGEN_OLD_CODE).not.toBe(COLLISION_CODE);

    const result = await store.regenerateCode(REGEN_CAPTAIN, REGEN_SLUG);

    expect(result).toEqual({
      ok: false,
      error: "Couldn't generate a unique join code. Try again",
    });

    const [currentCode, oldMapping, collisionMapping] = assertPipelineOk(
      await pipeline([
        ["HGET", REGEN_TEAM_KEY, "joinCode"],
        ["GET", REGEN_OLD_CODE_KEY],
        ["GET", JOIN_CODE_KEY],
      ]),
      "join-code regeneration test: verify unchanged mappings",
    );

    expect(currentCode.result).toBe(REGEN_OLD_CODE);
    expect(oldMapping.result).toBe(REGEN_SLUG);
    expect(collisionMapping.result).toBe(EXISTING_TEAM);
  });
});
