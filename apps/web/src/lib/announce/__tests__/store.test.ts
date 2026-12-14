// Announce store (#590): config validation + writes, ledger claims, the CAS
// result mapping, the outbox and the status counters. The Lua script itself
// is pinned against a real Redis in announce.upstash.test.ts; here the pipeline
// is mocked and the POINT is what the store does with each reply — including
// the two failure directions that matter: a claim failure must not post, and
// a config read failure must THROW (never read as "all off").

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  upstashEval: vi.fn<(script: string, keys: string[], args: (string | number)[]) => Promise<unknown>>(),
  upstashPipeline: vi.fn<(commands: (string | number)[][]) => Promise<{ result?: unknown; error?: string }[]>>(),
  writeAdminAudit: vi.fn<(actor: string, action: string, detail: Record<string, unknown>) => Promise<void>>(),
  getAdminSettings: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/upstash", () => ({ upstashPipeline: mocks.upstashPipeline, upstashEval: mocks.upstashEval }));
vi.mock("@/lib/admin-store", () => ({
  writeAdminAudit: mocks.writeAdminAudit,
  getAdminSettings: mocks.getAdminSettings,
  adminErrorLabel: (err: unknown) => (err instanceof Error ? err.message : "unknown"),
}));

import {
  AnnounceValidationError,
  announceCooldownMs,
  bumpStatus,
  CLAIM_LEDGER_AND_ENQUEUE_SCRIPT,
  claimLedgerFieldsAndEnqueue,
  getAnnounceConfig,
  getWebhookDeliveryTarget,
  getWebhookUrl,
  OUTBOX_CLAIM_SCRIPT,
  OUTBOX_COMPLETE_SCRIPT,
  OUTBOX_RELEASE_SCRIPT,
  OUTBOX_SKIP_SCRIPT,
  outboxClaim,
  outboxComplete,
  outboxPending,
  outboxPrune,
  outboxRelease,
  outboxRetryable,
  outboxSkip,
  publicConfig,
  readLedgerField,
  readReleaseClaims,
  readReleaseGate,
  readStatus,
  RELEASE_NEXT_SCRIPT,
  RELEASE_SEED_SCRIPT,
  seedReleaseClaims,
  retryDue,
  SET_ANNOUNCE_COOLDOWN_SCRIPT,
  setAnnounceCooldown,
  setAnnounceWebhook,
  STATE_CAS_ENQUEUE_SCRIPT,
  STATE_CAS_RECONCILE_SCRIPT,
  STATE_CAS_SCRIPT,
  stateCompareSet,
  CONFIG_PATCH_SCRIPT,
  updateAnnounceConfig,
  writeReleaseNext,
  WEBHOOK_CLEAR_SCRIPT,
  WEBHOOK_TARGET_SCRIPT,
  type OutboxEntry,
} from "@/lib/announce/store";
import {
  ANNOUNCE_COOLDOWN_KEY,
  ANNOUNCE_MAX_ATTEMPTS,
  ANNOUNCE_RETRY_DELAYS_MS,
  ANNOUNCE_LIFECYCLE_KEY,
  ANNOUNCE_RELEASE_SEEDED_KEY,
  ANNOUNCE_RELEASE_KEY,
  ANNOUNCE_RELEASE_NEXT_KEY,
  ANNOUNCE_RELEASE_REV_KEY,
  ANNOUNCE_LIFECYCLE_REV_KEY,
  ANNOUNCE_OUTBOX_KEY,
  ANNOUNCE_WEBHOOK_GENERATION_KEY,
  DISCORD_CONFIG_KEY,
  DISCORD_WEBHOOK_KEY,
} from "@/lib/announce/keys";

const ADMIN = { id: "admin-id", name: "admin" };
const VALID_URL = "https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz012345";

beforeEach(() => {
  mocks.upstashPipeline.mockReset();
  mocks.upstashEval.mockReset();
  mocks.writeAdminAudit.mockReset();
  mocks.getAdminSettings.mockReset();
  // Default: every command succeeds with an empty result.
  mocks.upstashPipeline.mockImplementation(async (commands) =>
    commands.map((cmd) => ({ result: cmd[0] === "GET" ? null : ([] as unknown[]) })),
  );
  // The pre-launch baseline used by the webhook-set reconciliation.
  mocks.getAdminSettings.mockResolvedValue({ scoringStartsAt: null, scoringEndsAt: null, paused: false });
  mocks.upstashEval.mockResolvedValue([2, 1, ""]);
});

describe("getAnnounceConfig", () => {
  it("an absent hash reads as all-off and unconfigured", async () => {
    mocks.upstashPipeline.mockImplementation(async (commands) =>
      commands.map((cmd) => ({ result: cmd[0] === "GET" ? null : ([] as unknown[]) })),
    );
    const config = await getAnnounceConfig();
    expect(config.webhookConfigured).toBe(false);
    expect(config.firstBlood).toBe(false);
    expect(config.launch).toBe(false);
    expect(config.marks).toBe("1h, 15m");
  });

  it("decodes stored fields over the defaults, without the URL in the public shape", async () => {
    mocks.upstashPipeline.mockImplementation(async (commands) =>
      commands.map((cmd) => {
        // A stored hash carrying fields outside the current set must be
        // ignored, not surfaced — an old write has no live meaning.
        if (cmd[1] === DISCORD_CONFIG_KEY) return { result: ["firstBlood", "1", "pause", "1", "marks", "5m", "releases", "1", "dailyAt", "09:00"] };
        if (cmd[1] === DISCORD_WEBHOOK_KEY) return { result: VALID_URL };
        return { result: null };
      }),
    );
    const config = await getAnnounceConfig();
    expect(config).toMatchObject({ webhookConfigured: true, firstBlood: true, pause: true, marks: "5m" });
    expect(config).not.toHaveProperty("releases");
    expect(config).not.toHaveProperty("dailyAt");
    const pub = publicConfig(config);
    expect(pub).not.toHaveProperty("webhookUrl");
    expect(JSON.stringify(pub)).not.toContain(VALID_URL);
  });

  it("carries the webhook generation captured with the same config read", async () => {
    mocks.upstashPipeline.mockImplementation(async (commands) =>
      commands.map((cmd) =>
        cmd[1] === ANNOUNCE_WEBHOOK_GENERATION_KEY
          ? { result: "4" }
          : cmd[1] === DISCORD_WEBHOOK_KEY
            ? { result: VALID_URL }
            : cmd[1] === DISCORD_CONFIG_KEY
              ? { result: ["epoch:first-blood", "2"] }
              : { result: [] },
      ),
    );
    const config = await getAnnounceConfig();
    expect(config.webhookGeneration).toBe(4);
    expect(config.webhookConfigured).toBe(true);
    expect(config.kindEpochs["first-blood"]).toBe(2);
    expect(config.kindEpochs.launch).toBe(0);
  });

  it("THROWS on a malformed switch epoch instead of reading it as 0", async () => {
    mocks.upstashPipeline.mockImplementation(async (commands) =>
      commands.map((cmd) =>
        cmd[1] === DISCORD_CONFIG_KEY ? { result: ["epoch:first-blood", "not-a-counter"] } : { result: null },
      ),
    );
    await expect(getAnnounceConfig()).rejects.toThrow(/invalid switch epoch/);
  });

  it("THROWS when the transport fails — a failed read is not an all-off box", async () => {
    mocks.upstashPipeline.mockRejectedValue(new Error("boom"));
    await expect(getAnnounceConfig()).rejects.toThrow("boom");
  });

  it("THROWS on a per-command read error, never reading it as all-off", async () => {
    // upstashPipeline reports per-command failures positionally as
    // `{ error }` without throwing (AGENTS.md); a NOAUTH or WRONGTYPE here
    // must surface as a failure, not silently disable a configured
    // announcer.
    mocks.upstashPipeline.mockImplementation(async (commands) =>
      commands.map((cmd) => (cmd[0] === "HGETALL" ? { error: "NOAUTH Client sent AUTH, but no password is set" } : { result: null })),
    );
    await expect(getAnnounceConfig()).rejects.toThrow(/config read failed/);
    mocks.upstashPipeline.mockImplementation(async (commands) =>
      commands.map((cmd) => (cmd[0] === "GET" ? { error: "WRONGTYPE Operation against a key holding the wrong kind of value" } : { result: [] })),
    );
    await expect(getAnnounceConfig()).rejects.toThrow(/config read failed/);
  });
});

