// Team display names are unique, EXECUTED against a live Redis through the
// store's own API. A team keeps the slug it was created with, so a rename
// cannot be checked against slug keys: CREATE_SCRIPT and RENAME_SCRIPT claim
// and release names in TEAM_NAMES_KEY, and these pin what the scripts do with
// it — including two renames racing for one name, and teams created before
// the index existed (no `nameKey` field).
//
// Gating comes from live-redis.ts: skipped without the env, a FAILURE when
// CTF_LUA_SUITES_REQUIRED is set.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RUN, liveConfigured } from "./live-redis";

vi.mock("server-only", () => ({}));
vi.mock("next/headers", () => ({
  cookies: async () => {
    throw new Error("the cookie fallback must not be used when TEAM_WRITES_ENABLED=true");
  },
}));

const P = ["a", "b", "c", "d", "e", "f", "g", "h"].map((p) => `vn-${RUN}-${p}`);
const USER_KEYS = P.map((p) => `ctf:user:${p}`);
const TAG = RUN.replace(/[^a-z0-9]/g, "").slice(-6);
/** The app's slugify, for the TEAM_NAMES_KEY fields cleanup removes. */
const keyOf = (name: string) =>
  name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-+|-+$/g, "");
const NAMES_KEY = "ctf:team:_names";

describe.skipIf(!liveConfigured)("team names are unique, across renames (live Redis)", () => {
  let store: typeof import("@/lib/team-store");
  let pipeline: (typeof import("@/lib/upstash"))["upstashPipeline"];
  /** [captain, slug] of every team a test created, for cleanup. */
  const made: [string, string][] = [];
  const nameKeys = new Set<string>();

  async function nameOf(slug: string): Promise<unknown> {
    const [r] = await pipeline([["HGET", `ctf:team:${slug}`, "name"]]);
    return r.result;
  }

  async function create(player: string, name: string) {
    const res = await store.createTeam(player, name);
    if (res.ok && res.team) made.push([player, res.team]);
    nameKeys.add(keyOf(name));
    return res;
  }

  async function rename(player: string, slug: string, name: string) {
    nameKeys.add(keyOf(name));
    return store.renameTeam(player, slug, name);
  }

  beforeAll(async () => {
    vi.stubEnv("TEAM_WRITES_ENABLED", "true");
    store = await import("@/lib/team-store");
    ({ upstashPipeline: pipeline } = await import("@/lib/upstash"));
    await pipeline([["DEL", ...USER_KEYS]]);
  });

  afterAll(async () => {
    for (const [captain, slug] of made) await store.disbandTeam(captain, slug).catch(() => {});
    await pipeline([
      ["DEL", ...USER_KEYS, `ctf:team:legacy-${TAG}`, `ctf:team:legacy-${TAG}:members`],
      ["HDEL", NAMES_KEY, ...nameKeys],
    ]);
    vi.unstubAllEnvs();
  });

  it("a renamed team's new name is reserved: no rename or create can take it", async () => {
    const a = await create(P[0], `Alpha ${TAG}`);
    const b = await create(P[1], `Bravo ${TAG}`);
    if (!a.team || !b.team) throw new Error(`setup failed: ${JSON.stringify([a, b])}`);

    expect(await rename(P[0], a.team, `Champs ${TAG}`)).toEqual({ ok: true, team: a.team });
    expect(await rename(P[1], b.team, `champs  ${TAG}!`)).toMatchObject({ ok: false });
    expect(await create(P[2], `Champs ${TAG}`)).toMatchObject({ ok: false });
    expect(await nameOf(b.team)).toBe(`Bravo ${TAG}`);
  });

  it("a renamed team's old name is free again, under a new slug when its slug is still held", async () => {
    const d = await create(P[3], `Alpha ${TAG}`);
    expect(d).toMatchObject({ ok: true });
    expect(d.team).not.toBe(`alpha-${TAG}`);
    expect(await nameOf(d.team!)).toBe(`Alpha ${TAG}`);

    // The original holder cannot rename back onto it now.
    expect(await rename(P[0], `alpha-${TAG}`, `Alpha ${TAG}`)).toMatchObject({ ok: false });
    expect(await nameOf(`alpha-${TAG}`)).toBe(`Champs ${TAG}`);
  });

  it("two teams renaming to one name at once: exactly one lands", async () => {
    const e = await create(P[4], `Echo ${TAG}`);
    const f = await create(P[5], `Foxtrot ${TAG}`);
    if (!e.team || !f.team) throw new Error("setup failed");
    const results = await Promise.all([rename(P[4], e.team, `Race ${TAG}`), rename(P[5], f.team, `Race ${TAG}`)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const names = [await nameOf(e.team), await nameOf(f.team)];
    expect(names.filter((n) => n === `Race ${TAG}`)).toHaveLength(1);
  });

  it("a team created before the index still holds its name until it renames, then frees it", async () => {
    const legacy = `legacy-${TAG}`;
    await pipeline([
      ["HSET", `ctf:team:${legacy}`, "name", `Legacy ${TAG}`, "captain", P[6], "createdAt", new Date().toISOString()],
      ["SADD", `ctf:team:${legacy}:members`, P[6]],
      ["HSET", `ctf:user:${P[6]}`, "team", legacy],
    ]);
    const g = await create(P[7], `Golf ${TAG}`);
    if (!g.team) throw new Error("setup failed");

    expect(await rename(P[7], g.team, `Legacy ${TAG}`)).toMatchObject({ ok: false });
    expect(await rename(P[6], legacy, `Hotel ${TAG}`)).toMatchObject({ ok: true });
    expect(await rename(P[7], g.team, `Legacy ${TAG}`)).toMatchObject({ ok: true });
  });

  it("a disbanded team's name is free", async () => {
    const [captain, slug] = made.find(([, s]) => s === `echo-${TAG}` || s === `foxtrot-${TAG}`)!;
    const shown = String(await nameOf(slug));
    expect(await store.disbandTeam(captain, slug)).toMatchObject({ ok: true });
    expect(await create(captain, shown)).toMatchObject({ ok: true });
  });
});
