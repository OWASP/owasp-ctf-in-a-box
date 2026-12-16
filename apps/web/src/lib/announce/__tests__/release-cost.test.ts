// The cost contract for scheduled-release announcements (#906, ADR 73): a box
// with the release switch off pays nothing for the feature. Real ticker, real
// store, real sender and settings reader; only the Redis transport is mocked,
// so every pipeline and script the tick sends is counted here.

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  upstashEval: vi.fn<(s: string, k: string[], a: (string | number)[]) => Promise<unknown>>(),
  upstashPipeline: vi.fn<(c: (string | number)[][]) => Promise<{ result?: unknown; error?: string }[]>>(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/upstash", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/upstash")>();
  return { ...actual, upstashEval: mocks.upstashEval, upstashPipeline: mocks.upstashPipeline };
});

import { runAnnounceTick } from "@/lib/announce/ticker";
import { DISCORD_CONFIG_KEY, DISCORD_WEBHOOK_KEY } from "@/lib/announce/keys";

const T0 = Date.parse("2026-12-20T12:00:00Z");
const URL = "https://discord.com/api/webhooks/1/aaaaaaaaaaaaaaaaaaaaaa";

/** The stored switches the config read returns. */
let switches: string[] = [];

beforeEach(() => {
  mocks.upstashPipeline.mockReset();
  mocks.upstashEval.mockReset();
  mocks.upstashPipeline.mockImplementation(async (commands) =>
    commands.map((cmd) => {
      const [verb, key] = [String(cmd[0]), String(cmd[1])];
      if (verb === "HGETALL" && key === DISCORD_CONFIG_KEY) return { result: switches };
      if (verb === "GET" && key === DISCORD_WEBHOOK_KEY) return { result: URL };
      if (verb.startsWith("H") && (verb === "HGETALL" || verb === "HMGET")) return { result: [] };
      if (verb === "SCAN") return { result: ["0", []] };
      return { result: null };
    }),
  );
  // First observation: the lifecycle CAS seeds silently.
  mocks.upstashEval.mockResolvedValue([2, 1, ""]);
});

/** Every command one tick sent, as [verb, key]. */
async function tickCommands(stored: string[]): Promise<{ calls: number; commands: string[][] }> {
  switches = stored;
  mocks.upstashPipeline.mockClear();
  mocks.upstashEval.mockClear();
  await runAnnounceTick(T0);
  const pipelined = mocks.upstashPipeline.mock.calls.flatMap(([cmds]) => cmds.map((c) => [String(c[0]), String(c[1])]));
  const scripted = mocks.upstashEval.mock.calls.flatMap(([, keys]) => keys.map((k) => ["EVAL", k]));
  return {
    calls: mocks.upstashPipeline.mock.calls.length + mocks.upstashEval.mock.calls.length,
    commands: [...pipelined, ...scripted],
  };
}

const touchesRelease = (commands: string[][]) =>
  commands.filter(([, key]) => key.startsWith("ctf:announce:release") || key.startsWith("ctf:classic:"));

describe("release switch cost", () => {
  it("with the release switch off, a tick sends exactly the Redis calls it sent before the feature", async () => {
    // Launch on, release off: the config read, the lifecycle pack, the
    // settings read, the lifecycle CAS, the prune and the retry sweep.
    const off = await tickCommands(["launch", "1", "release", "0"]);
    expect(touchesRelease(off.commands)).toEqual([]);
    const absent = await tickCommands(["launch", "1"]);
    expect(off.calls).toBe(absent.calls);
    expect(off.calls).toBe(8);
  });

  it("an armed box whose only switch is close reads no release key or challenge either", async () => {
    const closeOnly = await tickCommands(["close", "1"]);
    expect(touchesRelease(closeOnly.commands)).toEqual([]);
  });

  it("the counter sees the release work when the switch is on (the contrast case)", async () => {
    const off = await tickCommands(["launch", "1"]);
    const on = await tickCommands(["launch", "1", "release", "1"]);
    expect(touchesRelease(on.commands).length).toBeGreaterThan(0);
    expect(on.calls).toBeGreaterThan(off.calls);
  });
});