describe("updateAnnounceConfig", () => {
  it("refuses unknown keys and writes nothing", async () => {
    await expect(updateAnnounceConfig(ADMIN, { bogus: true } as never)).rejects.toBeInstanceOf(AnnounceValidationError);
    expect(mocks.upstashPipeline).not.toHaveBeenCalled();
  });

  // The key is request-controlled text — the refusal message must carry the
  // rule, never the submitted key, or a marker smuggled in one echoes back.
  it("the unknown-key refusal is a FIXED message that never echoes the key", async () => {
    await expect(updateAnnounceConfig(ADMIN, { "FLAG{canary-in-a-key}": true } as never)).rejects.toThrow("unknown announcement setting");
    await expect(updateAnnounceConfig(ADMIN, { "FLAG{canary-in-a-key}": true } as never)).rejects.not.toThrow(/canary/);
    expect(mocks.upstashPipeline).not.toHaveBeenCalled();
  });

  it("refuses a bad marks value, and any field outside the patch set, writing nothing", async () => {
    await expect(updateAnnounceConfig(ADMIN, { marks: "soon" })).rejects.toBeInstanceOf(AnnounceValidationError);
    for (const patch of [{ releases: true }, { leaderScope: "top3" }, { dailyAt: "09:00" }, { dailyTopN: 10 }] as never[]) {
      await expect(updateAnnounceConfig(ADMIN, patch)).rejects.toBeInstanceOf(AnnounceValidationError);
    }
    expect(mocks.upstashPipeline).not.toHaveBeenCalled();
  });

  it("writes validated fields, audits only public values, and returns the public config", async () => {
    mocks.upstashPipeline.mockImplementation(async (commands) =>
      commands.map((cmd) => ({ result: cmd[0] === "GET" ? null : ([] as unknown[]) })),
    );
    const config = await updateAnnounceConfig(ADMIN, { firstBlood: true, marks: "15m, 5m" });
    expect(config.firstBlood).toBe(true);
    expect(config.marks).toBe("15m, 5m");
    const write = mocks.upstashEval.mock.calls.find((call) => call[0] === CONFIG_PATCH_SCRIPT);
    expect(write).toBeDefined();
    expect(write![1]).toEqual([DISCORD_CONFIG_KEY, ANNOUNCE_LIFECYCLE_KEY, ANNOUNCE_RELEASE_SEEDED_KEY]);
    expect(write![2]).toEqual(["2", "firstBlood", "1", "marks", "15m, 5m"]);
    expect(mocks.writeAdminAudit).toHaveBeenCalledWith(ADMIN, "announce-config", { firstBlood: true, marks: "15m, 5m" });
  });

  it("cancels retained entries for every stream a patch turns off, before the config write", async () => {
    const at = new Date().toISOString();
    const entry = (kind: string, status: string, n = 0) => JSON.stringify({ kind, payload: {}, at, n, status });
    mocks.upstashPipeline.mockImplementation(async (commands) =>
      commands.map((cmd) => {
        if (cmd[0] === "HGETALL" && cmd[1] === ANNOUNCE_OUTBOX_KEY) {
          return {
            result: [
              "p1", entry("pause", "pending"),
              "r1", entry("milestone", "failed", 1),
              "old", entry("milestone", "failed", 5),
              "done", entry("pause", "sent"),
              "keep", entry("first-blood", "pending"),
            ],
          };
        }
        return { result: cmd[0] === "GET" ? null : [] };
      }),
    );
    await updateAnnounceConfig(ADMIN, { pause: false, milestones: false });
    const commands = mocks.upstashPipeline.mock.calls.flatMap((call) => call[0]);
    const skipped = commands
      .filter((cmd) => cmd[0] === "EVAL" && cmd[1] === OUTBOX_SKIP_SCRIPT)
      .map((cmd) => cmd[5]);
    expect(skipped.sort()).toEqual(["p1", "r1"]);
    const firstSkipCall = mocks.upstashPipeline.mock.calls.findIndex((call) =>
      call[0].some((cmd) => cmd[0] === "EVAL" && cmd[1] === OUTBOX_SKIP_SCRIPT),
    );
    expect(firstSkipCall).toBeGreaterThan(-1);
    const write = mocks.upstashEval.mock.calls.find((call) => call[0] === CONFIG_PATCH_SCRIPT);
    expect(write).toBeDefined();
    expect(mocks.upstashPipeline.mock.invocationCallOrder[firstSkipCall]).toBeLessThan(
      mocks.upstashEval.mock.invocationCallOrder[0],
    );
    const [, keys, args] = write!;
    expect(keys).toEqual([DISCORD_CONFIG_KEY, ANNOUNCE_LIFECYCLE_KEY, ANNOUNCE_RELEASE_SEEDED_KEY]);
    expect(args).toEqual([
      "2",
      "pause",
      "0",
      "milestones",
      "0",
      "epoch:pause",
      "epoch:resume",
      "epoch:milestone",
    ]);
  });

  it("a failed cancellation leaves the switch ON rather than stranding entries", async () => {
    mocks.upstashPipeline.mockImplementation(async (commands) =>
      commands.map((cmd) => (cmd[0] === "HGETALL" && cmd[1] === ANNOUNCE_OUTBOX_KEY ? { error: "NOAUTH" } : { result: [] })),
    );
    await expect(updateAnnounceConfig(ADMIN, { launch: false })).rejects.toThrow(/outbox read failed/);
    const commands = mocks.upstashPipeline.mock.calls.flatMap((call) => call[0]);
    expect(commands.some((cmd) => cmd[0] === "HSET" && cmd.includes(DISCORD_CONFIG_KEY))).toBe(false);
    expect(mocks.upstashEval.mock.calls.some((call) => call[0] === CONFIG_PATCH_SCRIPT)).toBe(false);
  });
});

