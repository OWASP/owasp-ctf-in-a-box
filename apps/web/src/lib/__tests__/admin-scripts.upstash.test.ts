// The organizer override scripts (FORCE_REMOVE, FORCE_TRANSFER, FORCE_DISBAND in
// admin-ops-store.ts) EXECUTED against a live Redis on run-unique keys. The
// mocked suites pin what the stores hand each script; these pin what the
// scripts do with it: every refusal writes nothing, and each write touches
// exactly what it names. See live-redis.ts for the harness.

import { afterAll, describe, expect, it, vi } from "vitest";
import { RUN, liveConfigured, liveKey } from "./live-redis";

vi.mock("server-only", () => ({}));

describe.skipIf(!liveConfigured)("organizer override scripts against a live Redis", () => {
  const used: string[] = [];
  const key = (name: string) => {
    const k = liveKey("admin-scripts", name);
    used.push(k);
    return k;
  };

  async function load() {
    const ops = await import("@/lib/admin-ops-store");
    const { upstashEval, upstashPipeline } = await import("@/lib/upstash");
    return { ops, upstashEval, pipeline: upstashPipeline };
  }

  afterAll(async () => {
    const { pipeline } = await load();
    if (used.length) await pipeline([["DEL", ...used]]);
  });

  it("FORCE_REMOVE refuses a missing team, the captain and a non-member, writing nothing; then removes a member", async () => {
    const { ops, upstashEval, pipeline } = await load();
    const [team, members, alice, bob, carol] = ["fr-team", "fr-members", "fr-alice", "fr-bob", "fr-carol"].map(key);
    const run = (user: string, login: string, slug = "red") =>
      upstashEval(ops.FORCE_REMOVE_SCRIPT, [team, members, user], [login, slug]);

    expect(await run(bob, "bob")).toBe("no-team");
    await pipeline([
      ["HSET", team, "name", "Red", "captain", "alice"],
      ["SADD", members, "alice", "bob"],
      ["HSET", alice, "team", "red", "joinedAt", "2026-10-01T00:00:00Z"],
      ["HSET", bob, "team", "red", "joinedAt", "2026-10-01T00:00:00Z", "firstTeamAt", "2026-10-01T00:00:00Z"],
      ["HSET", carol, "team", "blue"],
    ]);
    expect(await run(alice, "alice")).toBe("is-captain");
    expect(await run(carol, "carol")).toBe("not-member");
    const [m1, a1, c1] = await pipeline([["SCARD", members], ["HGET", alice, "team"], ["HGET", carol, "team"]]);
    expect([m1.result, a1.result, c1.result]).toEqual([2, "red", "blue"]);

    expect(await run(bob, "bob")).toBe("ok");
    const [m2, team2, joined2, first2] = await pipeline([
      ["SMEMBERS", members],
      ["HGET", bob, "team"],
      ["HGET", bob, "joinedAt"],
      ["HGET", bob, "firstTeamAt"],
    ]);
    expect(m2.result).toEqual(["alice"]);
    expect(team2.result).toBeNull();
    expect(joined2.result).toBeNull();
    // `firstTeamAt` is a metric that outlives the membership.
    expect(first2.result).toBe("2026-10-01T00:00:00Z");
  });

  it("FORCE_REMOVE drops the member but leaves a user record that already names another team", async () => {
    const { ops, upstashEval, pipeline } = await load();
    const [team, members, dave] = ["fr2-team", "fr2-members", "fr2-dave"].map(key);
    await pipeline([
      ["HSET", team, "name", "Red", "captain", "alice"],
      ["SADD", members, "alice", "dave"],
      ["HSET", dave, "team", "blue", "joinedAt", "2026-10-02T00:00:00Z"],
    ]);
    expect(await upstashEval(ops.FORCE_REMOVE_SCRIPT, [team, members, dave], ["dave", "red"])).toBe("ok");
    const [m, t] = await pipeline([["SISMEMBER", members, "dave"], ["HGET", dave, "team"]]);
    expect(m.result).toBe(0);
    expect(t.result).toBe("blue");
  });

  it("FORCE_TRANSFER refuses a missing team and a non-member, writing nothing; then hands over", async () => {
    const { ops, upstashEval, pipeline } = await load();
    const [team, members] = ["ft-team", "ft-members"].map(key);
    const run = (login: string) => upstashEval(ops.FORCE_TRANSFER_SCRIPT, [team, members], [login]);

    expect(await run("bob")).toBe("no-team");
    const [exists] = await pipeline([["EXISTS", team]]);
    expect(exists.result).toBe(0);
    await pipeline([
      ["HSET", team, "name", "Red", "captain", "alice"],
      ["SADD", members, "alice", "bob"],
    ]);
    expect(await run("mallory")).toBe("not-member");
    const [c1] = await pipeline([["HGET", team, "captain"]]);
    expect(c1.result).toBe("alice");
    expect(await run("bob")).toBe("ok");
    const [c2] = await pipeline([["HGET", team, "captain"]]);
    expect(c2.result).toBe("bob");
  });

  // FORCE_DISBAND names each member's record and the join code from what it
  // reads, as DISBAND_SCRIPT does, so those keys are the real shapes on
  // run-unique ids.
  it("FORCE_DISBAND clears its members' pointers, drops the team and its join code, and keeps another team's member", async () => {
    const { ops, upstashEval, pipeline } = await load();
    const [team, members] = ["fd-team", "fd-members"].map(key);
    const id = (name: string) => `fd-${RUN}-${name}`;
    const user = (name: string) => {
      const k = `ctf:user:${id(name)}`;
      used.push(k);
      return k;
    };
    const code = `fd${RUN.replace(/[^a-z0-9]/g, "")}`;
    const codeKey = `ctf:joincode:${code}`;
    used.push(codeKey);
    const run = () => upstashEval(ops.FORCE_DISBAND_SCRIPT, [team, members], ["red"]);

    expect(await run()).toEqual(["no-team", 0]);
    const [noCode] = await pipeline([["EXISTS", codeKey]]);
    expect(noCode.result).toBe(0);

    await pipeline([
      // The code as a captain might have stored it before codes were lowercased.
      ["HSET", team, "name", "Red", "captain", id("alice"), "joinCode", code.toUpperCase()],
      ["SADD", members, id("alice"), id("bob"), id("carol")],
      ["HSET", user("alice"), "team", "red", "joinedAt", "2026-10-01T00:00:00Z", "firstTeamAt", "2026-09-01T00:00:00Z"],
      ["HSET", user("bob"), "team", "red", "joinedAt", "2026-10-01T00:00:00Z"],
      // Listed in red's set, but already moved on: its record is not red's to clear.
      ["HSET", user("carol"), "team", "blue", "joinedAt", "2026-10-02T00:00:00Z"],
      ["SET", codeKey, "red"],
    ]);
    // Carol is not released, so the count is the two pointers cleared.
    expect(await run()).toEqual(["ok", 2]);

    const replies = await pipeline([
      ["EXISTS", team],
      ["EXISTS", members],
      ["HGET", user("alice"), "team"],
      ["HGET", user("alice"), "joinedAt"],
      ["HGET", user("alice"), "firstTeamAt"],
      ["HGET", user("bob"), "team"],
      ["HGET", user("carol"), "team"],
      ["EXISTS", codeKey],
    ]);
    expect(replies.map((r) => r.result)).toEqual([0, 0, null, null, "2026-09-01T00:00:00Z", null, "blue", 0]);
  });

  // Redis keeps a script's earlier writes when a later command errors, so
  // every read that can fail has to come before the first write.
  it("FORCE_DISBAND refuses with nothing changed when the team key or a member's record is the wrong type", async () => {
    const { ops, upstashEval, pipeline } = await load();
    const id = (name: string) => `fdw-${RUN}-${name}`;
    const user = (name: string) => {
      const k = `ctf:user:${id(name)}`;
      used.push(k);
      return k;
    };
    const membership = (names: string[]) =>
      pipeline(names.flatMap((n) => [["TYPE", user(n)], ["HGET", user(n), "team"], ["HGET", user(n), "joinedAt"]]));

    // The team key holds a string: EXISTS passes, the join-code read fails.
    {
      const [team, members] = ["fdw-team-a", "fdw-members-a"].map(key);
      await pipeline([
        ["SET", team, "not a hash"],
        ["SADD", members, id("dave"), id("erin")],
        ["HSET", user("dave"), "team", "red", "joinedAt", "2026-10-01T00:00:00Z"],
        ["HSET", user("erin"), "team", "red", "joinedAt", "2026-10-01T00:00:00Z"],
      ]);
      await expect(upstashEval(ops.FORCE_DISBAND_SCRIPT, [team, members], ["red"])).rejects.toThrow(/WRONGTYPE/);
      const after = await membership(["dave", "erin"]);
      expect(after.map((r) => r.result)).toEqual(["hash", "red", "2026-10-01T00:00:00Z", "hash", "red", "2026-10-01T00:00:00Z"]);
      const [setLeft] = await pipeline([["SCARD", members]]);
      expect(setLeft.result).toBe(2);
    }

    // One member's record holds a string: whichever order SMEMBERS lists
    // them in, the healthy member's record must come through untouched.
    {
      const [team, members] = ["fdw-team-b", "fdw-members-b"].map(key);
      await pipeline([
        ["HSET", team, "name", "Red", "captain", id("frank")],
        ["SADD", members, id("frank"), id("grace")],
        ["HSET", user("frank"), "team", "red", "joinedAt", "2026-10-01T00:00:00Z"],
        ["SET", user("grace"), "not a hash"],
      ]);
      await expect(upstashEval(ops.FORCE_DISBAND_SCRIPT, [team, members], ["red"])).rejects.toThrow(/WRONGTYPE/);
      const [frankType, frankTeam, frankJoined] = await membership(["frank"]);
      expect([frankType.result, frankTeam.result, frankJoined.result]).toEqual(["hash", "red", "2026-10-01T00:00:00Z"]);
      const [teamLeft, setLeft] = await pipeline([["EXISTS", team], ["SCARD", members]]);
      expect([teamLeft.result, setLeft.result]).toEqual([1, 2]);
    }
  });
});

