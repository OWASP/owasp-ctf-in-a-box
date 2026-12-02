// Paging the admin Activity tab past unreadable log rows. listActivity skips a
// row it cannot parse, so a page can carry fewer entries than the rows it
// read. The real GET /api/admin/activity and listActivity run over an
// in-memory list standing in for Redis; the paging is the tab's own
// `rowsRead`, so every readable row must come back exactly once.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { rowsRead } from "@/app/(site)/admin/admin-activity-tab";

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
    expect(rowsRead(10, { entries: [1, 2], next: 13 })).toBe(3);
  });
});