describe("setAnnounceWebhook", () => {
  it("stores a valid URL and audits only 'set' — never the URL", async () => {
    mocks.upstashPipeline.mockImplementation(async (commands) =>
      commands.map((cmd) => (cmd[0] === "GET" ? { result: null } : { result: "OK" })),
    );
    const result = await setAnnounceWebhook(ADMIN, VALID_URL);
    expect(result).toEqual({ webhookConfigured: true });
    const set = mocks.upstashPipeline.mock.calls
      .flatMap((call) => call[0])
      .find((cmd) => cmd[0] === "SET" && cmd[1] === DISCORD_WEBHOOK_KEY);
    expect(set).toBeDefined();
    expect(mocks.writeAdminAudit).toHaveBeenCalledWith(ADMIN, "announce-webhook", { state: "set" });
    expect(JSON.stringify(mocks.writeAdminAudit.mock.calls)).not.toContain(VALID_URL);
  });

  it("reconciles a cleared webhook to the launched-and-closed event, so the stale launch is not announced", async () => {
    // While cleared, the event launched and scoring closed. Arming again must
    // advance the stored pack to that current state instead of leaving the
    // pre-launch baseline for the next tick to replay as a fresh launch.
    mocks.getAdminSettings.mockResolvedValue({
      scoringStartsAt: "2020-01-01T10:00:00Z",
      scoringEndsAt: "2020-01-01T11:00:00Z",
      paused: false,
    });
    mocks.upstashPipeline.mockImplementation(async (commands) =>
      commands.map((cmd) => {
        if (cmd[0] === "GET" && cmd[1] === DISCORD_WEBHOOK_KEY) return { result: null };
        if (cmd[0] === "GET" && cmd[1] === "ctf:announce:lifecycle") return { result: "v2|L0P0C0A0" };
        return { result: "OK" };
      }),
    );
    mocks.upstashEval.mockResolvedValue([1, 5, "v2|L0P0C0A0"]);
    await setAnnounceWebhook(ADMIN, VALID_URL);
    expect(mocks.upstashEval).toHaveBeenCalledWith(
      expect.any(String),
      ["ctf:announce:lifecycle", "ctf:announce:seq", ANNOUNCE_LIFECYCLE_REV_KEY, DISCORD_WEBHOOK_KEY],
      ["v2|L0P0C0A0", "v2|L1P0C1A0", "0"],
    );
  });

  it("does not advance the lifecycle pack when another save configured the webhook mid-reconcile", async () => {
    mocks.upstashPipeline.mockImplementation(async (commands) =>
      commands.map((cmd) => {
        if (cmd[0] === "GET" && cmd[1] === DISCORD_WEBHOOK_KEY) return { result: null };
        if (cmd[0] === "GET" && cmd[1] === "ctf:announce:lifecycle") return { result: "v2|L0P0C0A0" };
        return { result: "OK" };
      }),
    );
    mocks.getAdminSettings.mockResolvedValue({
      scoringStartsAt: "2020-01-01T10:00:00Z",
      scoringEndsAt: "2020-01-01T11:00:00Z",
      paused: false,
    });
    mocks.upstashEval.mockResolvedValue([3, 0, "v2|L0P0C0A0"]);
    await setAnnounceWebhook(ADMIN, VALID_URL);
    const [script, keys] = mocks.upstashEval.mock.calls[0];
    expect(script).toBe(STATE_CAS_RECONCILE_SCRIPT);
    expect(keys).toContain(DISCORD_WEBHOOK_KEY);
    const set = mocks.upstashPipeline.mock.calls
      .flatMap((call) => call[0])
      .find((cmd) => cmd[0] === "SET" && cmd[1] === DISCORD_WEBHOOK_KEY);
    expect(set).toBeDefined();
  });

  it("does not reconcile when replacing an already-configured webhook, so the next tick still announces a launch", async () => {
    // A launch edge belongs to the running ticker. Advancing the lifecycle
    // pack during a URL replacement would silently consume that edge.
    mocks.getAdminSettings.mockResolvedValue({
      scoringStartsAt: "2020-01-01T10:00:00Z",
      scoringEndsAt: "2020-01-01T11:00:00Z",
      paused: false,
    });
    mocks.upstashPipeline.mockImplementation(async (commands) =>
      commands.map((cmd) => {
        if (cmd[0] === "GET" && cmd[1] === DISCORD_WEBHOOK_KEY) return { result: VALID_URL };
        if (cmd[0] === "GET" && cmd[1] === "ctf:announce:lifecycle") return { result: "v2|L0P0C0A0" };
        return { result: "OK" };
      }),
    );
    await setAnnounceWebhook(ADMIN, VALID_URL);
    expect(mocks.upstashEval).not.toHaveBeenCalled();
    expect(mocks.getAdminSettings).not.toHaveBeenCalled();
    const reads = mocks.upstashPipeline.mock.calls
      .flatMap((call) => call[0])
      .filter((cmd) => cmd[0] === "GET")
      .map((cmd) => cmd[1]);
    expect(reads).not.toContain("ctf:announce:lifecycle");
  });

  it("preserves an already-announced pause's owed resume while reconciling a cleared webhook", async () => {
    mocks.getAdminSettings.mockResolvedValue({
      scoringStartsAt: "2020-01-01T10:00:00Z",
      scoringEndsAt: "2020-01-01T11:00:00Z",
      paused: false,
    });
    mocks.upstashPipeline.mockImplementation(async (commands) =>
      commands.map((cmd) => {
        if (cmd[0] === "GET" && cmd[1] === DISCORD_WEBHOOK_KEY) return { result: null };
        if (cmd[0] === "GET" && cmd[1] === "ctf:announce:lifecycle") return { result: "v2|L1P1C0A1" };
        return { result: "OK" };
      }),
    );
    mocks.upstashEval.mockResolvedValue([1, 6, "v2|L1P1C0A1"]);
    await setAnnounceWebhook(ADMIN, VALID_URL);
    expect(mocks.upstashEval).toHaveBeenCalledWith(
      expect.any(String),
      ["ctf:announce:lifecycle", "ctf:announce:seq", ANNOUNCE_LIFECYCLE_REV_KEY, DISCORD_WEBHOOK_KEY],
      ["v2|L1P1C0A1", "v2|L1P0C1A1", "0"],
    );
  });

  it("refuses a non-Discord URL with a validation error and writes nothing", async () => {
    await expect(setAnnounceWebhook(ADMIN, "https://evil.example/api/webhooks/1/2")).rejects.toBeInstanceOf(AnnounceValidationError);
    expect(mocks.upstashPipeline).not.toHaveBeenCalled();
  });

  it("clears atomically, advancing the webhook generation, and audits only 'cleared'", async () => {
    mocks.upstashPipeline.mockImplementation(async (commands) => commands.map(() => ({ result: 1 })));
    mocks.upstashEval.mockResolvedValue(1);
    const result = await setAnnounceWebhook(ADMIN, null);
    expect(result).toEqual({ webhookConfigured: false });
    expect(mocks.upstashEval).toHaveBeenCalledWith(WEBHOOK_CLEAR_SCRIPT, [DISCORD_WEBHOOK_KEY, ANNOUNCE_WEBHOOK_GENERATION_KEY], []);
    expect(mocks.writeAdminAudit).toHaveBeenCalledWith(ADMIN, "announce-webhook", { state: "cleared" });
  });

  it("cancels every retained entry before clearing the webhook", async () => {
    const at = new Date().toISOString();
    const entry = (kind: string, status: string) => JSON.stringify({ kind, payload: {}, at, n: 0, status });
    const order: string[] = [];
    mocks.upstashPipeline.mockImplementation(async (commands) => {
      for (const cmd of commands) {
        if (cmd[0] === "EVAL" && cmd[1] === OUTBOX_SKIP_SCRIPT) order.push(`skip:${cmd[5]}`);
      }
      return commands.map((cmd) => {
        if (cmd[0] === "HGETALL" && cmd[1] === ANNOUNCE_OUTBOX_KEY) {
          return { result: ["p1", entry("pause", "pending"), "l1", entry("launch", "failed"), "s1", entry("launch", "sent")] };
        }
        return { result: 1 };
      });
    });
    mocks.upstashEval.mockImplementation(async (script) => {
      if (script === WEBHOOK_CLEAR_SCRIPT) order.push("clear");
      return 1;
    });
    await setAnnounceWebhook(ADMIN, null);
    expect(order).toEqual(["skip:p1", "skip:l1", "clear"]);
  });

  it("does not clear the webhook when cancelling its retained entries fails", async () => {
    const entry = JSON.stringify({ kind: "launch", payload: {}, at: new Date().toISOString(), n: 0, status: "pending" });
    mocks.upstashPipeline
      .mockResolvedValueOnce([{ result: ["l1", entry] }])
      .mockResolvedValueOnce([{ error: "OOM" }]);
    await expect(setAnnounceWebhook(ADMIN, null)).rejects.toThrow(/outbox cancel failed/);
    expect(mocks.upstashEval.mock.calls.some(([script]) => script === WEBHOOK_CLEAR_SCRIPT)).toBe(false);
  });

  it("refuses to arm the webhook when the lifecycle pack cannot be read", async () => {
    mocks.upstashPipeline.mockImplementation(async (commands) =>
      commands.map((cmd) => {
        if (cmd[0] === "GET" && cmd[1] === DISCORD_WEBHOOK_KEY) return { result: null };
        if (cmd[0] === "GET" && cmd[1] === "ctf:announce:lifecycle") return { error: "NOAUTH" };
        return { result: "OK" };
      }),
    );
    await expect(setAnnounceWebhook(ADMIN, VALID_URL)).rejects.toThrow(/state read failed/);
    const commands = mocks.upstashPipeline.mock.calls.flatMap((call) => call[0]);
    expect(commands.some((cmd) => cmd[0] === "SET" && cmd[1] === DISCORD_WEBHOOK_KEY)).toBe(false);
  });

  it("refuses to arm the webhook when the lifecycle pack keeps moving", async () => {
    mocks.getAdminSettings.mockResolvedValue({
      scoringStartsAt: "2020-01-01T10:00:00Z",
      scoringEndsAt: "2020-01-01T11:00:00Z",
      paused: false,
    });
    mocks.upstashPipeline.mockImplementation(async (commands) =>
      commands.map((cmd) => {
        if (cmd[0] === "GET" && cmd[1] === DISCORD_WEBHOOK_KEY) return { result: null };
        if (cmd[0] === "GET" && cmd[1] === "ctf:announce:lifecycle") return { result: "v2|L0P0C0A0" };
        return { result: "OK" };
      }),
    );
    mocks.upstashEval.mockResolvedValue([0, 1, "v2|L0P0C0A0"]);
    await expect(setAnnounceWebhook(ADMIN, VALID_URL)).rejects.toThrow(/did not converge/);
    expect(mocks.upstashEval).toHaveBeenCalledTimes(3);
    const commands = mocks.upstashPipeline.mock.calls.flatMap((call) => call[0]);
    expect(commands.some((cmd) => cmd[0] === "SET" && cmd[1] === DISCORD_WEBHOOK_KEY)).toBe(false);
  });
});

describe("getWebhookUrl", () => {
  it("returns the stored URL, and null only when the key is genuinely absent", async () => {
    mocks.upstashPipeline.mockImplementation(async (commands) => commands.map(() => ({ result: VALID_URL })));
    expect(await getWebhookUrl()).toBe(VALID_URL);
    mocks.upstashPipeline.mockImplementation(async (commands) => commands.map(() => ({ result: null })));
    expect(await getWebhookUrl()).toBeNull();
    mocks.upstashPipeline.mockImplementation(async (commands) => commands.map(() => ({ result: "" })));
    expect(await getWebhookUrl()).toBeNull();
  });

  it("THROWS on a transport failure — a failed read is not a missing webhook", async () => {
    mocks.upstashPipeline.mockRejectedValue(new Error("down"));
    await expect(getWebhookUrl()).rejects.toThrow("down");
  });

  it("THROWS on a per-command error instead of returning null", async () => {
    mocks.upstashPipeline.mockImplementation(async () => [{ error: "NOAUTH" }]);
    await expect(getWebhookUrl()).rejects.toThrow(/webhook read failed/);
  });
});

