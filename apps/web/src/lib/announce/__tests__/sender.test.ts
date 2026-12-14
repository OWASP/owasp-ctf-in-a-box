// Discord delivery (#590): the enqueue gate, the coalesced flush, the pack,
// the flush-time kind filter ("stop disabled announcements immediately") and
// the retry pass. The store is mocked — this pins the SENDER's decisions;
// the store's own lease/outbox semantics are pinned in store.test.ts.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  announceCooldownMs: vi.fn(),
  claimLedgerFieldsAndEnqueue: vi.fn(),
  getAnnounceConfig: vi.fn(),
  getWebhookDeliveryTarget: vi.fn(),
  newOutboxId: vi.fn(),
  outboxEnqueue: vi.fn(),
  outboxPending: vi.fn(),
  outboxRetryable: vi.fn(),
  outboxClaim: vi.fn(),
  outboxComplete: vi.fn(),
  outboxRelease: vi.fn(),
  outboxSkip: vi.fn(),
  outboxPrune: vi.fn(),
  setAnnounceCooldown: vi.fn(),
  bumpStatus: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/error-label", () => ({ errorLabel: () => "label" }));
vi.mock("@/lib/announce/store", () => ({
  announceCooldownMs: mocks.announceCooldownMs,
  claimLedgerFieldsAndEnqueue: mocks.claimLedgerFieldsAndEnqueue,
  getAnnounceConfig: mocks.getAnnounceConfig,
  getWebhookDeliveryTarget: mocks.getWebhookDeliveryTarget,
  newOutboxId: mocks.newOutboxId,
  outboxPending: mocks.outboxPending,
  outboxRetryable: mocks.outboxRetryable,
  outboxClaim: mocks.outboxClaim,
  outboxComplete: mocks.outboxComplete,
  outboxRelease: mocks.outboxRelease,
  outboxSkip: mocks.outboxSkip,
  outboxPrune: mocks.outboxPrune,
  setAnnounceCooldown: mocks.setAnnounceCooldown,
  bumpStatus: mocks.bumpStatus,
}));

import { enqueueLedgerAnnouncement, flush, flushRetries, postToDiscord } from "@/lib/announce/sender";
import type { DiscordMessage } from "@/lib/announce/messages";
import { ANNOUNCE_MAX_ATTEMPTS } from "@/lib/announce/keys";

const URL = "https://discord.com/api/webhooks/1/aaaaaaaaaaaaaaaaaaaaaa";
const message: DiscordMessage = { embeds: [{ title: "t" }], allowed_mentions: { parse: [] } };

const configured = (over: Record<string, unknown> = {}) => ({
  webhookConfigured: true,
  firstBlood: true,
  launch: true,
  pause: true,
  milestones: true,
  marks: "",
  webhookUrl: URL,
  webhookGeneration: 0,
  kindEpochs: { "first-blood": 0, launch: 0, pause: 0, resume: 0, milestone: 0 },
  ...over,
});

