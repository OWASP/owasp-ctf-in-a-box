// Paging the admin Activity tab past unreadable log rows. listActivity skips a
// row it cannot parse, so a page can carry fewer entries than the rows it
// read. The real GET /api/admin/activity and listActivity run over an
// in-memory list standing in for Redis; the paging is the tab's own
// `rowsRead`, so every readable row must come back exactly once.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyLoad, refreshLimit, rowsRead, type ActivityEntry, type LoadedLog } from "@/app/(site)/admin/admin-activity-tab";

const log: string[] = [];

vi.mock("server-only", () => ({}));
vi.mock("@/lib/admin-auth", () => ({ requireAdmin: async () => ({ ok: true }) }));
vi.mock("@/lib/upstash", () => ({
  upstashPipeline: async (cmds: (string | number)[][]) =>
    cmds.map(([cmd, , a, b]) => {
      if (cmd === "LRANGE") return { result: log.slice(Number(a), Number(b) + 1) };
      if (cmd === "LLEN") return { result: log.length };
      return { error: `unexpected ${cmd}` };
    }),
}));

const PAGE_SIZE = 200; // admin-activity-tab.tsx
const row = (i: number) =>
  JSON.stringify({ at: new Date(Date.UTC(2026, 11, 1) - i * 1000).toISOString(), type: "login", userId: `player-${i}`, name: `row ${i}` });

/** Fills the log with `total` rows, the ones in `bad` unreadable. */
function fill(total: number, bad: (i: number) => boolean) {
  log.length = 0;
  for (let i = 0; i < total; i++) log.push(bad(i) ? "{not json" : row(i));
}

type Page = { entries: { name: string }[]; total: number; next?: number };

/** Every page the tab would request, paging by `read(offset, page)`. */
async function pageThrough(read: (offset: number, page: Page) => number) {
  const { GET } = await import("@/app/api/admin/activity/route");
  const shown: string[] = [];
  let offset = 0;
  for (let guard = 0; guard < 50; guard++) {
    const res = await GET(new Request(`http://x/api/admin/activity?offset=${offset}&limit=${PAGE_SIZE}`));
    const page = (await res.json()) as Page;
    shown.push(...page.entries.map((e) => e.name));
    const n = read(offset, page);
    offset += n;
    if (n === 0 || offset >= page.total) break;
  }
  return shown;
}

const twice = (names: string[]) => names.filter((n, i) => names.indexOf(n) !== i);

describe("Activity tab paging past unreadable rows", () => {
  beforeEach(() => vi.resetModules());

  it("the route's `next` counts the rows read, skipped ones included", async () => {
    fill(250, (i) => i === 100);
    const { GET } = await import("@/app/api/admin/activity/route");
    const page = (await (await GET(new Request(`http://x/api/admin/activity?offset=0&limit=${PAGE_SIZE}`))).json()) as Page;
    expect(page.entries).toHaveLength(199);
    expect(page.next).toBe(200);
    expect(page.total).toBe(250);
  });

  it("shows every readable row exactly once across a page boundary", async () => {
    fill(250, (i) => i === 100);
    const shown = await pageThrough(rowsRead);
    expect(twice(shown), "a row the tab already showed came back on the next page").toEqual([]);
    expect(shown).toHaveLength(249);
  });

  it("anti-vacuous: paging by entries.length, the old rule, does repeat the boundary row", async () => {
    fill(250, (i) => i === 100);
    const shown = await pageThrough((_offset, page) => page.entries.length);
    expect(twice(shown)).toEqual(["row 199"]);
  });

  it("keeps going past a page with no readable row at all", async () => {
    fill(450, (i) => i >= 200 && i < 400);
    const shown = await pageThrough(rowsRead);
    expect(twice(shown)).toEqual([]);
    expect(shown).toHaveLength(250);
    expect(shown.at(-1)).toBe("row 449");
  });

  it("rowsRead falls back to entries.length for a route that sends no usable `next`", () => {
    expect(rowsRead(0, { entries: [1, 2, 3] })).toBe(3);
    expect(rowsRead(10, { entries: [1, 2, 3], next: 11 })).toBe(3);
  });

  it("rowsRead uses `next` when it counts more rows than the entries sent", () => {
    expect(rowsRead(10, { entries: [1, 2], next: 13 })).toBe(3);
  });

  // The tab's own step for one request: where it starts (shown + hidden, or
  // the top for a refresh), what the route answers, and applyLoad.
  async function tabLoad(state: LoadedLog | null, fresh: boolean, limit: number): Promise<LoadedLog> {
    const { GET } = await import("@/app/api/admin/activity/route");
    const offset = fresh ? 0 : (state?.entries.length ?? 0) + (state?.hidden ?? 0);
    const res = await GET(new Request(`http://x/api/admin/activity?offset=${offset}&limit=${limit}`));
    const page = (await res.json()) as { entries: ActivityEntry[]; total: number; next?: number };
    return applyLoad(state, fresh, page.entries, rowsRead(offset, page), page.total);
  }

  it("a refresh that re-reads fewer rows than are loaded never makes Load more show a row twice", async () => {
    fill(1000, (i) => i === 600);
    let state: LoadedLog | null = null;
    state = await tabLoad(state, true, PAGE_SIZE);
    for (let i = 0; i < 3; i++) state = await tabLoad(state, false, PAGE_SIZE);
    expect([state.entries.length, state.hidden]).toEqual([799, 1]);

    // The timed refresh re-reads at most the route's cap from the top, so the
    // skipped row 600 lies in the tail it keeps rather than in what it read.
    const limit = refreshLimit(state.entries.length + state.hidden);
    expect(limit).toBe(500);
    state = await tabLoad(state, true, limit);

    state = await tabLoad(state, false, PAGE_SIZE);
    state = await tabLoad(state, false, PAGE_SIZE);
    const names = state.entries.map((e) => e.name);
    expect(twice(names), "Load more after a refresh repeated a row").toEqual([]);
    expect(names).toHaveLength(999);
    expect(state.entries.length + state.hidden, "every log row covered, the unreadable one counted once").toBe(1000);
  });

  it("applyLoad: an append drops a row already on screen and counts it as read", () => {
    const e = (i: number): ActivityEntry => ({ at: `2026-12-01T10:00:0${i}Z`, type: "login", userId: `p${i}`, name: `row ${i}` });
    const after = applyLoad({ entries: [e(1), e(2)], hidden: 0 }, false, [e(2), e(3)], 2, 10);
    expect(after.entries.map((x) => x.name)).toEqual(["row 1", "row 2", "row 3"]);
    expect(after.hidden).toBe(1);
  });

  it("applyLoad keeps two players' rows that differ only by name, as legacy rows with no player id do", () => {
    const legacy = (name: string): ActivityEntry => ({ at: "2026-12-01T10:00:00Z", type: "login", userId: null, name });
    const after = applyLoad({ entries: [legacy("octocat")], hidden: 0 }, false, [legacy("mona")], 1, 2);
    expect(after.entries.map((x) => x.name)).toEqual(["octocat", "mona"]);
    expect(after.hidden).toBe(0);
  });
});
