// Team display names are unique, EXECUTED against a live Redis through the
// store's own API. A team keeps the slug it was created with, so a rename
// cannot be checked against slug keys: CREATE_SCRIPT and RENAME_SCRIPT claim
// and release names in TEAM_NAMES_KEY, and these pin what the scripts do with
// it — including two renames racing for one name, and teams created before
// the index existed (no `nameKey` field).
//
// Every test creates its own players and teams under its own names, so each
// one runs alone as well as in the suite.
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

const TAG = RUN.replace(/[^a-z0-9]/g, "").slice(-6);
/** The app's slugify, for the TEAM_NAMES_KEY fields cleanup removes. */
const keyOf = (name: string) =>
  name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-+|-+$/g, "");
const NAMES_KEY = "ctf:team:_names";

type TeamResult = Awaited<ReturnType<(typeof import("@/lib/team-store"))["createTeam"]>>;

/** The slug a successful action returned, or a throw naming the result. */
function slugOf(res: TeamResult): string {
  if (!res.ok || !res.team) throw new Error(`expected a team: ${JSON.stringify(res)}`);
  return res.team;
}

describe.skipIf(!liveConfigured)("team names are unique, across renames (live Redis)", () => {
  let store: typeof import("@/lib/team-store");
  let pipeline: (typeof import("@/lib/upstash"))["upstashPipeline"];
  /** [captain, slug] of every team a test created, for cleanup. */
  const made: [string, string][] = [];
  const players = new Set<string>();
  const extraKeys: string[] = [];
  const nameKeys = new Set<string>();

  /** A run-unique player id for this suite; cleanup removes its record. */
  function player(label: string): string {
    const id = `vn-${RUN}-${label}`;
    players.add(id);
    return id;
  }

  /** One pipeline whose every reply must be a result: a per-command error
   *  throws, so it can never read as an absent value. */
  async function run(commands: (string | number)[][]) {
    const replies = await pipeline(commands);
    const bad = replies.find((r) => r.error);
    if (bad) throw new Error(`redis: ${bad.error}`);
    return replies.map((r) => r.result);
  }

  async function nameOf(slug: string): Promise<string | null> {
    const [name] = await run([["HGET", `ctf:team:${slug}`, "name"]]);
    if (name !== null && typeof name !== "string") throw new Error(`HGET name answered ${JSON.stringify(name)}`);
    return name;
  }

  async function create(captain: string, name: string) {
    nameKeys.add(keyOf(name));
    const res = await store.createTeam(captain, name);
    if (res.ok && res.team) made.push([captain, res.team]);
    return res;
  }

  async function rename(captain: string, slug: string, name: string) {
    nameKeys.add(keyOf(name));
    return store.renameTeam(captain, slug, name);
  }

  beforeAll(async () => {
    vi.stubEnv("TEAM_WRITES_ENABLED", "true");
    store = await import("@/lib/team-store");
    ({ upstashPipeline: pipeline } = await import("@/lib/upstash"));
  });

  afterAll(async () => {
    for (const [captain, slug] of made) await store.disbandTeam(captain, slug).catch(() => {});
    const commands: (string | number)[][] = [["DEL", ...[...players].map((p) => `ctf:user:${p}`), ...extraKeys]];
    if (nameKeys.size > 0) commands.push(["HDEL", NAMES_KEY, ...nameKeys]);
    await run(commands);
    vi.unstubAllEnvs();
  });

  it("a renamed team's new name is reserved: no rename or create can take it", async () => {
    const [ca, cb, cc] = [player("1a"), player("1b"), player("1c")];
    const a = slugOf(await create(ca, `One A ${TAG}`));
    const b = slugOf(await create(cb, `One B ${TAG}`));

    expect(await rename(ca, a, `One Champs ${TAG}`)).toEqual({ ok: true, team: a });
    expect(await rename(cb, b, `one  champs ${TAG}!`)).toMatchObject({ ok: false });
    expect(await create(cc, `One Champs ${TAG}`)).toMatchObject({ ok: false });
    expect(await nameOf(b)).toBe(`One B ${TAG}`);
  });

  it("a renamed team's old name is free again, under a new slug when its slug is still held", async () => {
    const [holderCaptain, newCaptain] = [player("2a"), player("2b")];
    const holder = slugOf(await create(holderCaptain, `Two Old ${TAG}`));
    expect(holder).toBe(keyOf(`Two Old ${TAG}`));
    expect(await rename(holderCaptain, holder, `Two New ${TAG}`)).toMatchObject({ ok: true });

    const reused = slugOf(await create(newCaptain, `Two Old ${TAG}`));
    expect(reused).not.toBe(holder);
    expect(await nameOf(reused)).toBe(`Two Old ${TAG}`);

    // The original holder cannot rename back onto it now.
    expect(await rename(holderCaptain, holder, `Two Old ${TAG}`)).toMatchObject({ ok: false });
    expect(await nameOf(holder)).toBe(`Two New ${TAG}`);
  });

  it("two teams renaming to one name at once: exactly one lands", async () => {
    const [ce, cf] = [player("3a"), player("3b")];
    const e = slugOf(await create(ce, `Three E ${TAG}`));
    const f = slugOf(await create(cf, `Three F ${TAG}`));
    const results = await Promise.all([rename(ce, e, `Three Race ${TAG}`), rename(cf, f, `Three Race ${TAG}`)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const names = [await nameOf(e), await nameOf(f)];
    expect(names.filter((n) => n === `Three Race ${TAG}`)).toHaveLength(1);
  });

  it("a team created before the index still holds its name until it renames, then frees it", async () => {
    const [legacyCaptain, cg] = [player("4a"), player("4b")];
    const legacyName = `Four Legacy ${TAG}`;
    const legacy = keyOf(legacyName);
    extraKeys.push(`ctf:team:${legacy}`, `ctf:team:${legacy}:members`);
    await run([
      ["HSET", `ctf:team:${legacy}`, "name", legacyName, "captain", legacyCaptain, "createdAt", new Date().toISOString()],
      ["SADD", `ctf:team:${legacy}:members`, legacyCaptain],
      ["HSET", `ctf:user:${legacyCaptain}`, "team", legacy],
    ]);
    const g = slugOf(await create(cg, `Four Golf ${TAG}`));

    expect(await rename(cg, g, legacyName)).toMatchObject({ ok: false });
    expect(await rename(legacyCaptain, legacy, `Four Hotel ${TAG}`)).toMatchObject({ ok: true });
    expect(await rename(cg, g, legacyName)).toMatchObject({ ok: true });
  });

  it("a disbanded team's name is free", async () => {
    const captain = player("5a");
    const slug = slugOf(await create(captain, `Five ${TAG}`));
    const shown = await nameOf(slug);
    if (!shown) throw new Error(`team ${slug} has no name to reuse`);
    expect(await store.disbandTeam(captain, slug)).toMatchObject({ ok: true });
    // Its slug key is gone too, so the name's plain slug is free.
    expect(slugOf(await create(captain, shown))).toBe(keyOf(shown));
  });
});