function entry(kind: string, status = "pending", n = 0, webhookGeneration = 0, kindEpoch = 0) {
  return { kind, payload: message, at: new Date().toISOString(), n, status, webhookGeneration, kindEpoch };
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  // Call history from the previous test must not leak into "was it called"
  // assertions; implementations are re-stated right below.
  vi.clearAllMocks();
  mocks.getAnnounceConfig.mockResolvedValue(configured());
  mocks.getWebhookDeliveryTarget.mockResolvedValue({ url: URL, generation: 0 });
  mocks.announceCooldownMs.mockResolvedValue(0);
  mocks.claimLedgerFieldsAndEnqueue.mockResolvedValue(true);
  mocks.newOutboxId.mockImplementation((kind: string) => `123-1-abcdef12-${kind}`);
  mocks.outboxEnqueue.mockResolvedValue(true);
  mocks.outboxPending.mockResolvedValue([]);
  mocks.outboxRetryable.mockResolvedValue([]);
  mocks.outboxClaim.mockResolvedValue("lease-token");
  mocks.outboxComplete.mockResolvedValue(undefined);
  mocks.outboxRelease.mockResolvedValue(undefined);
  mocks.outboxSkip.mockResolvedValue(undefined);
  mocks.setAnnounceCooldown.mockResolvedValue(undefined);
  mocks.outboxPrune.mockResolvedValue(undefined);
  mocks.bumpStatus.mockResolvedValue(undefined);
  fetchMock = vi.fn(async () => ({ ok: true, status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("enqueueLedgerAnnouncement", () => {
  it("claims the ledger and writes the entry in one store call, then arms the flush", async () => {
    const ok = await enqueueLedgerAnnouncement("milestone", message, "ctf:announce:milestone", ["a", "b"], {
      webhookGeneration: 3,
      kindEpoch: 2,
    });
    expect(ok).toBe(true);
    expect(mocks.claimLedgerFieldsAndEnqueue).toHaveBeenCalledWith(
      "ctf:announce:milestone",
      ["a", "b"],
      3,
      "milestone",
      2,
      expect.any(String),
      message,
    );
    expect(mocks.outboxEnqueue).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(mocks.outboxPending).toHaveBeenCalled();
  });

  it("arms no flush when the atomic claim/enqueue was refused", async () => {
    mocks.claimLedgerFieldsAndEnqueue.mockResolvedValue(false);
    expect(
      await enqueueLedgerAnnouncement("milestone", message, "led", ["a"], { webhookGeneration: 0, kindEpoch: 0 }),
    ).toBe(false);
    expect(mocks.outboxPending).not.toHaveBeenCalled();
  });
});

describe("flush", () => {
  it("leases, packs up to 10 embeds into ONE post, marks sent", async () => {
    mocks.outboxPending.mockResolvedValue([
      { id: "1", entry: entry("first-blood") },
      { id: "2", entry: entry("launch") },
    ]);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [dest, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as { embeds: unknown[]; allowed_mentions: unknown };
    expect(body.embeds).toHaveLength(2);
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(mocks.outboxComplete).toHaveBeenCalledWith("1", "sent", "lease-token");
    expect(mocks.outboxComplete).toHaveBeenCalledWith("2", "sent", "lease-token");
    expect(mocks.outboxClaim).toHaveBeenCalledWith("1", expect.objectContaining({ kind: "first-blood", status: "pending" }));
    expect(mocks.outboxClaim).toHaveBeenCalledWith("2", expect.objectContaining({ kind: "launch", status: "pending" }));
    // The URL is the only thing fetch ever sees as a destination.
    expect(dest).toBe(URL);
    // Delivery is judged from THIS response alone: a 3xx must come back as
    // an opaque redirect response, never followed to somewhere that could
    // be mistaken for Discord's acceptance (or a rejection).
    expect(init.redirect).toBe("manual");
  });

  it("skips an entry whose switch went off and advanced its epoch since enqueue", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(configured({ firstBlood: false }));
    mocks.outboxPending.mockResolvedValue([{ id: "1", entry: entry("first-blood", "pending", 0, 0, -1) }]);
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.outboxSkip).toHaveBeenCalledWith("1", true);
    expect(mocks.outboxComplete).not.toHaveBeenCalled();
  });

  it("leaves a current-epoch entry for the claim when the config snapshot says disabled", async () => {
    // An enable can race this pass's config read. The claim script re-checks
    // the current switch atomically, so a stale false must not skip the entry.
    mocks.getAnnounceConfig.mockResolvedValue(configured({ firstBlood: false }));
    mocks.outboxPending.mockResolvedValue([{ id: "1", entry: entry("first-blood") }]);
    await flush();
    expect(mocks.outboxClaim).toHaveBeenCalledWith("1", expect.objectContaining({ kind: "first-blood" }));
    expect(mocks.outboxSkip).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mocks.outboxComplete).toHaveBeenCalledWith("1", "sent", "lease-token");
  });

  it("leaves an entry with a newer switch epoch pending for a fresh-config pass", async () => {
    // The switch was disabled+re-enabled after this pass read the config, so
    // the entry's epoch is newer than the snapshot. Skipping it would be
    // terminal; it belongs to the next pass.
    mocks.outboxPending.mockResolvedValue([{ id: "1", entry: entry("first-blood", "pending", 0, 0, 1) }]);
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.outboxSkip).not.toHaveBeenCalled();
    expect(mocks.outboxComplete).not.toHaveBeenCalled();
  });

  it("leaves an entry with a newer webhook generation pending, neither skipped nor posted", async () => {
    // A fresh webhook landed after this pass read the generation. The entry
    // belongs to the newer generation, so terminally skipping it would drop a
    // still-valid announcement.
    mocks.getWebhookDeliveryTarget.mockResolvedValue({ url: URL, generation: 1 });
    mocks.outboxPending.mockResolvedValue([{ id: "newer", entry: entry("launch", "pending", 0, 2) }]);
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.outboxClaim).not.toHaveBeenCalled();
    expect(mocks.outboxSkip).not.toHaveBeenCalled();
    expect(mocks.outboxComplete).not.toHaveBeenCalled();
  });

  it("sends an older failed lifecycle edge before a newer pending entry", async () => {
    // A failed pause must not be overtaken by a resume enqueued later, or the
    // channel reports scoring paused after it has already resumed.
    mocks.outboxRetryable.mockResolvedValue([
      { id: "old", entry: { ...entry("pause", "failed", 1), at: new Date(Date.now() - 60_000).toISOString() } },
    ]);
    mocks.outboxPending.mockResolvedValue([{ id: "new", entry: entry("launch") }]);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as { embeds: unknown[] };
    expect(body.embeds).toHaveLength(2);
    expect(mocks.outboxClaim.mock.calls.map((c) => c[0])).toEqual(["old", "new"]);
  });

  it("breaks a same-instant lifecycle tie with the CAS ordinal, not hash order", async () => {
    // A launch-before-pause CAS stamps both entries with one `at`; their
    // ordinal must keep "launch" ahead of "pause" even when HGETALL returns
    // the pause entry first.
    const at = new Date().toISOString();
    mocks.outboxPending.mockResolvedValue([
      { id: "pause-id", entry: { ...entry("pause"), at, ord: 1 } },
      { id: "launch-id", entry: { ...entry("launch"), at, ord: 0 } },
    ]);
    await flush();
    expect(mocks.outboxClaim.mock.calls.map((c) => c[0])).toEqual(["launch-id", "pause-id"]);
  });

  it("marks a failed POST failed and records the status", async () => {
    mocks.outboxPending.mockResolvedValue([{ id: "1", entry: entry("first-blood") }]);
    fetchMock.mockResolvedValue({ ok: false, status: 404 });
    await flush();
    expect(mocks.outboxComplete).toHaveBeenCalledWith("1", "failed", "lease-token");
    // The card shows what Discord answered, not a fixed label.
    expect(mocks.bumpStatus).toHaveBeenCalledWith(
      "first-blood",
      "failed",
      "Discord rejected the webhook (404): the URL is wrong or the webhook was deleted",
    );
  });

  it("leaves the drop count to the completion: the last failed attempt completes failed and bumps no drop itself", async () => {
    mocks.outboxPending.mockResolvedValue([]);
    mocks.outboxRetryable.mockResolvedValue([{ id: "9", entry: entry("first-blood", "failed", ANNOUNCE_MAX_ATTEMPTS - 1) }]);
    fetchMock.mockResolvedValue({ ok: false, status: 404 });
    await flushRetries();
    expect(mocks.outboxComplete).toHaveBeenCalledWith("9", "failed", "lease-token");
    expect(mocks.bumpStatus).toHaveBeenCalledWith("first-blood", "failed", expect.any(String));
    expect(mocks.bumpStatus.mock.calls.every((c) => c.length === 3)).toBe(true);
  });

  it("does nothing at all without a webhook", async () => {
    mocks.getWebhookDeliveryTarget.mockResolvedValue({ url: null, generation: 0 });
    mocks.outboxPending.mockResolvedValue([{ id: "1", entry: entry("first-blood") }]);
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.outboxComplete).not.toHaveBeenCalled();
  });

  it("a failed webhook target read leaves pending entries untouched for a retry", async () => {
    mocks.getWebhookDeliveryTarget.mockRejectedValue(new Error("redis down"));
    mocks.outboxPending.mockResolvedValue([{ id: "1", entry: entry("first-blood") }]);
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.outboxClaim).not.toHaveBeenCalled();
    expect(mocks.outboxComplete).not.toHaveBeenCalled();
  });

  it("a rejected lease claim does not post or complete the entry", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.outboxPending.mockResolvedValue([{ id: "1", entry: entry("first-blood") }]);
    mocks.outboxClaim.mockRejectedValue(new Error("redis down"));
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.outboxComplete).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("re-arms the coalescing timer when a pass is already active, so the skipped flush is not stranded", async () => {
    // First pass is in flight (flushing set); the enqueue timer firing now
    // must not just return — it must arm a LATER pass for the new entry.
    let secondStarted!: () => void;
    let secondMayFinish!: () => void;
    const secondStartedP = new Promise<void>((r) => {
      secondStarted = r;
    });
    const secondGate = new Promise<void>((r) => {
      secondMayFinish = r;
    });
    mocks.outboxPending
      .mockResolvedValueOnce([])
      .mockImplementationOnce(async () => {
        secondStarted();
        await secondGate;
        return [];
      });
    const first = flush(); // sets `flushing` synchronously
    await flush(); // the coalescing timer firing mid-pass
    expect(vi.getTimerCount()).toBe(1); // re-armed, not dropped
    await first;
    expect(mocks.outboxPending).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300); // the re-armed timer starts pass two
    await secondStartedP;
    expect(mocks.outboxPending).toHaveBeenCalledTimes(2);
    secondMayFinish();
    // Let pass two drain before the test ends — a stuck `flushing` would
    // make every later test's flush a no-op.
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  });

  it("skips candidate when atomic claim returns false (e.g. concurrent replica delivered it)", async () => {
    mocks.outboxPending.mockResolvedValue([
      { id: "1", entry: entry("first-blood") },
      { id: "2", entry: entry("launch") },
    ]);
    mocks.outboxClaim.mockImplementation(async (id: string) => (id === "2" ? "token-2" : null));
    await flush();
    expect(mocks.outboxClaim).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(init.body as string) as { embeds: unknown[] };
    expect(body.embeds).toHaveLength(1);
    expect(mocks.outboxComplete).not.toHaveBeenCalledWith("1", expect.anything(), expect.anything());
    expect(mocks.outboxComplete).toHaveBeenCalledWith("2", "sent", "token-2");
  });

  it("claims leases per batch immediately before posting, preserving lease validity across sequential batches", async () => {
    const items = Array.from({ length: 12 }, (_, i) => ({
      id: `id-${i + 1}`,
      entry: entry("first-blood"),
    }));
    mocks.outboxPending.mockResolvedValue(items);

    const callOrder: string[] = [];
    mocks.outboxClaim.mockImplementation(async (id: string) => {
      callOrder.push(`claim:${id}`);
      return `token-${id}`;
    });
    fetchMock.mockImplementation(async () => {
      callOrder.push("fetch");
      return { ok: true, status: 200 };
    });

    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Batch 1 (ids 1..10) claimed before first fetch
    for (let i = 1; i <= 10; i += 1) {
      expect(callOrder.indexOf(`claim:id-${i}`)).toBeLessThan(callOrder.indexOf("fetch"));
    }
    // Batch 2 (ids 11..12) claimed AFTER first fetch, before second fetch
    const firstFetchIndex = callOrder.indexOf("fetch");
    const secondFetchIndex = callOrder.lastIndexOf("fetch");
    expect(callOrder.indexOf("claim:id-11")).toBeGreaterThan(firstFetchIndex);
    expect(callOrder.indexOf("claim:id-11")).toBeLessThan(secondFetchIndex);
    expect(callOrder.indexOf("claim:id-12")).toBeGreaterThan(firstFetchIndex);
    expect(callOrder.indexOf("claim:id-12")).toBeLessThan(secondFetchIndex);
  });

  it("honours a 429 by releasing the batch without spending an attempt and parking the sweeps", async () => {
    mocks.outboxPending.mockResolvedValue([
      { id: "1", entry: entry("first-blood") },
      { id: "2", entry: entry("launch") },
    ]);
    fetchMock.mockResolvedValue({
      ok: false,
      status: 429,
      headers: { get: () => "2" },
    });
    await flush();
    expect(mocks.setAnnounceCooldown).toHaveBeenCalledWith(2_000);
    expect(mocks.outboxRelease).toHaveBeenCalledWith("1", "lease-token");
    expect(mocks.outboxRelease).toHaveBeenCalledWith("2", "lease-token");
    expect(mocks.outboxComplete).not.toHaveBeenCalled();
    expect(mocks.bumpStatus).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not claim or post anything while a cooldown is still active", async () => {
    mocks.announceCooldownMs.mockResolvedValue(5_000);
    mocks.outboxPending.mockResolvedValue([{ id: "1", entry: entry("first-blood") }]);
    await flush();
    await flushRetries();
    expect(mocks.outboxClaim).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("flushRetries", () => {
  it("posts two release waves that both link the board in separate messages (#906)", async () => {
    const wave = (title: string) => ({
      ...entry("release"),
      payload: { embeds: [{ title, url: "https://ctf/flags" }], allowed_mentions: { parse: [] } },
    });
    mocks.getAnnounceConfig.mockResolvedValue(configured({ release: true, kindEpochs: { ...configured().kindEpochs, release: 0 } }));
    mocks.outboxRetryable.mockResolvedValue([
      { id: "w1", entry: { ...wave("wave 1"), status: "failed", n: 1 } },
      { id: "w2", entry: { ...wave("wave 2"), status: "failed", n: 1 } },
    ]);
    await flushRetries();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const titles = fetchMock.mock.calls.map(([, init]) => (JSON.parse((init as RequestInit).body as string) as { embeds: { title: string }[] }).embeds.map((e) => e.title));
    expect(titles).toEqual([["wave 1"], ["wave 2"]]);
  });

  it("splits a flush whose embeds together pass Discord's 6000-character limit (#906)", async () => {
    const big = (title: string) => ({
      ...entry("release"),
      payload: { embeds: [{ title, description: "x".repeat(2_700) }], allowed_mentions: { parse: [] } },
    });
    mocks.getAnnounceConfig.mockResolvedValue(configured({ release: true, kindEpochs: { ...configured().kindEpochs, release: 0 } }));
    mocks.outboxPending.mockResolvedValue([
      { id: "a", entry: big("a") },
      { id: "b", entry: big("b") },
      { id: "c", entry: big("c") },
    ]);
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const id of ["a", "b", "c"]) expect(mocks.outboxComplete).toHaveBeenCalledWith(id, "sent", "lease-token");
  });

  it("re-delivers failed entries with attempts remaining, same lease discipline", async () => {
    mocks.outboxRetryable.mockResolvedValue([{ id: "9", entry: entry("launch", "failed", 1) }]);
    await flushRetries();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mocks.outboxComplete).toHaveBeenCalledWith("9", "sent", "lease-token");
  });

  it("delivers a pending entry stranded by a restart or interrupted flush", async () => {
    // Seeded straight into the outbox, never through an enqueue script, so
    // this process has no local queue id and no coalescing timer to rely on.
    mocks.outboxPending.mockResolvedValue([{ id: "p1", entry: entry("launch", "pending") }]);
    await flushRetries();
    expect(mocks.outboxClaim).toHaveBeenCalledWith("p1", expect.objectContaining({ status: "pending", n: 0 }));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mocks.outboxComplete).toHaveBeenCalledWith("p1", "sent", "lease-token");
  });

  it("skips candidate when the atomic claim returns no lease during retry sweep", async () => {
    mocks.outboxRetryable.mockResolvedValue([{ id: "r1", entry: entry("launch", "failed", 1) }]);
    mocks.outboxClaim.mockResolvedValue(null);
    await flushRetries();
    expect(mocks.outboxClaim).toHaveBeenCalledWith("r1", expect.objectContaining({ status: "failed", n: 1 }));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.outboxComplete).not.toHaveBeenCalled();
  });

  it("delivers an id once even if both sweeps return it", async () => {
    mocks.outboxPending.mockResolvedValue([{ id: "same", entry: entry("launch", "pending") }]);
    mocks.outboxRetryable.mockResolvedValue([{ id: "same", entry: entry("launch", "failed", 1) }]);
    await flushRetries();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mocks.outboxComplete).toHaveBeenCalledTimes(1);
    expect(mocks.outboxComplete).toHaveBeenCalledWith("same", "sent", "lease-token");
  });

  it("a failed webhook target read leaves retryable entries untouched for the next sweep", async () => {
    mocks.getWebhookDeliveryTarget.mockRejectedValue(new Error("redis down"));
    mocks.outboxRetryable.mockResolvedValue([{ id: "9", entry: entry("launch", "failed", 1) }]);
    await flushRetries();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.outboxClaim).not.toHaveBeenCalled();
    expect(mocks.outboxComplete).not.toHaveBeenCalled();
  });

  it("leaves a retryable entry with a newer switch epoch pending", async () => {
    mocks.outboxRetryable.mockResolvedValue([{ id: "9", entry: entry("launch", "failed", 1, 0, 1) }]);
    await flushRetries();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.outboxSkip).not.toHaveBeenCalled();
    expect(mocks.outboxComplete).not.toHaveBeenCalled();
  });

  it("leaves a retryable entry with a newer webhook generation pending, neither skipped nor posted", async () => {
    mocks.getWebhookDeliveryTarget.mockResolvedValue({ url: URL, generation: 1 });
    mocks.outboxRetryable.mockResolvedValue([{ id: "newer", entry: entry("launch", "failed", 1, 2) }]);
    await flushRetries();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.outboxClaim).not.toHaveBeenCalled();
    expect(mocks.outboxSkip).not.toHaveBeenCalled();
    expect(mocks.outboxComplete).not.toHaveBeenCalled();
  });

  it("rejects an entry enqueued from before a switch disable after it is re-enabled", async () => {
    // A producer read firstBlood: true (epoch 0) and enqueued after the
    // disable's cancellation scan. Turning it back on keeps the advanced
    // epoch, so the retained entry must not post.
    mocks.getAnnounceConfig.mockResolvedValue(
      configured({ kindEpochs: { "first-blood": 1, launch: 0, pause: 0, resume: 0, milestone: 0 } }),
    );
    mocks.outboxPending.mockResolvedValue([{ id: "race", entry: entry("first-blood", "pending", 0, 0, 0) }]);
    await flushRetries();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.outboxSkip).toHaveBeenCalledWith("race", true);
    expect(mocks.outboxComplete).not.toHaveBeenCalled();
  });

  it("rejects an entry enqueued from a pre-clear snapshot after the cancellation scan", async () => {
    // A producer read the old config (generation 0) and enqueued after the
    // clear's cancellation scan. The clear advanced the generation, so this
    // entry must not reach the webhook configured afterwards.
    mocks.outboxPending.mockResolvedValue([{ id: "race", entry: entry("launch", "pending", 0, 0) }]);
    mocks.getWebhookDeliveryTarget.mockResolvedValue({ url: URL, generation: 1 });
    await flushRetries();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.outboxSkip).toHaveBeenCalledWith("race", true);
    expect(mocks.outboxComplete).not.toHaveBeenCalled();
  });

  it("a failed generation read in the paired target leaves retryable entries untouched", async () => {
    mocks.getWebhookDeliveryTarget.mockRejectedValue(new Error("invalid webhook generation"));
    mocks.outboxRetryable.mockResolvedValue([{ id: "9", entry: entry("launch", "failed", 1) }]);
    await flushRetries();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.outboxClaim).not.toHaveBeenCalled();
    expect(mocks.outboxSkip).not.toHaveBeenCalled();
    expect(mocks.outboxComplete).not.toHaveBeenCalled();
  });
});


