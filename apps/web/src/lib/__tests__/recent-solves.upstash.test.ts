// Executes BOTH the web app's RECORD_SCRIPT and the scorer's RECENT_SCRIPT
// against a real Redis via SRH. Running both scripts in this suite ensures CI's
// `CTF_LUA_SUITES_REQUIRED=1` gate covers the scorer's Lua script too, rather
// than letting it skip when `redis-server` is absent from the scorer job.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { liveConfigured, liveKey } from "./live-redis";

vi.mock("server-only", () => ({}));

describe.skipIf(!liveConfigured)("recent-solves Lua scripts against a live Redis", () => {
  const K = {
    zset: liveKey("recent-solves", "zset"),
    data: liveKey("recent-solves", "data"),
    generation: liveKey("recent-solves", "generation"),
    seen: liveKey("recent-solves", "seen"),
  };
  let appScript: string;
  let scorerScript: string;
  let evalRedis: (typeof import("@/lib/upstash"))["upstashEval"];
  let pipeline: (typeof import("@/lib/upstash"))["upstashPipeline"];

  async function load() {
    if (appScript) return;
    ({ RECORD_SCRIPT: appScript } = await import("@/lib/recent-solves"));
    const storeUrl = new URL("../../../../../scorer/src/store.js", import.meta.url).href;
    ({ RECENT_SCRIPT: scorerScript } = (await import(/* @vite-ignore */ storeUrl)) as { RECENT_SCRIPT: string });
    ({ upstashEval: evalRedis, upstashPipeline: pipeline } = await import("@/lib/upstash"));
  }

  beforeEach(async () => {
    await load();
    await pipeline([["DEL", ...Object.values(K)]]);
  });

  afterAll(async () => {
    if (pipeline) await pipeline([["DEL", ...Object.values(K)]]);
  });

  async function writeWith(
    script: string,
    id: string,
    score: number,
    event: unknown,
    max: number,
    generation = "0",
  ) {
    await load();
    return evalRedis(
      script,
      [K.zset, K.data, K.generation, K.seen],
      [id, String(score), JSON.stringify(event), String(max), generation],
    );
  }

  it("web RECORD_SCRIPT and scorer RECENT_SCRIPT are identical", async () => {
    await load();
    expect(scorerScript.trim()).toBe(appScript.trim());
  });

  for (const label of ["web RECORD_SCRIPT", "scorer RECENT_SCRIPT"] as const) {
    const getScript = () => (label === "web RECORD_SCRIPT" ? appScript : scorerScript);

    describe(label, () => {
      it("adds without trimming while the feed is under the cap", async () => {
        const prefix = liveKey("recent-solves", "under");
        for (let i = 0; i < 10; i++) {
          expect(await writeWith(getScript(), `${prefix}:${i}`, 1000 + i, { n: i }, 50)).toBe(1);
        }

        const [zcard, hlen, scard] = await pipeline([
          ["ZCARD", K.zset],
          ["HLEN", K.data],
          ["SCARD", K.seen],
        ]);
        expect(zcard.result).toBe(10);
        expect(hlen.result).toBe(10);
        expect(scard.result).toBe(10);
      });

      it("adds a fresh id once and reports a replay as a no-op", async () => {
        const id = liveKey("recent-solves", "dedupe");
        const event = {
          module: "classic",
          challengeId: "c1",
          points: 10,
          teamId: "red",
          teamCreatedAt: "2026-08-24T09:00:00.000Z",
          at: "2026-08-24T10:00:00.000Z",
        };
        expect(await writeWith(getScript(), id, 1000, event, 50)).toBe(1);
        for (let i = 0; i < 5; i++) {
          expect(await writeWith(getScript(), id, 2000 + i, { ...event, points: 999 }, 50)).toBe(0);
        }

        const [score, data, zcard, hlen] = await pipeline([
          ["ZSCORE", K.zset, id],
          ["HGET", K.data, id],
          ["ZCARD", K.zset],
          ["HLEN", K.data],
        ]);
        expect(score.result).toBe("1000");
        expect(JSON.parse(String(data.result)).points).toBe(10);
        expect(zcard.result).toBe(1);
        expect(hlen.result).toBe(1);
      });

      it("trims the sorted set and data hash together while keeping evicted ids deduplicated in the seen set", async () => {
        const prefix = liveKey("recent-solves", "trim");
        for (let i = 0; i < 5; i++) {
          expect(await writeWith(getScript(), `${prefix}:${i}`, 1000 + i, { n: i }, 3)).toBe(1);
        }

        const [zcard, members, hlen, keys] = await pipeline([
          ["ZCARD", K.zset],
          ["ZRANGE", K.zset, 0, -1],
          ["HLEN", K.data],
          ["HKEYS", K.data],
        ]);
        expect(zcard.result).toBe(3);
        expect(members.result).toEqual([`${prefix}:2`, `${prefix}:3`, `${prefix}:4`]);
        expect(hlen.result).toBe(3);
        expect((keys.result as string[]).sort()).toEqual([`${prefix}:2`, `${prefix}:3`, `${prefix}:4`]);

        // An evicted id (prefix:0) must STILL be deduplicated even though it is no longer in the display window.
        expect(await writeWith(getScript(), `${prefix}:0`, 9999, { n: "replay" }, 3)).toBe(0);
        const [membersAfter] = await pipeline([["ZRANGE", K.zset, 0, -1]]);
        expect(membersAfter.result).toEqual([`${prefix}:2`, `${prefix}:3`, `${prefix}:4`]);
      });

      it("keeps the newest 50 and drops their data rows at the production cap", async () => {
        const prefix = liveKey("recent-solves", "max");
        for (let i = 0; i < 55; i++) {
          expect(await writeWith(getScript(), `${prefix}:${i}`, 1000 + i, { n: i }, 50)).toBe(1);
        }

        const kept = Array.from({ length: 50 }, (_, i) => `${prefix}:${i + 5}`);
        const [zcard, members, hlen, keys, newest] = await pipeline([
          ["ZCARD", K.zset],
          ["ZRANGE", K.zset, 0, -1],
          ["HLEN", K.data],
          ["HKEYS", K.data],
          ["HGET", K.data, `${prefix}:54`],
        ]);
        expect(zcard.result).toBe(50);
        expect(members.result).toEqual(kept);
        expect(hlen.result).toBe(50);
        expect((keys.result as string[]).sort()).toEqual([...kept].sort());
        expect(JSON.parse(String(newest.result))).toEqual({ n: 54 });
      });

      it("rejects a pre-reset write after the generation advances, then records a post-reset solve", async () => {
        const pre = liveKey("recent-solves", "pre-reset");
        expect(await writeWith(getScript(), pre, 1000, { n: "pre" }, 50, "0")).toBe(1);

        // The reset's atomic step: clear feed keys + seen set and advance the fence.
        await pipeline([
          ["DEL", K.zset, K.data, K.seen],
          ["INCR", K.generation],
        ]);

        expect(await writeWith(getScript(), pre, 1000, { n: "pre" }, 50, "0")).toBe(-1);
        const [zcard, hlen, scard] = await pipeline([
          ["ZCARD", K.zset],
          ["HLEN", K.data],
          ["SCARD", K.seen],
        ]);
        expect(zcard.result).toBe(0);
        expect(hlen.result).toBe(0);
        expect(scard.result).toBe(0);

        // Same id is recordable again in the new event after seen was cleared.
        expect(await writeWith(getScript(), pre, 2000, { n: "post" }, 50, "1")).toBe(1);
        const [members] = await pipeline([["ZRANGE", K.zset, 0, -1]]);
        expect(members.result).toEqual([pre]);
      });
    });
  }
});
