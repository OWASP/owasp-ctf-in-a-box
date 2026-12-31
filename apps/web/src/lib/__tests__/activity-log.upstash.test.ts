import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { RUN, liveConfigured } from "./live-redis";
import { destructiveLiveRedisAllowed } from "./live-redis-guard";

vi.mock("server-only", () => ({}));

const ADMIN_SETTINGS_KEY = "ctf:admin:settings";

function loadSyncLogActivityScript(): string {
  const syncRedisPath = path.resolve(process.cwd(), "../../sync/src/redis.js");
  const src = readFileSync(syncRedisPath, "utf8");
  const match = src.match(/const LOG_ACTIVITY_SCRIPT = `([\s\S]*?)`;/);
  if (!match) {
    throw new Error(`Could not locate LOG_ACTIVITY_SCRIPT in ${syncRedisPath}`);
  }
  return match[1].trim();
}

describe.skipIf(!liveConfigured || !destructiveLiveRedisAllowed())("activity-log resetAt fence against live Redis", () => {
  let logActivity: (typeof import("@/lib/activity-log"))["logActivity"];
  let listActivity: (typeof import("@/lib/activity-log"))["listActivity"];
  let webScript: string;
  let syncScript: string;
  let ACTIVITY_LOG_KEY: string;
  let ACTIVITY_LOG_MAX: number;
  let pipeline: (typeof import("@/lib/upstash"))["upstashPipeline"];
  let assertPipelineOk: (typeof import("@/lib/upstash"))["assertPipelineOk"];

  let savedSettings: string[] = [];
  let savedLogEntries: string[] = [];
  let backedUp = false;

  beforeAll(async () => {
    vi.resetModules();
    ({ logActivity, listActivity, LOG_ACTIVITY_SCRIPT: webScript } = await import("@/lib/activity-log"));
    ({ ACTIVITY_LOG_KEY, ACTIVITY_LOG_MAX } = await import("@/lib/activity-keys"));
    ({ upstashPipeline: pipeline, assertPipelineOk } = await import("@/lib/upstash"));
    syncScript = loadSyncLogActivityScript();

    const [settingsRes, logRes] = assertPipelineOk(
      await pipeline([
        ["HGETALL", ADMIN_SETTINGS_KEY],
        ["LRANGE", ACTIVITY_LOG_KEY, 0, -1],
      ]),
      "activity-log live test: save state",
    );
    savedSettings = Array.isArray(settingsRes.result) ? (settingsRes.result as string[]) : [];
    savedLogEntries = Array.isArray(logRes.result) ? (logRes.result as string[]) : [];
    backedUp = true;

    assertPipelineOk(
      await pipeline([
        ["HDEL", ADMIN_SETTINGS_KEY, "resetAt"],
        ["DEL", ACTIVITY_LOG_KEY],
      ]),
      "activity-log live test: clear state",
    );
  });

  afterAll(async () => {
    if (!pipeline || !backedUp) return;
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
  });

  it("keeps web and sync LOG_ACTIVITY_SCRIPT identical", () => {
    expect(syncScript).toBe(webScript);
  });

  it("drops entries older than resetAt and keeps entries at or after resetAt (web + sync)", async () => {
    const futureResetAt = Date.now() + 60_000;
    assertPipelineOk(
      await pipeline([
        ["DEL", ACTIVITY_LOG_KEY],
        ["HSET", ADMIN_SETTINGS_KEY, "resetAt", String(futureResetAt)],
      ]),
      "activity-log live test: set future resetAt",
    );

    const actor = { id: `vt-${RUN}-user`, name: "Test User" };
    const staleDetail = `vt-${RUN}-stale`;
    const syncStaleDetail = `vt-${RUN}-sync-stale`;

    await logActivity("quiz-solve", actor, staleDetail);
    assertPipelineOk(
      await pipeline([
        [
          "EVAL",
          syncScript,
          2,
          ACTIVITY_LOG_KEY,
          ADMIN_SETTINGS_KEY,
          JSON.stringify({ at: new Date().toISOString(), type: "solve", userId: actor.id, name: actor.name, detail: syncStaleDetail }),
          String(Date.now()),
          ACTIVITY_LOG_MAX - 1,
        ],
      ]),
      "activity-log live test: sync stale eval",
    );

    const pastResetAt = Date.now() - 60_000;
    assertPipelineOk(
      await pipeline([["HSET", ADMIN_SETTINGS_KEY, "resetAt", String(pastResetAt)]]),
      "activity-log live test: set past resetAt",
    );

    const freshDetail = `vt-${RUN}-fresh`;
    const syncFreshDetail = `vt-${RUN}-sync-fresh`;

    await logActivity("quiz-solve", actor, freshDetail);
    assertPipelineOk(
      await pipeline([
        [
          "EVAL",
          syncScript,
          2,
          ACTIVITY_LOG_KEY,
          ADMIN_SETTINGS_KEY,
          JSON.stringify({ at: new Date().toISOString(), type: "solve", userId: actor.id, name: actor.name, detail: syncFreshDetail }),
          String(Date.now()),
          ACTIVITY_LOG_MAX - 1,
        ],
      ]),
      "activity-log live test: sync fresh eval",
    );

    const equalResetAt = Date.now();
    const equalDetail = `vt-${RUN}-equal`;
    assertPipelineOk(
      await pipeline([
        ["HSET", ADMIN_SETTINGS_KEY, "resetAt", String(equalResetAt)],
        [
          "EVAL",
          syncScript,
          2,
          ACTIVITY_LOG_KEY,
          ADMIN_SETTINGS_KEY,
          JSON.stringify({ at: new Date(equalResetAt).toISOString(), type: "quiz-solve", userId: actor.id, name: actor.name, detail: equalDetail }),
          String(equalResetAt),
          ACTIVITY_LOG_MAX - 1,
        ],
      ]),
      "activity-log live test: equal-timestamp eval",
    );

    const { entries } = await listActivity(0, 20);
    const details = entries.map((e) => e.detail);
    expect(details).toContain(freshDetail);
    expect(details).toContain(syncFreshDetail);
    expect(details).toContain(equalDetail);
    expect(details).not.toContain(staleDetail);
    expect(details).not.toContain(syncStaleDetail);
  });

  it("writes normally when resetAt is missing (fail-open fallback)", async () => {
    assertPipelineOk(
      await pipeline([
        ["DEL", ACTIVITY_LOG_KEY],
        ["HDEL", ADMIN_SETTINGS_KEY, "resetAt"],
      ]),
      "activity-log live test: clear resetAt",
    );

    const detail = `vt-${RUN}-no-reset`;
    await logActivity("login", { id: `vt-${RUN}-user`, name: "Test User" }, detail);

    const { entries } = await listActivity(0, 20);
    expect(entries.map((e) => e.detail)).toContain(detail);
  });

  it("fails open when ctf:admin:settings is a non-hash key (WRONGTYPE)", async () => {
    assertPipelineOk(
      await pipeline([
        ["DEL", ACTIVITY_LOG_KEY],
        ["SET", ADMIN_SETTINGS_KEY, "not-a-hash"],
      ]),
      "activity-log live test: set wrongtype",
    );

    const detail = `vt-${RUN}-wrongtype`;
    await logActivity("login", { id: `vt-${RUN}-user`, name: "Test User" }, detail);

    const { entries } = await listActivity(0, 20);
    expect(entries.map((e) => e.detail)).toContain(detail);
  });
});