describe("postToDiscord", () => {
  it("parses Retry-After seconds from a 429 header", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 429, headers: { get: () => "1.5" } })));
    expect(await postToDiscord(URL, { embeds: [] })).toEqual({ ok: false, retryAfterMs: 1_500 });
  });

  it("falls back to the JSON retry_after and then to a conservative default", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 429, headers: { get: () => null }, json: async () => ({ retry_after: 3 }) })));
    expect(await postToDiscord(URL, { embeds: [] })).toEqual({ ok: false, retryAfterMs: 3_000 });
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 429 })));
    expect(await postToDiscord(URL, { embeds: [] })).toEqual({ ok: false, retryAfterMs: 1_000 });
  });

  it("never returns a non-finite retry from an unparseable Retry-After header", async () => {
    // `Number("junk") * 1000` is NaN: without the finite guard the caller
    // would park its sweeps for NaN ms (immediate retry, a hot loop).
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 429, headers: { get: () => "junk" }, json: async () => ({}) })),
    );
    expect(await postToDiscord(URL, { embeds: [] })).toEqual({ ok: false, retryAfterMs: 1_000 });
  });
});

describe("milestone expiry", () => {
  it("passes a milestone's expiry through to the ledger enqueue", async () => {
    await enqueueLedgerAnnouncement("milestone", message, "ctf:announce:milestone", ["f"], {
      webhookGeneration: 0,
      kindEpoch: 0,
      expiresAt: 5_000,
    });
    expect(mocks.claimLedgerFieldsAndEnqueue).toHaveBeenCalledWith(
      "ctf:announce:milestone",
      ["f"],
      0,
      "milestone",
      0,
      "123-1-abcdef12-milestone",
      message,
      5_000,
    );
  });

  it("flush skips a milestone that reaches delivery after the close instead of posting it", async () => {
    vi.setSystemTime(10_000);
    mocks.outboxPending.mockResolvedValue([{ id: "m", entry: { ...entry("milestone"), expiresAt: 10_000 } }]);
    await flush();
    expect(mocks.outboxSkip).toHaveBeenCalledWith("m", true);
    expect(mocks.outboxClaim).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the retry sweep skips a milestone whose backoff carried it past the close", async () => {
    vi.setSystemTime(10_000);
    mocks.outboxRetryable.mockResolvedValue([{ id: "m", entry: { ...entry("milestone", "failed", 1), expiresAt: 9_000 } }]);
    await flushRetries();
    expect(mocks.outboxSkip).toHaveBeenCalledWith("m", true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("re-checks expiry after the claim, so a slow claim cannot carry a milestone past the close", async () => {
    vi.setSystemTime(9_000);
    mocks.outboxPending.mockResolvedValue([
      { id: "m", entry: { ...entry("milestone"), expiresAt: 10_000 } },
      { id: "f", entry: entry("first-blood") },
    ]);
    mocks.outboxClaim.mockImplementation(async () => {
      vi.setSystemTime(10_000);
      return "lease-token";
    });
    await flush();
    expect(mocks.outboxSkip).toHaveBeenCalledWith("m");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.embeds).toHaveLength(1);
    expect(mocks.outboxComplete).not.toHaveBeenCalledWith("m", expect.anything(), expect.anything());
  });

  it("reads the clock again after a skip, so a slow skip cannot let a later milestone through", async () => {
    vi.setSystemTime(9_500);
    mocks.outboxPending.mockResolvedValue([
      { id: "a", entry: { ...entry("milestone"), expiresAt: 9_600 } },
      { id: "b", entry: { ...entry("milestone"), expiresAt: 10_000 } },
    ]);
    mocks.outboxClaim.mockImplementation(async () => {
      vi.setSystemTime(9_700);
      return "lease-token";
    });
    mocks.outboxSkip.mockImplementation(async () => {
      vi.setSystemTime(10_500);
    });
    await flush();
    expect(mocks.outboxSkip).toHaveBeenCalledWith("a");
    expect(mocks.outboxSkip).toHaveBeenCalledWith("b");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the retry sweep re-checks expiry after the claim too", async () => {
    vi.setSystemTime(9_000);
    mocks.outboxRetryable.mockResolvedValue([{ id: "m", entry: { ...entry("milestone", "failed", 1), expiresAt: 10_000 } }]);
    mocks.outboxClaim.mockImplementation(async () => {
      vi.setSystemTime(10_000);
      return "lease-token";
    });
    await flushRetries();
    expect(mocks.outboxSkip).toHaveBeenCalledWith("m");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a milestone still inside its window posts", async () => {
    vi.setSystemTime(9_999);
    mocks.outboxPending.mockResolvedValue([{ id: "m", entry: { ...entry("milestone"), expiresAt: 10_000 } }]);
    await flush();
    expect(mocks.outboxSkip).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
