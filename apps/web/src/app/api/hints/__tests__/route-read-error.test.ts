// GET /api/hints over the REAL classic-store, with Redis answering a
// per-command error for the challenge list. The bought Jeopardy text is
// withheld because the read is known to have failed (and says so in the log),
// not because a failed read happened to look like an empty board.
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({ auth: { api: { getSession: async () => ({ user: { id: ALICE_ID, login: "alice" } }) } } }));
vi.mock("@/lib/launch", () => ({ requireLaunchedApi: async () => null }));
vi.mock("@/lib/hint-store", () => ({
  getViewerHints: async () => ({ purchased: {}, classic: { open: "open-hint-text" }, spent: 10, count: 1 }),
  resolveHintConfig: async () => ({ enabled: true, cost: 10 }),
}));
vi.mock("@/lib/upstash", () => ({
  upstashPipeline: vi.fn(async (commands: unknown[][]) => commands.map(() => ({ error: "NOAUTH Authentication required" }))),
  upstashEval: vi.fn(),
}));
vi.mock("@/lib/admin-store", () => ({ getAdminSettings: vi.fn() }));
vi.mock("@/lib/attachments-store", () => ({}));

import { GET } from "@/app/api/hints/route";

const ALICE_ID = "0b9e4f3c-1d2a-4c5b-8e6f-7a8b9c0d1e2f";

describe("GET /api/hints when the challenge list cannot be read", () => {
  it("withholds the Jeopardy text as a known failure, keeping the spend", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const body = await (await GET(new Request("http://box/api/hints"))).json();
    const logged = spy.mock.calls.map((args) => args.join(" "));
    spy.mockRestore();
    expect(body.classic).toEqual({});
    expect(body.spent).toBe(10);
    expect(logged.some((line) => line.includes("withholding Jeopardy hint text") && line.includes("NOAUTH"))).toBe(true);
  });
});