describe("getWebhookDeliveryTarget", () => {
  it("reads the URL and generation in one atomic EVAL, so a clear cannot pair the retired URL with a new generation", async () => {
    let calls = 0;
    mocks.upstashEval.mockImplementation(async () => {
      calls += 1;
      // A clear between two separate reads would let the second read observe
      // the newer generation; the atomic read must return only the snapshot
      // from its single call.
      return calls === 1
        ? ["https://discord.com/api/webhooks/1/retired", "0"]
        : ["https://discord.com/api/webhooks/2/current", "1"];
    });
    await expect(getWebhookDeliveryTarget()).resolves.toEqual({
      url: "https://discord.com/api/webhooks/1/retired",
      generation: 0,
    });
    expect(calls).toBe(1);
    expect(mocks.upstashEval).toHaveBeenCalledWith(
      WEBHOOK_TARGET_SCRIPT,
      [DISCORD_WEBHOOK_KEY, ANNOUNCE_WEBHOOK_GENERATION_KEY],
      [],
    );
    expect(mocks.upstashPipeline).not.toHaveBeenCalled();
  });

  it("an absent URL is null but its generation still comes back; a malformed counter THROWS", async () => {
    mocks.upstashEval.mockResolvedValue(["", "3"]);
    await expect(getWebhookDeliveryTarget()).resolves.toEqual({ url: null, generation: 3 });
    mocks.upstashEval.mockResolvedValue(["", "not-a-counter"]);
    await expect(getWebhookDeliveryTarget()).rejects.toThrow(/invalid webhook generation/);
  });

  it("THROWS on an EVAL error or a malformed reply instead of returning a partial target", async () => {
    mocks.upstashEval.mockRejectedValue(new Error("Upstash EVAL failed: NOAUTH"));
    await expect(getWebhookDeliveryTarget()).rejects.toThrow(/webhook target read failed/);
    mocks.upstashEval.mockResolvedValue(["only-one-field"]);
    await expect(getWebhookDeliveryTarget()).rejects.toThrow(/malformed reply/);
  });
});

describe("ledger claims", () => {
  it("claims and enqueues in one script, so a won claim can never lose its announcement", async () => {
    mocks.upstashEval.mockResolvedValue(1);
    expect(await claimLedgerFieldsAndEnqueue("led", ["a", "b"], 4, "milestone", 2, "id-1", { embeds: [] })).toBe(true);
    const [script, keys, args] = mocks.upstashEval.mock.calls[0];
    expect(script).toBe(CLAIM_LEDGER_AND_ENQUEUE_SCRIPT);
    expect(keys).toEqual([ "led", ANNOUNCE_OUTBOX_KEY, DISCORD_CONFIG_KEY, ANNOUNCE_WEBHOOK_GENERATION_KEY]);
    expect(args[0]).toBe("2");
    expect(args[1]).toBe("4");
    expect(args.slice(3, 5)).toEqual(["a", "b"]);
    expect(args[5]).toBe("id-1");
    expect(String(args[6])).toContain('"status":"pending"');
    expect(args.slice(7)).toEqual(["milestones", "epoch:milestone", "2"]);
  });

  it("reads a ledger field, failing closed to null", async () => {
    mocks.upstashPipeline.mockImplementation(async () => [{ result: '{"login":"alice"}' }]);
    expect(await readLedgerField("led", "a")).toBe('{"login":"alice"}');
    mocks.upstashPipeline.mockImplementation(async () => [{ result: null }]);
    expect(await readLedgerField("led", "a")).toBeNull();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.upstashPipeline.mockImplementation(async () => [{ error: "NOAUTH" }]);
    expect(await readLedgerField("led", "a")).toBeNull();
    expect(errorSpy).toHaveBeenCalledWith("[announce] ledger read failed:", "NOAUTH");
    errorSpy.mockRestore();
  });
});

describe("stateCompareSet", () => {
  it("maps the Lua reply to code/seq/prev", async () => {
    mocks.upstashEval.mockResolvedValue([1, 7, "v1|L0P0"]);
    const cas = await stateCompareSet("ctf:announce:lifecycle", "v1|L0P0", "v1|L1P0");
    expect(cas).toEqual({ code: 1, seq: 7, prev: "v1|L0P0" });
  });

  it("writes the edge entries in the SAME script as a winning CAS", async () => {
    mocks.upstashEval.mockResolvedValue([1, 7, "v1|L0P0", 1]);
    const cas = await stateCompareSet("ctf:announce:lifecycle", "v1|L0P0", "v1|L1P0", [
      {
        id: "id-1",
        kind: "launch",
        payload: { embeds: [] },
        webhookGeneration: 3,
        kindEpoch: 2,
      },
    ]);
    expect(cas).toEqual({ code: 1, seq: 7, prev: "v1|L0P0" });
    const [script, keys, args] = mocks.upstashEval.mock.calls[0];
    expect(script).toBe(STATE_CAS_ENQUEUE_SCRIPT);
    expect(keys).toEqual([
      "ctf:announce:lifecycle",
      "ctf:announce:seq",
      ANNOUNCE_OUTBOX_KEY,
      DISCORD_CONFIG_KEY,
      ANNOUNCE_WEBHOOK_GENERATION_KEY,
      ANNOUNCE_LIFECYCLE_REV_KEY,
    ]);
    expect(args.slice(0, 4)).toEqual(["v1|L0P0", "v1|L1P0", expect.any(String), "1"]);
    expect(args[4]).toBe("id-1");
    expect(String(args[5])).toContain('"seq":-1');
    expect(args.slice(6)).toEqual(["launch", "epoch:launch", "2", "3", "1", ""]);
  });

  it("forwards the observed revision, so a pack recycled by a pause/resume cycle cannot match", async () => {
    mocks.upstashEval.mockResolvedValue([0, 0, "v1|L0P0"]);
    await stateCompareSet("ctf:announce:lifecycle", "v1|L0P0", "v1|L1P0", [], 9);
    const [script, keys, args] = mocks.upstashEval.mock.calls[0];
    expect(script).toBe(STATE_CAS_SCRIPT);
    expect(keys).toEqual(["ctf:announce:lifecycle", "ctf:announce:seq", ANNOUNCE_LIFECYCLE_REV_KEY]);
    expect(args).toEqual(["v1|L0P0", "v1|L1P0", "9"]);
  });
});

