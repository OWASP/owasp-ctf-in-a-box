import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RUN, liveConfigured } from "./live-redis";

vi.mock("server-only", () => ({}));

const ADMIN_SETTINGS_KEY = "ctf:admin:settings";

describe.skipIf(!liveConfigured)("activity-log resetAt fence against live Redis", () => {
  let logActivity: (typeof import("@/lib/activity-log"))["logActivity"];
  let listActivity: (typeof import("@/lib/activity-log"))["listActivity"];
  let ACTIVITY_LOG_KEY: string;
  let pipeline: (typeof import("@/lib/upstash"))["upstashPipeline"];
  let assertPipelineOk: (typeof import("@/lib/upstash"))["assertPipelineOk"];

  let savedSettings: string[] = [];
  let savedLogEntries: string[] = [];

  beforeAll(async () => {
    vi.resetModules();
    ({ logActivity, listActivity } = await import("@/lib/activity-log"));
    ({ ACTIVITY_LOG_KEY } = await import("@/lib/activity-keys"));
    ({ upstashPipeline: pipeline, assertPipelineOk } = await import("@/lib/upstash"));

    const [settingsRes, logRes] = assertPipelineOk(
      await pipeline([
        ["HGETALL", ADMIN_SETTINGS_KEY],
        ["LRANGE", ACTIVITY_LOG_KEY, 0, -1],
      ]),
      "activity-log live test: save state",
    );
    savedSettings = Array.isArray(settingsRes.result) ? (settingsRes.result as string[]) : [];
    savedLogEntries = Array.isArray(logRes.result) ? (logRes.result as string[]) : [];

    assertPipelineOk(
      await pipeline([
        ["HDEL", ADMIN_SETTINGS_KEY, "resetAt"],
        ["DEL", ACTIVITY_LOG_KEY],
      ]),
      "activity-log live test: clear state",
    );
  });

  afterAll(async () => {
    if (!pipeline) return;
    try {
      const restoreCmds: (string | number)[][] = [
        ["DEL", ADMIN_SETTINGS_KEY],
        ["DEL", ACTIVITY_LOG_KEY],
      ];
      if (savedSettings.length > 0) {
        restoreCmds.push(["HSET", ADMIN_SETTINGS_KEY, ...savedSettings]);
      }
      if (savedLogEntries.length > 0) {
        restoreCmds.push(["RPUSH", ACTIVITY_LOG_KEY, ...savedLogEntries]);
      }
      assertPipelineOk(
        await pipeline(restoreCmds),
        "activity-log live test: restore state",
      );
    } catch {
      // Best-effort cleanup
    }
  });

  it("drops entries older than resetAt and keeps entries at or after resetAt", async () => {
    const resetAt = Date.now();
    assertPipelineOk(
      await pipeline([
        ["DEL", ACTIVITY_LOG_KEY],
        ["HSET", ADMIN_SETTINGS_KEY, "resetAt", String(resetAt)],
      ]),
      "activity-log live test: set resetAt",
    );

    const staleSummary = `vt-${RUN}-stale`;
    const freshSummary = `vt-${RUN}-fresh`;

    await logActivity({
      kind: "solve",
      actor: `vt-${RUN}-user`,
      summary: staleSummary,
      at: new Date(resetAt - 5000).toISOString(),
    });
    await logActivity({
      kind: "solve",
      actor: `vt-${RUN}-user`,
      summary: freshSummary,
      at: new Date(resetAt + 1000).toISOString(),
    });

    const entries = await listActivity(20);
    const summaries = entries.map((e) => e.summary);
    expect(summaries).toContain(freshSummary);
    expect(summaries).not.toContain(staleSummary);
  });

  it("writes normally when resetAt is missing (fail-open fallback)", async () => {
    assertPipelineOk(
      await pipeline([
        ["DEL", ACTIVITY_LOG_KEY],
        ["HDEL", ADMIN_SETTINGS_KEY, "resetAt"],
      ]),
      "activity-log live test: clear resetAt",
    );

    const summary = `vt-${RUN}-no-reset`;
    await logActivity({
      kind: "register",
      actor: `vt-${RUN}-user`,
      summary,
      at: new Date().toISOString(),
    });

    const entries = await listActivity(20);
    expect(entries.map((e) => e.summary)).toContain(summary);
  });

  it("fails open when ctf:admin:settings is a non-hash key (WRONGTYPE)", async () => {
    assertPipelineOk(
      await pipeline([
        ["DEL", ACTIVITY_LOG_KEY],
        ["SET", ADMIN_SETTINGS_KEY, "not-a-hash"],
      ]),
      "activity-log live test: set wrongtype",
    );

    const summary = `vt-${RUN}-wrongtype`;
    await logActivity({
      kind: "register",
      actor: `vt-${RUN}-user`,
      summary,
      at: new Date().toISOString(),
    });

    const entries = await listActivity(20);
    expect(entries.map((e) => e.summary)).toContain(summary);
  });
});