describe("outbox", () => {
  it("claims the lease atomically when status, attempts, switch and epoch match, returning its owner token", async () => {
    mocks.upstashPipeline.mockImplementation(async () => [{ result: 1 }]);
    const token = await outboxClaim("id-1", { status: "pending", n: 0, kind: "first-blood" });
    expect(typeof token).toBe("string");
    const cmd = mocks.upstashPipeline.mock.calls[0][0][0];
    expect(cmd[0]).toBe("EVAL");
    expect(cmd[1]).toBe(OUTBOX_CLAIM_SCRIPT);
    expect(cmd[2]).toBe(4);
    expect(cmd[3]).toBe(ANNOUNCE_OUTBOX_KEY);
    expect(cmd[4]).toBe("ctf:announce:lease:id-1");
    expect(cmd[5]).toBe(DISCORD_CONFIG_KEY);
    expect(cmd[6]).toBe(ANNOUNCE_WEBHOOK_GENERATION_KEY);
    expect(cmd[7]).toBe("id-1");
    expect(cmd[8]).toBe("pending");
    expect(cmd[9]).toBe(0);
    expect(cmd[10]).toBe(90_000);
    expect(cmd[11]).toBe(token);
    expect(cmd[12]).toBe("firstBlood");
    expect(cmd[13]).toBe("epoch:first-blood");
  });

  it("passes the pause switch for both pause and resume edges", async () => {
    mocks.upstashPipeline.mockImplementation(async () => [{ result: 1 }]);
    await outboxClaim("id-2", { status: "pending", n: 0, kind: "resume" });
    const cmd = mocks.upstashPipeline.mock.calls[0][0][0];
    expect(cmd[12]).toBe("pause");
    expect(cmd[13]).toBe("epoch:resume");
  });

  it("reproduces the race: returns no lease when another worker marked the entry sent", async () => {
    mocks.upstashPipeline.mockImplementation(async () => [{ result: 0 }]);
    expect(await outboxClaim("id-1", { status: "pending", n: 0, kind: "first-blood" })).toBeNull();
  });

  it("returns no lease and logs when Redis returns a command error", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.upstashPipeline.mockImplementation(async () => [{ error: "ERR timeout" }]);
    expect(await outboxClaim("id-1", { status: "pending", n: 0, kind: "first-blood" })).toBeNull();
    expect(errorSpy).toHaveBeenCalledWith("[announce] outbox claim failed:", "ERR timeout");
    errorSpy.mockRestore();
  });

  it("returns no lease and logs when the Redis call is rejected", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.upstashPipeline.mockRejectedValue(new Error("down"));
    expect(await outboxClaim("id-1", { status: "pending", n: 0, kind: "first-blood" })).toBeNull();
    expect(errorSpy).toHaveBeenCalledWith("[announce] outbox claim failed:", "down");
    errorSpy.mockRestore();
  });

  it("completes an entry under its owner token, bumping attempts on failure", async () => {
    const entry = JSON.stringify({ kind: "first-blood", payload: {}, at: new Date().toISOString(), n: 0, status: "pending" });
    mocks.upstashPipeline.mockImplementation(async (commands) => commands.map((cmd) => (cmd[0] === "HGET" ? { result: entry } : { result: 1 })));
    await outboxComplete("id-1", "failed", "token-1");
    const evalCmd = mocks.upstashPipeline.mock.calls.flatMap((call) => call[0]).find((c) => c[0] === "EVAL");
    expect(evalCmd?.[1]).toBe(OUTBOX_COMPLETE_SCRIPT);
    expect(evalCmd?.[2]).toBe(3);
    expect(evalCmd?.[3]).toBe(ANNOUNCE_OUTBOX_KEY);
    expect(evalCmd?.[4]).toBe("ctf:announce:lease:id-1");
    expect(evalCmd?.[5]).toBe("ctf:announce:status");
    expect(evalCmd?.[6]).toBe("token-1");
    expect(evalCmd?.[7]).toBe("id-1");
    expect(String(evalCmd?.[8])).toContain('"n":1');
    expect(evalCmd?.[9]).toBe("0"); // attempts remain: not a drop
  });

  it("flags the completion that exhausts an entry, so the script counts the drop with it", async () => {
    const lastTry = JSON.stringify({ kind: "first-blood", payload: {}, at: new Date().toISOString(), n: ANNOUNCE_MAX_ATTEMPTS - 1, status: "failed" });
    mocks.upstashPipeline.mockImplementation(async (commands) => commands.map((cmd) => (cmd[0] === "HGET" ? { result: lastTry } : { result: 1 })));
    await outboxComplete("id-1", "failed", "token-1");
    const evalCmd = mocks.upstashPipeline.mock.calls.flatMap((call) => call[0]).find((c) => c[0] === "EVAL");
    expect(evalCmd?.[9]).toBe("1");
    mocks.upstashPipeline.mockClear();
    await outboxComplete("id-1", "sent", "token-1");
    const sentCmd = mocks.upstashPipeline.mock.calls.flatMap((call) => call[0]).find((c) => c[0] === "EVAL");
    expect(sentCmd?.[9]).toBe("0");
  });

  it("leaves status and lease untouched when the caller no longer owns the lease", async () => {
    const entry = JSON.stringify({ kind: "first-blood", payload: {}, at: new Date().toISOString(), n: 0, status: "pending" });
    mocks.upstashPipeline
      .mockResolvedValueOnce([{ result: entry }])
      .mockResolvedValueOnce([{ result: 0 }]);
    await outboxComplete("id-1", "sent", "stale-token");
    const commands = mocks.upstashPipeline.mock.calls.flatMap((call) => call[0]);
    expect(commands.some((c) => c[0] === "HSET")).toBe(false);
    expect(commands.some((c) => c[0] === "DEL")).toBe(false);
  });

  it("skips an unclaimed entry with the conditional script", async () => {
    mocks.upstashPipeline.mockImplementation(async () => [{ result: 1 }]);
    await outboxSkip("id-1");
    const cmd = mocks.upstashPipeline.mock.calls[0][0][0];
    expect(cmd[0]).toBe("EVAL");
    expect(cmd[1]).toBe(OUTBOX_SKIP_SCRIPT);
    expect(cmd[2]).toBe(2);
    expect(cmd[3]).toBe(ANNOUNCE_OUTBOX_KEY);
    expect(cmd[4]).toBe("ctf:announce:lease:id-1");
    expect(cmd[5]).toBe("id-1");
    expect(cmd).toHaveLength(6);
  });

  it("asks the script to spare a leased entry only when told to", async () => {
    mocks.upstashPipeline.mockImplementation(async () => [{ result: 2 }]);
    await outboxSkip("id-2", true);
    const cmd = mocks.upstashPipeline.mock.calls[0][0][0];
    expect(cmd[5]).toBe("id-2");
    expect(cmd[6]).toBe("1");
  });

  it("logs and returns when outboxComplete encounters a read error", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.upstashPipeline.mockImplementation(async () => [{ error: "NOAUTH" }]);
    await outboxComplete("id-1", "sent", "token-1");
    expect(errorSpy).toHaveBeenCalledWith("[announce] outbox read failed:", expect.any(String));
    errorSpy.mockRestore();
  });

  it("logs when the outboxComplete write pipeline fails", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const entry = JSON.stringify({ kind: "first-blood", payload: {}, at: new Date().toISOString(), n: 0, status: "pending" });
    mocks.upstashPipeline
      .mockResolvedValueOnce([{ result: entry }])
      .mockResolvedValueOnce([{ error: "OOM" }]);
    await outboxComplete("id-1", "sent", "token-1");
    expect(errorSpy).toHaveBeenCalledWith("[announce] outbox complete failed:", expect.any(String));
    errorSpy.mockRestore();
  });

  it("lists pending and retryable entries, skipping sent and exhausted", async () => {
    const at = new Date().toISOString();
    const flat = [
      "p1",
      JSON.stringify({ kind: "first-blood", payload: {}, at, n: 0, status: "pending" }),
      "f1",
      JSON.stringify({ kind: "first-blood", payload: {}, at, n: 1, status: "failed" }),
      "f2",
      JSON.stringify({ kind: "first-blood", payload: {}, at, n: ANNOUNCE_MAX_ATTEMPTS, status: "failed" }),
      "s1",
      JSON.stringify({ kind: "first-blood", payload: {}, at, n: 0, status: "sent" }),
    ];
    mocks.upstashPipeline.mockImplementation(async () => [{ result: flat }]);
    expect((await outboxPending()).map((x) => x.id)).toEqual(["p1"]);
    expect((await outboxRetryable()).map((x) => x.id)).toEqual(["f1"]);
  });

  it("handles a per-command error in outboxEntries by logging and returning empty", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.upstashPipeline.mockImplementation(async () => [{ error: "NOAUTH" }]);
    expect(await outboxPending()).toEqual([]);
    expect(errorSpy).toHaveBeenCalledWith("[announce] outbox read failed:", expect.any(String));
    errorSpy.mockRestore();
  });

  it("releases a lease without recording an attempt, under the owner token", async () => {
    mocks.upstashPipeline.mockImplementation(async () => [{ result: 1 }]);
    await outboxRelease("id-1", "token-1");
    const cmd = mocks.upstashPipeline.mock.calls[0][0][0];
    expect(cmd[0]).toBe("EVAL");
    expect(cmd[1]).toBe(OUTBOX_RELEASE_SCRIPT);
    expect(cmd[2]).toBe(2);
    expect(cmd[3]).toBe(ANNOUNCE_OUTBOX_KEY);
    expect(cmd[4]).toBe("ctf:announce:lease:id-1");
    expect(cmd[5]).toBe("token-1");
  });

  it("prunes sent entries past retention and malformed ones", async () => {
    const old = new Date(Date.now() - 48 * 3_600_000).toISOString();
    const flat = [
      "old-sent",
      JSON.stringify({ kind: "first-blood", payload: {}, at: old, n: 0, status: "sent" }),
      "fresh-sent",
      JSON.stringify({ kind: "first-blood", payload: {}, at: new Date().toISOString(), n: 0, status: "sent" }),
      "skipped",
      JSON.stringify({ kind: "first-blood", payload: {}, at: old, n: 0, status: "skipped" }),
      "garbage",
      "not-json",
    ];
    mocks.upstashPipeline.mockImplementation(async (commands) => commands.map((cmd) => (cmd[0] === "HGETALL" ? { result: flat } : { result: 1 })));
    await outboxPrune();
    // The prune reads HGETALL first and only then issues the HDELs, in a
    // second pipeline; assert on the one that carries them.
    const prune = mocks.upstashPipeline.mock.calls.map((call) => call[0]).find((cmds) => cmds.some((c) => c[0] === "HDEL")) ?? [];
    expect(
      prune
        .filter((c) => c[0] === "HDEL")
        .flatMap((c) => c.slice(2))
        .sort(),
    ).toEqual(["garbage", "old-sent", "skipped"]);
  });

  it("keeps the latest pause entry whatever its status, and prunes older pauses as usual", async () => {
    const old = new Date(Date.now() - 48 * 3_600_000).toISOString();
    const flat = [
      "pause-old",
      JSON.stringify({ kind: "pause", payload: {}, at: old, seq: 1, n: 0, status: "skipped" }),
      "pause-latest",
      JSON.stringify({ kind: "pause", payload: {}, at: old, seq: 5, n: 0, status: "skipped" }),
      "resume-skipped",
      JSON.stringify({ kind: "resume", payload: {}, at: old, seq: 6, n: 0, status: "skipped" }),
    ];
    mocks.upstashPipeline.mockImplementation(async (commands) => commands.map((cmd) => (cmd[0] === "HGETALL" ? { result: flat } : { result: 1 })));
    await outboxPrune();
    const prune = mocks.upstashPipeline.mock.calls.map((call) => call[0]).find((cmds) => cmds.some((c) => c[0] === "HDEL")) ?? [];
    const dropped = prune.filter((c) => c[0] === "HDEL").flatMap((c) => c.slice(2));
    expect(dropped.sort()).toEqual(["pause-old", "resume-skipped"]);
  });
});

describe("Discord cooldown", () => {
  it("parks the retry instant through the max() script and reads the remaining time", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      mocks.upstashEval.mockResolvedValue("1767225605000");
      await setAnnounceCooldown(5_000);
      const [script, keys, args] = mocks.upstashEval.mock.calls[0];
      // The max() lives in the script: a shorter deadline arriving last
      // must not shorten a longer one another replica already parked.
      expect(script).toBe(SET_ANNOUNCE_COOLDOWN_SCRIPT);
      expect(script).toContain("math.max(cur, proposed)");
      expect(keys).toEqual([ANNOUNCE_COOLDOWN_KEY]);
      expect(args[0]).toBe(String(Date.parse("2026-01-01T00:00:05Z")));
      expect(args[1]).toBe(String(Date.parse("2026-01-01T00:00:00Z")));

      mocks.upstashPipeline.mockResolvedValue([{ result: String(Date.parse("2026-01-01T00:00:03Z")) }]);
      expect(await announceCooldownMs()).toBe(3_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails OPEN when the cooldown write fails — the 429 itself must not throw", async () => {
    mocks.upstashEval.mockRejectedValue(new Error("NOAUTH"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(setAnnounceCooldown(5_000)).resolves.toBeUndefined();
    errorSpy.mockRestore();
  });

  it("fails open to 0 on a missing or unreadable cooldown", async () => {
    mocks.upstashPipeline.mockResolvedValue([{ result: null }]);
    expect(await announceCooldownMs()).toBe(0);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.upstashPipeline.mockResolvedValue([{ error: "NOAUTH" }]);
    expect(await announceCooldownMs()).toBe(0);
    errorSpy.mockRestore();
  });
});

describe("status", () => {
  it("bumps a sent counter and stamps lastPostedAt; failures record the label", async () => {
    mocks.upstashPipeline.mockImplementation(async () => [{ result: 1 }]);
    await bumpStatus("first-blood", "sent");
    const sent = mocks.upstashPipeline.mock.calls[0][0][0];
    expect(sent).toEqual(["HINCRBY", "ctf:announce:status", "first-blood:sent", 1]);
    await bumpStatus("first-blood", "failed", "discord post failed");
    expect(mocks.upstashPipeline.mock.calls[1][0]).toContainEqual(["HSET", "ctf:announce:status", "lastError", "discord post failed"]);
  });

  it("a FAILED outcome bumps no sent counter — the counter is what 'posted' means", async () => {
    mocks.upstashPipeline.mockImplementation(async () => [{ result: 1 }]);
    await bumpStatus("first-blood", "failed", "discord post failed");
    expect(mocks.upstashPipeline.mock.calls[0][0]).not.toContainEqual(["HINCRBY", "ctf:announce:status", "first-blood:sent", 1]);
    expect(mocks.upstashPipeline.mock.calls[0][0]).not.toContainEqual(["HSET", "ctf:announce:status", "lastPostedAt", expect.any(String)]);
    // The failure IS recorded, with its stamp.
    expect(mocks.upstashPipeline.mock.calls[0][0]).toContainEqual(["HSET", "ctf:announce:status", "lastError", "discord post failed"]);
    expect(mocks.upstashPipeline.mock.calls[0][0]).toContainEqual(["HSET", "ctf:announce:status", "lastErrorAt", expect.any(String)]);
  });

  it("retryDue waits out each backoff step, and stops at the attempt cap", () => {
    const t0 = Date.parse("2026-11-27T14:00:00Z");
    const failed = (n: number, triedAt?: number) => ({ status: "failed" as const, n, triedAt });
    // Not due inside the first backoff, due once it has passed.
    expect(retryDue(failed(1, t0), t0 + ANNOUNCE_RETRY_DELAYS_MS[0] - 1)).toBe(false);
    expect(retryDue(failed(1, t0), t0 + ANNOUNCE_RETRY_DELAYS_MS[0])).toBe(true);
    // Later failures wait longer.
    expect(retryDue(failed(3, t0), t0 + ANNOUNCE_RETRY_DELAYS_MS[1])).toBe(false);
    expect(retryDue(failed(3, t0), t0 + ANNOUNCE_RETRY_DELAYS_MS[2])).toBe(true);
    // Out of attempts: never again. Not failed: not a retry.
    expect(retryDue(failed(ANNOUNCE_MAX_ATTEMPTS, t0), t0 + 24 * 3600_000)).toBe(false);
    expect(retryDue({ status: "pending", n: 0 }, t0)).toBe(false);
    // An entry written before triedAt existed is due at once.
    expect(retryDue(failed(1), t0)).toBe(true);
  });

  it("spreads the retries over enough time for an organizer to fix a webhook", () => {
    expect(ANNOUNCE_RETRY_DELAYS_MS).toHaveLength(ANNOUNCE_MAX_ATTEMPTS - 1);
    expect(ANNOUNCE_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(30 * 60_000);
  });

  it("never counts a drop itself (the completion script does), and a post that lands resets it", async () => {
    mocks.upstashPipeline.mockImplementation(async (cmds: unknown[]) => cmds.map(() => ({ result: 1 })));
    await bumpStatus("first-blood", "failed", "x");
    expect(mocks.upstashPipeline.mock.calls.at(-1)![0]).not.toContainEqual(["HINCRBY", "ctf:announce:status", "dropped", 1]);
    await bumpStatus("first-blood", "sent");
    // The stamp and the reset in ONE command, so no drop lands between them.
    expect(mocks.upstashPipeline.mock.calls.at(-1)![0]).toContainEqual(["HSET", "ctf:announce:status", "lastPostedAt", expect.any(String), "dropped", 0]);
  });

  it("reads the counters back, failing open to an empty status", async () => {
    mocks.upstashPipeline.mockImplementation(async () => [{ result: ["first-blood:sent", "3", "lastPostedAt", "2026-01-01T00:00:00Z"] }]);
    const status = await readStatus();
    expect(status.posted["first-blood"]).toBe(3);
    expect(status.lastPostedAt).toBe("2026-01-01T00:00:00Z");
    mocks.upstashPipeline.mockRejectedValue(new Error("down"));
    expect((await readStatus()).posted).toEqual({});
  });

  it("counts the announcements still waiting: pending, or failed with attempts left", async () => {
    const entry = (status: string, n: number) => JSON.stringify({ kind: "first-blood", payload: {}, at: "2026-01-01T00:00:00Z", n, status });
    mocks.upstashPipeline.mockImplementation(async (cmds: unknown[][]) =>
      cmds[0][1] === "ctf:announce:outbox"
        ? [{ result: ["a", entry("pending", 0), "b", entry("failed", 1), "c", entry("failed", ANNOUNCE_MAX_ATTEMPTS), "d", entry("sent", 1), "e", entry("skipped", 0)] }]
        : [{ result: ["lastError", "x", "lastErrorAt", "2026-01-01T00:00:00Z"] }],
    );
    expect((await readStatus()).pending).toBe(2);
  });

  it("reports the pending count as unavailable, not zero, when the outbox cannot be read", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.upstashPipeline.mockImplementation(async (cmds: unknown[][]) =>
      cmds[0][1] === "ctf:announce:outbox"
        ? [{ error: "NOAUTH" }]
        : [{ result: ["lastError", "x", "lastErrorAt", "2026-01-01T00:00:00Z"] }],
    );
    const s = await readStatus();
    expect(s.pending).toBeNull();
    expect(s.lastError).toBe("x");
  });
});

describe("an unposted pause owes no resume", () => {
  // A small Redis stand-in for the lifecycle pack, its revision and the
  // outbox, so the switch-off path runs its real reads, skips and CAS.
  type Fake = {
    pack: string | null;
    rev: number;
    outbox: Map<string, OutboxEntry>;
    leases: Set<string>;
    casCalls: number;
    loseCas: boolean;
    onLeaseRead?: () => void;
  };
  let fake: Fake;

  const pauseEntry = (seq: number, status: OutboxEntry["status"]): OutboxEntry => ({
    kind: "pause",
    payload: {},
    at: "2026-11-28T12:00:00.000Z",
    seq,
    n: status === "failed" ? 1 : 0,
    status,
    webhookGeneration: 0,
    kindEpoch: 0,
  });

  beforeEach(() => {
    fake = { pack: "v2|L1P1C0A1", rev: 7, outbox: new Map(), leases: new Set(), casCalls: 0, loseCas: false };
    mocks.upstashPipeline.mockImplementation(async (commands) =>
      commands.map((cmd) => {
        if (cmd[0] === "GET" && cmd[1] === ANNOUNCE_LIFECYCLE_KEY) return { result: fake.pack };
        if (cmd[0] === "GET" && cmd[1] === ANNOUNCE_LIFECYCLE_REV_KEY) return { result: String(fake.rev) };
        if (cmd[0] === "HGETALL" && cmd[1] === ANNOUNCE_OUTBOX_KEY) {
          return { result: [...fake.outbox].flatMap(([id, e]) => [id, JSON.stringify(e)]) };
        }
        if (cmd[0] === "GET" && String(cmd[1]).startsWith("ctf:announce:lease:")) {
          fake.onLeaseRead?.();
          return { result: fake.leases.has(String(cmd[1]).slice("ctf:announce:lease:".length)) ? "token" : null };
        }
        if (cmd[0] === "HGET" && cmd[1] === ANNOUNCE_OUTBOX_KEY) {
          const e = fake.outbox.get(String(cmd[2]));
          return { result: e ? JSON.stringify(e) : null };
        }
        if (cmd[0] === "EVAL" && cmd[1] === OUTBOX_SKIP_SCRIPT) {
          const id = String(cmd[5]);
          if (cmd[6] === "1" && fake.leases.has(id)) return { result: 2 };
          const e = fake.outbox.get(id);
          if (e && (e.status === "pending" || e.status === "failed")) fake.outbox.set(id, { ...e, status: "skipped" });
          return { result: 1 };
        }
        return { result: cmd[0] === "GET" ? null : [] };
      }),
    );
    mocks.upstashEval.mockImplementation(async (script: string, _keys: string[], args: (string | number)[]) => {
      if (script === STATE_CAS_SCRIPT) {
        fake.casCalls += 1;
        const [expected, next, rev] = args.map(String);
        if (fake.loseCas) {
          // Another observer advanced the pack between our read and our swap.
          fake.rev += 1;
          return [0, 0, fake.pack ?? ""];
        }
        if (rev !== String(fake.rev) || expected !== (fake.pack ?? "")) return [0, 0, fake.pack ?? ""];
        fake.pack = next;
        fake.rev += 1;
        return [1, 1, expected];
      }
      return 0;
    });
  });

  it("turning the pause switch off clears the marker of a pause it cancelled before posting", async () => {
    fake.outbox.set("p1", pauseEntry(3, "pending"));
    await updateAnnounceConfig(ADMIN, { pause: false });
    expect(fake.outbox.get("p1")?.status).toBe("skipped");
    expect(fake.pack).toBe("v2|L1P1C0A0");
  });

  it("the clear is revision-fenced: it swaps against the revision it read", async () => {
    fake.outbox.set("p1", pauseEntry(3, "pending"));
    await updateAnnounceConfig(ADMIN, { pause: false });
    const cas = mocks.upstashEval.mock.calls.find(([script]) => script === STATE_CAS_SCRIPT);
    expect(cas?.[2]).toEqual(["v2|L1P1C0A1", "v2|L1P1C0A0", "7"]);
  });

  it("keeps the marker when the pause was posted, so its resume still goes out", async () => {
    fake.outbox.set("p1", pauseEntry(3, "sent"));
    await updateAnnounceConfig(ADMIN, { pause: false });
    expect(fake.casCalls).toBe(0);
    expect(fake.pack).toBe("v2|L1P1C0A1");
  });

  it("judges by the latest pause, not an older one that was posted", async () => {
    fake.outbox.set("p1", pauseEntry(3, "sent"));
    fake.outbox.set("p2", pauseEntry(9, "failed"));
    await updateAnnounceConfig(ADMIN, { pause: false });
    expect(fake.pack).toBe("v2|L1P1C0A0");
  });

  it("a retried save still clears it after an earlier attempt already cancelled the pause", async () => {
    fake.outbox.set("p1", pauseEntry(3, "skipped"));
    await updateAnnounceConfig(ADMIN, { pause: false });
    expect(fake.pack).toBe("v2|L1P1C0A0");
  });

  it("clears only after the switch-off write, so no sweep can claim the pause in between", async () => {
    fake.outbox.set("p1", pauseEntry(3, "pending"));
    await updateAnnounceConfig(ADMIN, { pause: false });
    const scripts = mocks.upstashEval.mock.calls.map(([script]) => script);
    expect(scripts.indexOf(CONFIG_PATCH_SCRIPT)).toBeGreaterThanOrEqual(0);
    expect(scripts.indexOf(CONFIG_PATCH_SCRIPT)).toBeLessThan(scripts.indexOf(STATE_CAS_SCRIPT));
  });

  it("a save whose clear cannot converge fails, and a retry clears it", async () => {
    fake.outbox.set("p1", pauseEntry(3, "pending"));
    fake.loseCas = true;
    await expect(updateAnnounceConfig(ADMIN, { pause: false })).rejects.toThrow(/did not converge/);
    // The switch write landed, so it is audited even though the save fails.
    expect(mocks.writeAdminAudit).toHaveBeenCalledWith(ADMIN, "announce-config", { pause: false });
    expect(fake.pack).toBe("v2|L1P1C0A1");
    fake.loseCas = false;
    await updateAnnounceConfig(ADMIN, { pause: false });
    expect(fake.pack).toBe("v2|L1P1C0A0");
  });

  it("turning another stream off leaves the pause marker alone", async () => {
    fake.outbox.set("p1", pauseEntry(3, "pending"));
    await updateAnnounceConfig(ADMIN, { milestones: false });
    expect(fake.casCalls).toBe(0);
    expect(fake.pack).toBe("v2|L1P1C0A1");
  });

  it("leaves a pause whose delivery is in flight alone, and keeps the resume it may owe", async () => {
    fake.outbox.set("p1", pauseEntry(3, "pending"));
    fake.leases.add("p1");
    await updateAnnounceConfig(ADMIN, { pause: false });
    expect(fake.outbox.get("p1")?.status).toBe("pending");
    expect(fake.casCalls).toBe(0);
    expect(fake.pack).toBe("v2|L1P1C0A1");
  });

  it("keeps the marker when the pause's delivery completes after the outbox scan", async () => {
    fake.outbox.set("p1", pauseEntry(3, "pending"));
    fake.leases.add("p1");
    // The sweep's completion lands between the scan and the lease read: the
    // entry turns sent and the lease is deleted.
    fake.onLeaseRead = () => {
      fake.outbox.set("p1", pauseEntry(3, "sent"));
      fake.leases.delete("p1");
    };
    await updateAnnounceConfig(ADMIN, { pause: false });
    expect(fake.casCalls).toBe(0);
    expect(fake.pack).toBe("v2|L1P1C0A1");
  });

  it("keeps the marker for a failed pause whose retry is in flight", async () => {
    fake.outbox.set("p1", pauseEntry(3, "failed"));
    fake.leases.add("p1");
    await updateAnnounceConfig(ADMIN, { pause: false });
    expect(fake.outbox.get("p1")?.status).toBe("failed");
    expect(fake.casCalls).toBe(0);
    expect(fake.pack).toBe("v2|L1P1C0A1");
  });

  it("the cancellation asks the skip script to spare leased entries", async () => {
    fake.outbox.set("p1", pauseEntry(3, "pending"));
    await updateAnnounceConfig(ADMIN, { pause: false });
    const skips = mocks.upstashPipeline.mock.calls.flatMap(([cmds]) => cmds).filter((c) => c[0] === "EVAL" && c[1] === OUTBOX_SKIP_SCRIPT);
    expect(skips.length).toBeGreaterThan(0);
    expect(skips.every((c) => c[6] === "1")).toBe(true);
  });

  it("clearing the webhook clears the marker of the pause it cancelled", async () => {
    fake.outbox.set("p1", pauseEntry(3, "pending"));
    await setAnnounceWebhook(ADMIN, null);
    expect(fake.pack).toBe("v2|L1P1C0A0");
  });

  it("a webhook clear whose marker clear fails is still audited, then reports the failure", async () => {
    fake.outbox.set("p1", pauseEntry(3, "pending"));
    fake.loseCas = true;
    await expect(setAnnounceWebhook(ADMIN, null)).rejects.toThrow(/did not converge/);
    expect(mocks.writeAdminAudit).toHaveBeenCalledWith(ADMIN, "announce-webhook", { state: "cleared" });
  });

  it("clearing the webhook clears the marker only after the generation moves", async () => {
    fake.outbox.set("p1", pauseEntry(3, "pending"));
    await setAnnounceWebhook(ADMIN, null);
    const scripts = mocks.upstashEval.mock.calls.map(([script]) => script);
    expect(scripts.indexOf(WEBHOOK_CLEAR_SCRIPT)).toBeGreaterThanOrEqual(0);
    expect(scripts.indexOf(WEBHOOK_CLEAR_SCRIPT)).toBeLessThan(scripts.indexOf(STATE_CAS_SCRIPT));
  });
});

describe("release store (#906)", () => {
  it("reads the gate in one pipeline: seeded marker, next pack, revision", async () => {
    mocks.upstashPipeline.mockResolvedValueOnce([{ result: "2026-12-20T10:00:00.000Z" }, { result: "4:123" }, { result: "4" }]);
    await expect(readReleaseGate()).resolves.toEqual({ seeded: true, nextPack: "4:123", rev: 4 });
    expect(mocks.upstashPipeline.mock.calls.at(-1)?.[0]).toEqual([
      ["GET", ANNOUNCE_RELEASE_SEEDED_KEY],
      ["GET", ANNOUNCE_RELEASE_NEXT_KEY],
      ["GET", ANNOUNCE_RELEASE_REV_KEY],
    ]);
    mocks.upstashPipeline.mockResolvedValueOnce([{ result: null }, { result: null }, { result: null }]);
    await expect(readReleaseGate()).resolves.toEqual({ seeded: false, nextPack: null, rev: 0 });
  });

  it("throws on a failed gate or claim read instead of reading it as unseeded or unclaimed", async () => {
    mocks.upstashPipeline.mockResolvedValueOnce([{ error: "NOAUTH" }, { result: null }, { result: null }]);
    await expect(readReleaseGate()).rejects.toThrow("release gate read failed");
    mocks.upstashPipeline.mockResolvedValueOnce([{ result: null }, { result: null }, { result: "garbage" }]);
    await expect(readReleaseGate()).rejects.toThrow("invalid release revision");
    mocks.upstashPipeline.mockResolvedValueOnce([{ error: "WRONGTYPE" }]);
    await expect(readReleaseClaims(["a:1"])).rejects.toThrow("release claim read failed");
  });

  it("returns the claimed subset of the asked fields", async () => {
    mocks.upstashPipeline.mockResolvedValueOnce([{ result: ["2026-12-20T10:00:00.000Z", null] }]);
    await expect(readReleaseClaims(["a:1", "b:1"])).resolves.toEqual(new Set(["a:1"]));
    expect(mocks.upstashPipeline.mock.calls.at(-1)?.[0]).toEqual([["HMGET", ANNOUNCE_RELEASE_KEY, "a:1", "b:1"]]);
    mocks.upstashPipeline.mockClear();
    await expect(readReleaseClaims([])).resolves.toEqual(new Set());
    expect(mocks.upstashPipeline).not.toHaveBeenCalled();
  });

  it("seeds with the mode, the captured generation and release epoch, so a stale tick cannot seed", async () => {
    mocks.upstashEval.mockResolvedValueOnce(1);
    await expect(seedReleaseClaims("init", ["a:1", "b:2"], { webhookGeneration: 3, kindEpoch: 5 })).resolves.toBe(true);
    const [script, keys, args] = mocks.upstashEval.mock.calls.at(-1)!;
    expect(script).toBe(RELEASE_SEED_SCRIPT);
    expect(keys).toEqual([ANNOUNCE_RELEASE_KEY, ANNOUNCE_RELEASE_SEEDED_KEY, ANNOUNCE_WEBHOOK_GENERATION_KEY, DISCORD_CONFIG_KEY]);
    expect(args[0]).toBe("3");
    expect(args.slice(2)).toEqual(["epoch:release", "5", "init", "a:1", "b:2"]);
    mocks.upstashEval.mockResolvedValueOnce(0);
    await expect(seedReleaseClaims("silent", [], { webhookGeneration: 0, kindEpoch: 0 })).resolves.toBe(false);
    expect(mocks.upstashEval.mock.calls.at(-1)?.[2][4]).toBe("silent");
  });

  it("an init seed is refused once the marker exists; a silent one is not", () => {
    expect(RELEASE_SEED_SCRIPT).toContain("if ARGV[5] == 'init' and redis.call('EXISTS', KEYS[2]) == 1 then return 0 end");
  });

  it("writes the next pack only through the generation- and epoch-fenced script; a failure is only logged", async () => {
    await writeReleaseNext("1:none", { webhookGeneration: 4, kindEpoch: 2 });
    const [script, keys, args] = mocks.upstashEval.mock.calls.at(-1)!;
    expect(script).toBe(RELEASE_NEXT_SCRIPT);
    expect(keys).toEqual([ANNOUNCE_RELEASE_NEXT_KEY, ANNOUNCE_WEBHOOK_GENERATION_KEY, DISCORD_CONFIG_KEY]);
    expect(args).toEqual(["4", "epoch:release", "2", "1:none"]);
    expect(mocks.upstashPipeline.mock.calls.flatMap(([cmds]) => cmds).some((c) => c[0] === "SET")).toBe(false);
    mocks.upstashEval.mockRejectedValueOnce(new Error("down"));
    await expect(writeReleaseNext("1:none", { webhookGeneration: 4, kindEpoch: 2 })).resolves.toBeUndefined();
  });

  it("claims a release wave all-or-nothing, and leaves the marks' claim as it was", async () => {
    mocks.upstashEval.mockResolvedValue(1);
    await claimLedgerFieldsAndEnqueue(ANNOUNCE_RELEASE_KEY, ["a:1", "b:1"], 0, "release", 0, "w", { embeds: [] }, undefined, true);
    expect(mocks.upstashEval.mock.calls.at(-1)?.[2].at(-1)).toBe("all");
    await claimLedgerFieldsAndEnqueue("ctf:announce:milestone", ["m:1"], 0, "milestone", 0, "m", { embeds: [] }, 5);
    expect(mocks.upstashEval.mock.calls.at(-1)?.[2].at(-1)).toBe("0");
    expect(CLAIM_LEDGER_AND_ENQUEUE_SCRIPT).toContain("if ARGV[9 + n] == 'all' then");
  });

  it("turning release off bumps its epoch and cancels its retained entries", async () => {
    await updateAnnounceConfig(ADMIN, { release: false, close: false });
    const write = mocks.upstashEval.mock.calls.find((call) => call[0] === CONFIG_PATCH_SCRIPT);
    expect(write?.[2]).toEqual(["2", "release", "0", "close", "0", "epoch:release", "epoch:close"]);
  });

  it("the patch script wipes the release baseline only on off→on, and treats close as a lifecycle switch", () => {
    expect(CONFIG_PATCH_SCRIPT).toContain("if KEYS[3] and not wasRelease and willRelease then");
    expect(CONFIG_PATCH_SCRIPT).toContain("if not (wasLaunch or wasPause or wasClose) and (willLaunch or willPause or willClose) then");
  });

  it("reads and exposes both new switches", async () => {
    mocks.upstashPipeline.mockResolvedValueOnce([
      { result: ["release", "1", "close", "1"] },
      { result: "0" },
      { result: VALID_URL },
    ]);
    const config = await getAnnounceConfig();
    expect([config.release, config.close]).toEqual([true, true]);
    expect(publicConfig(config)).toMatchObject({ release: true, close: true });
  });
});
