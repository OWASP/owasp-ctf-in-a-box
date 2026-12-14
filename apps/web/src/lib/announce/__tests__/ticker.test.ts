// The observation loop (#590): the opt-in gate first (one config read
// for an unconfigured or all-off box, which also reports the idle/backoff
// cadence), then the lifecycle CAS announcing
// exactly the edges this replica won, and the mark claims posting a single
// time check. Store and sender mocked; the schedule-window and detect logic
// they exercise is real.

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getAnnounceConfig: vi.fn(),
  getAdminSettings: vi.fn(),
  newOutboxId: vi.fn(),
  readStatePack: vi.fn(),
  stateCompareSet: vi.fn(),
  outboxPrune: vi.fn(),
  enqueueLedgerAnnouncement: vi.fn(),
  flushRetries: vi.fn(),
  readReleaseGate: vi.fn(),
  readReleaseClaims: vi.fn(),
  seedReleaseClaims: vi.fn(),
  writeReleaseNext: vi.fn(),
  readChallengeRecords: vi.fn(),
  listStories: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/error-label", () => ({ errorLabel: () => "label" }));
vi.mock("@/lib/admin-store", () => ({ getAdminSettings: mocks.getAdminSettings }));
vi.mock("@/lib/announce/store", () => ({
  getAnnounceConfig: mocks.getAnnounceConfig,
  newOutboxId: mocks.newOutboxId,
  readStatePackWithRev: async () => ({ pack: await mocks.readStatePack(), rev: 0 }),
  stateCompareSet: mocks.stateCompareSet,
  readReleaseGate: mocks.readReleaseGate,
  readReleaseClaims: mocks.readReleaseClaims,
  seedReleaseClaims: mocks.seedReleaseClaims,
  writeReleaseNext: mocks.writeReleaseNext,
  outboxPrune: mocks.outboxPrune,
}));
vi.mock("@/lib/classic-store", () => ({
  readChallengeRecords: mocks.readChallengeRecords,
  listStories: mocks.listStories,
}));
vi.mock("@/lib/announce/sender", () => ({
  enqueueLedgerAnnouncement: mocks.enqueueLedgerAnnouncement,
  flushRetries: mocks.flushRetries,
}));

import { isLifecyclePassEnabled, runAnnounceTick } from "@/lib/announce/ticker";
import { encodeReleaseNext, releaseField } from "@/lib/announce/detect";

const T0 = Date.parse("2026-10-14T12:00:00Z");

const captured = { webhookGeneration: 0, kindEpoch: 0 };

const config = (over: Record<string, unknown> = {}) => ({
  webhookConfigured: true,
  firstBlood: false,
  launch: false,
  pause: false,
  milestones: false,
  release: false,
  close: false,
  marks: "",
  webhookUrl: "https://discord.com/api/webhooks/1/aaaaaaaaaaaaaaaaaaaaaa",
  webhookGeneration: 0,
  kindEpochs: { "first-blood": 0, launch: 0, pause: 0, resume: 0, milestone: 0, release: 0, close: 0 },
  ...over,
});

/** The outbox entries handed to the atomic lifecycle CAS. */
const lifecycleEntries = () =>
  (mocks.stateCompareSet.mock.calls.at(-1)?.[3] ?? []) as {
    kind: string;
    payload: { embeds: { title?: string }[] };
    webhookGeneration: number;
    kindEpoch: number;
  }[];

const settings = (over: Record<string, unknown> = {}) => ({
  paused: false,
  scoringStartsAt: "2026-10-14T11:00:00Z",
  scoringEndsAt: null,
  eventIdentity: { eventName: "Test Event", eventTimeZone: "UTC" },
  ...over,
});

/** Asserts the tick did nothing past the config read — the efficiency
 *  contract for a box that never opted in. */
function expectConfigReadOnly() {
  expect(mocks.getAdminSettings).not.toHaveBeenCalled();
  expect(mocks.stateCompareSet).not.toHaveBeenCalled();
  expect(mocks.outboxPrune).not.toHaveBeenCalled();
  expect(mocks.flushRetries).not.toHaveBeenCalled();
  expect(mocks.enqueueLedgerAnnouncement).not.toHaveBeenCalled();
  expect(mocks.readReleaseGate).not.toHaveBeenCalled();
  expect(mocks.readChallengeRecords).not.toHaveBeenCalled();
}

beforeEach(() => {
  for (const fn of Object.values(mocks)) fn.mockReset();
  mocks.getAnnounceConfig.mockResolvedValue(config());
  mocks.getAdminSettings.mockResolvedValue(settings());
  mocks.newOutboxId.mockImplementation((kind: string) => `id-${kind}`);
  mocks.readStatePack.mockResolvedValue(null);
  mocks.stateCompareSet.mockResolvedValue({ code: 2, seq: 1, prev: "" });
  mocks.outboxPrune.mockResolvedValue(undefined);
  mocks.enqueueLedgerAnnouncement.mockResolvedValue(true);
  mocks.flushRetries.mockResolvedValue(undefined);
});

describe("tick gating", () => {
  it("an unconfigured box does nothing beyond the ONE config read", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(config({ webhookConfigured: false, launch: true, firstBlood: true }));
    await runAnnounceTick(T0);
    expectConfigReadOnly();
  });

  it("a configured box with every switch off does nothing beyond the config read", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: false, pause: false, firstBlood: false, milestones: false }));
    await runAnnounceTick(T0);
    expectConfigReadOnly();
  });

  it("the config is re-read every tick, so an /admin change applies on the next pass", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: false }));
    await runAnnounceTick(T0);
    expect(mocks.stateCompareSet).not.toHaveBeenCalled();

    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: true }));
    await runAnnounceTick(T0 + 30_000);
    expect(mocks.getAnnounceConfig).toHaveBeenCalledTimes(2);
    expect(mocks.stateCompareSet).toHaveBeenCalled();
  });
});

describe("lifecycle tick", () => {
  it("seeds the first observation silently (CAS code 2) and announces nothing", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: true }));
    await runAnnounceTick(T0);
    expect(mocks.stateCompareSet).toHaveBeenCalledWith("ctf:announce:lifecycle", "", "v2|L1P0C0A0", expect.any(Array), 0);
    expect(lifecycleEntries()).toEqual([]);
  });

  it("when lifecycle state was deleted on re-enable, seeds silently rather than announcing stale launch history", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: true }));
    mocks.readStatePack.mockResolvedValue(null);
    mocks.stateCompareSet.mockResolvedValue({ code: 2, seq: 1, prev: "" });

    await runAnnounceTick(T0);

    expect(mocks.stateCompareSet).toHaveBeenCalledWith("ctf:announce:lifecycle", "", "v2|L1P0C0A0", expect.any(Array), 0);
    expect(lifecycleEntries()).toEqual([]);
  });

  it("announces nothing when the lifecycle CAS is lost (code 0)", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: true }));
    mocks.readStatePack.mockResolvedValue("v2|L0P0C0A0");
    mocks.stateCompareSet.mockResolvedValue({ code: 0, seq: 0, prev: "v2|L0P0C0A0" });

    await runAnnounceTick(T0);

    expect(mocks.stateCompareSet).toHaveBeenCalledWith("ctf:announce:lifecycle", "v2|L0P0C0A0", "v2|L1P0C0A0", expect.any(Array), 0);
  });

  it("seeds silently and announces nothing when stored lifecycle state is unrecognized", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: true }));
    mocks.readStatePack.mockResolvedValue("corrupted-unrecognized-state");
    mocks.stateCompareSet.mockResolvedValue({ code: 1, seq: 2, prev: "corrupted-unrecognized-state" });

    await runAnnounceTick(T0);

    expect(mocks.stateCompareSet).toHaveBeenCalled();
    expect(lifecycleEntries()).toEqual([]);
  });

  it("announces a won pause edge exactly once", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(config({ pause: true }));
    // The observation is a LIVE event under a manual pause; the stored pack
    // is the un-paused one this replica last saw, so the CAS is ours to win.
    mocks.getAdminSettings.mockResolvedValue(settings({ paused: true }));
    mocks.readStatePack.mockResolvedValue("v2|L1P0C0A0");
    mocks.stateCompareSet.mockResolvedValue({ code: 1, seq: 2, prev: "v2|L1P0C0A0" });
    await runAnnounceTick(T0);
    expect(lifecycleEntries()).toEqual([
      expect.objectContaining({
        kind: "pause",
        payload: expect.objectContaining({ embeds: [expect.objectContaining({ title: "Scoring is paused" })] }),
        ...captured,
      }),
    ]);
  });

  it("stores the announced pause bit and announces the pause once", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(config({ pause: true }));
    mocks.getAdminSettings.mockResolvedValue(settings({ paused: true }));
    mocks.readStatePack.mockResolvedValue("v2|L1P0C0A0");
    mocks.stateCompareSet.mockResolvedValue({ code: 1, seq: 2, prev: "v2|L1P0C0A0" });
    await runAnnounceTick(T0);
    expect(mocks.stateCompareSet).toHaveBeenCalledWith("ctf:announce:lifecycle", "v2|L1P0C0A0", "v2|L1P1C0A1", expect.any(Array), 0);
    expect(lifecycleEntries()).toEqual([
      expect.objectContaining({
        kind: "pause",
        payload: expect.objectContaining({ embeds: [expect.objectContaining({ title: "Scoring is paused" })] }),
        ...captured,
      }),
    ]);
  });

  it("uses the stored announced bit to announce the resume", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(config({ pause: true }));
    mocks.getAdminSettings.mockResolvedValue(settings({ paused: false }));
    mocks.readStatePack.mockResolvedValue("v2|L1P1C0A1");
    mocks.stateCompareSet.mockResolvedValue({ code: 1, seq: 2, prev: "v2|L1P1C0A1" });
    await runAnnounceTick(T0);
    expect(mocks.stateCompareSet).toHaveBeenCalledWith("ctf:announce:lifecycle", "v2|L1P1C0A1", "v2|L1P0C0A0", expect.any(Array), 0);
    expect(lifecycleEntries()).toHaveLength(1);
    expect(lifecycleEntries()).toEqual([
      expect.objectContaining({
        kind: "resume",
        payload: expect.objectContaining({ embeds: [expect.objectContaining({ title: "Scoring resumed" })] }),
        ...captured,
      }),
    ]);
  });

  it("captures the lifecycle pack before settings so a concurrent update fails the stale CAS", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: true }));
    mocks.readStatePack.mockResolvedValue("v2|L0P0C0A0");
    mocks.stateCompareSet.mockResolvedValue({ code: 0, seq: 0, prev: "v2|L1P0C0A0" });

    let releaseSettings: (() => void) | undefined;
    mocks.getAdminSettings.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseSettings = () => resolve(settings({ scoringStartsAt: "2026-10-14T11:00:00Z" }));
        }),
    );

    const tick = runAnnounceTick(T0);
    // The pack is read first: a concurrent lifecycle observer can now move
    // the stored state while this tick waits on settings.
    await vi.waitFor(() => {
      expect(mocks.readStatePack).toHaveBeenCalledTimes(1);
      expect(mocks.getAdminSettings).toHaveBeenCalledTimes(1);
    });
    expect(mocks.readStatePack.mock.invocationCallOrder[0]).toBeLessThan(mocks.getAdminSettings.mock.invocationCallOrder[0]);
    releaseSettings?.();
    await tick;

    // The CAS uses the pre-settings pack, so the concurrent update makes it
    // lose instead of being overwritten by this tick's stale derivation.
    expect(mocks.stateCompareSet).toHaveBeenCalledWith("ctf:announce:lifecycle", "v2|L0P0C0A0", "v2|L1P0C0A0", expect.any(Array), 0);
  });

  it("samples the observation time after its reads so a stalled pre-launch replica cannot overwrite a newer launch", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(T0 - 60_000));
      let releaseConfig: (() => void) | undefined;
      mocks.getAnnounceConfig.mockImplementation(
        () =>
          new Promise((resolve) => {
            releaseConfig = () => resolve(config({ launch: true }));
          }),
      );
      // Replica B already announced the launch while this tick was stalled in
      // its config read.
      mocks.readStatePack.mockResolvedValue("v2|L1P0C0A0");
      mocks.getAdminSettings.mockResolvedValue(settings());

      const tick = runAnnounceTick();
      expect(mocks.getAnnounceConfig).toHaveBeenCalledTimes(1);
      vi.setSystemTime(new Date(T0 + 30_000));
      releaseConfig?.();
      await tick;

      // The default time is sampled after the reads, so the derivation matches
      // the captured L1 pack: no stale L0 write, no replayed launch.
      expect(mocks.stateCompareSet).not.toHaveBeenCalled();
      expect(lifecycleEntries()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rides a disabled launch edge on the CAS, so an enable during the settings read cannot consume it", async () => {
    // The tick captures launch=off; launch happens while it waits on settings
    // and an admin enables the switch in that gap. The launch edge must still
    // ride the CAS (captured off) so the script can reject the stale
    // observation — filtering it out would store L1 silently and the nudged
    // tick would see no edge to announce.
    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: false, pause: true }));
    mocks.getAdminSettings.mockResolvedValue(settings({ scoringStartsAt: "2026-10-14T11:00:00Z" }));
    mocks.readStatePack.mockResolvedValue("v2|L0P0C0A0");
    mocks.stateCompareSet.mockResolvedValue({ code: 0, seq: 0, prev: "v2|L0P0C0A0" });
    await runAnnounceTick(T0);
    expect(mocks.stateCompareSet).toHaveBeenCalledWith(
      "ctf:announce:lifecycle",
      "v2|L0P0C0A0",
      "v2|L1P0C0A0",
      [expect.objectContaining({ kind: "launch", enabled: false })],
      0,
    );
    expect(lifecycleEntries()).toEqual([expect.objectContaining({ kind: "launch", enabled: false })]);

    // Fresh configuration with launch on: the next tick wins and announces.
    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: true, pause: true }));
    mocks.stateCompareSet.mockResolvedValue({ code: 1, seq: 2, prev: "v2|L0P0C0A0" });
    await runAnnounceTick(T0 + 30_000);
    expect(mocks.stateCompareSet).toHaveBeenCalledWith(
      "ctf:announce:lifecycle",
      "v2|L0P0C0A0",
      "v2|L1P0C0A0",
      [expect.objectContaining({ kind: "launch", enabled: true })],
      0,
    );
    expect(lifecycleEntries()).toEqual([expect.objectContaining({ kind: "launch", enabled: true })]);
  });

  it("stamps a lifecycle edge with the generation and epoch captured by the tick", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(
      config({ launch: true, webhookGeneration: 4, kindEpochs: { "first-blood": 0, launch: 2, pause: 0, resume: 0, milestone: 0 } }),
    );
    mocks.readStatePack.mockResolvedValue("v2|L0P0C0A0");
    mocks.stateCompareSet.mockResolvedValue({ code: 1, seq: 2, prev: "v2|L0P0C0A0" });
    await runAnnounceTick(T0);
    expect(lifecycleEntries()).toEqual([
      expect.objectContaining({ kind: "launch", webhookGeneration: 4, kindEpoch: 2 }),
    ]);
  });

  it("announces the launch edge when this replica wins it", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: true }));
    mocks.readStatePack.mockResolvedValue("v2|L0P0C0A0");
    mocks.stateCompareSet.mockResolvedValue({ code: 1, seq: 2, prev: "v2|L0P0C0A0" });
    await runAnnounceTick(T0);
    expect(lifecycleEntries()).toEqual([
      expect.objectContaining({
        kind: "launch",
        payload: expect.objectContaining({ embeds: [expect.objectContaining({ title: "The event is live!" })] }),
        ...captured,
      }),
    ]);
  });

  it("an opt-in shortly before launch seeds pre-launch, so the launch edge still fires", async () => {
    // The box is idle and has never observed its lifecycle (the state key is
    // absent) while announcements are off.
    mocks.getAnnounceConfig.mockResolvedValue(config({ webhookConfigured: false, launch: true }));
    expect(await runAnnounceTick(T0 - 120_000)).toBe("idle");
    expect(mocks.stateCompareSet).not.toHaveBeenCalled();

    // Enabling the webhook/launch switch nudges an immediate pass. It runs
    // BEFORE the start, so it seeds the pre-launch baseline instead of a
    // first observation of an already-launched event (which seeds silently).
    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: true }));
    mocks.getAdminSettings.mockResolvedValue(settings({ scoringStartsAt: "2026-10-14T12:00:00Z" }));
    mocks.stateCompareSet.mockResolvedValue({ code: 2, seq: 1, prev: "" });
    expect(await runAnnounceTick(T0 - 60_000)).toBe("active");
    expect(mocks.stateCompareSet).toHaveBeenCalledWith("ctf:announce:lifecycle", "", "v2|L0P0C0A0", expect.any(Array), 0);
    expect(lifecycleEntries()).toEqual([]);

    // At launch the next tick sees L0 → L1 and announces it.
    mocks.readStatePack.mockResolvedValue("v2|L0P0C0A0");
    mocks.stateCompareSet.mockResolvedValue({ code: 1, seq: 2, prev: "v2|L0P0C0A0" });
    await runAnnounceTick(T0 + 30_000);
    expect(lifecycleEntries()).toEqual([
      expect.objectContaining({
        kind: "launch",
        payload: expect.objectContaining({ embeds: [expect.objectContaining({ title: "The event is live!" })] }),
        ...captured,
      }),
    ]);
  });

  it("the window closing advances the state and is a close, never a pause at the end", async () => {
    // The stored pack is the live, unpaused one; the window end has since
    // passed. The snapshot flips to closed — announcing "paused … until it
    // resumes" here would promise a resume that can never come. The close
    // edge rides the CAS disabled, because its own switch is off.
    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: true, pause: true }));
    mocks.getAdminSettings.mockResolvedValue(settings({ scoringEndsAt: "2026-10-14T11:30:00Z" }));
    mocks.readStatePack.mockResolvedValue("v2|L1P0C0A0");
    mocks.stateCompareSet.mockResolvedValue({ code: 1, seq: 2, prev: "v2|L1P0C0A0" });
    await runAnnounceTick(T0);
    expect(mocks.stateCompareSet).toHaveBeenCalledWith("ctf:announce:lifecycle", "v2|L1P0C0A0", "v2|L1P0C1A0", expect.any(Array), 0);
    expect(lifecycleEntries().map((e) => [e.kind, (e as { enabled?: boolean }).enabled])).toEqual([["close", false]]);
  });

  it("does not replay a launch that happened while the webhook was cleared, and keeps an owed resume", async () => {
    // The webhook was cleared before launch, so the lifecycle pass froze at
    // the pre-clear pack. Setting it again reconciles the observation to the
    // current (launched and closed) state, carrying the announced pause bit.
    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: true, pause: true }));
    mocks.getAdminSettings.mockResolvedValue(
      settings({ scoringStartsAt: "2026-10-14T11:00:00Z", scoringEndsAt: "2026-10-14T11:30:00Z" }),
    );
    mocks.readStatePack.mockResolvedValue("v2|L1P0C1A1");
    await runAnnounceTick(T0);
    // Already at the reconciled state: no CAS, so no stale launch post.
    expect(mocks.stateCompareSet).not.toHaveBeenCalled();
    expect(lifecycleEntries()).toEqual([]);

    // Extend the window and unfreeze: the pause announced before the clear
    // still owes its resume.
    mocks.getAdminSettings.mockResolvedValue(
      settings({ scoringStartsAt: "2026-10-14T11:00:00Z", scoringEndsAt: "2026-10-14T13:00:00Z" }),
    );
    mocks.stateCompareSet.mockResolvedValue({ code: 1, seq: 3, prev: "v2|L1P0C1A1" });
    await runAnnounceTick(T0 + 30_000);
    expect(mocks.stateCompareSet).toHaveBeenCalledWith("ctf:announce:lifecycle", "v2|L1P0C1A1", "v2|L1P0C0A0", expect.any(Array), 0);
    expect(lifecycleEntries()).toHaveLength(1);
    expect(lifecycleEntries()).toEqual([
      expect.objectContaining({
        kind: "resume",
        payload: expect.objectContaining({ embeds: [expect.objectContaining({ title: "Scoring resumed" })] }),
        ...captured,
      }),
    ]);
  });

  it("advances the state but posts nothing when the edge's switch is off", async () => {
    // launch on (the pass runs), pause off: the observed pause edge is a
    // real transition this replica must record, but it must not post.
    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: true, pause: false }));
    mocks.getAdminSettings.mockResolvedValue(settings({ paused: true }));
    mocks.readStatePack.mockResolvedValue("v2|L1P0C0A0");
    mocks.stateCompareSet.mockResolvedValue({ code: 1, seq: 2, prev: "v2|L1P0C0A0" });
    await runAnnounceTick(T0);
    expect(mocks.stateCompareSet).toHaveBeenCalled();
    expect(lifecycleEntries()).toEqual([
      expect.objectContaining({ kind: "pause", enabled: false, ...captured }),
    ]);
  });

  it("does not store an announced pause the disabled switch never posted", async () => {
    // Launch on, pause off: the live freeze is recorded but never announced,
    // so it must not leave an `announced` bit that later owes a lone resume.
    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: true, pause: false }));
    mocks.getAdminSettings.mockResolvedValue(settings({ paused: true }));
    mocks.readStatePack.mockResolvedValue("v2|L1P0C0A0");
    mocks.stateCompareSet.mockResolvedValue({ code: 1, seq: 2, prev: "v2|L1P0C0A0" });
    await runAnnounceTick(T0);
    expect(mocks.stateCompareSet).toHaveBeenCalledWith("ctf:announce:lifecycle", "v2|L1P0C0A0", "v2|L1P1C0A0", expect.any(Array), 0);
    expect(lifecycleEntries()).toEqual([
      expect.objectContaining({ kind: "pause", enabled: false, ...captured }),
    ]);

    // Enabling pause announcements during the same freeze does not turn the
    // old, unheard hold into an announced one.
    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: true, pause: true }));
    mocks.readStatePack.mockResolvedValue("v2|L1P1C0A0");
    await runAnnounceTick(T0 + 30_000);
    expect(mocks.stateCompareSet).toHaveBeenCalledTimes(1);
    expect(lifecycleEntries()).toEqual([
      expect.objectContaining({ kind: "pause", enabled: false, ...captured }),
    ]);

    // Unfreezing posts nothing: no pause was ever announced, so no resume is owed.
    mocks.getAdminSettings.mockResolvedValue(settings({ paused: false }));
    mocks.readStatePack.mockResolvedValue("v2|L1P1C0A0");
    mocks.stateCompareSet.mockResolvedValue({ code: 1, seq: 3, prev: "v2|L1P1C0A0" });
    await runAnnounceTick(T0 + 60_000);
    expect(mocks.stateCompareSet).toHaveBeenCalledWith("ctf:announce:lifecycle", "v2|L1P1C0A0", "v2|L1P0C0A0", expect.any(Array), 0);
    expect(lifecycleEntries()).toEqual([]);
  });

  it("freezes the lifecycle state while launch and pause are both off", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(config({ firstBlood: true }));
    await runAnnounceTick(T0);
    expect(mocks.stateCompareSet).not.toHaveBeenCalled();
  });

  it("fails closed when settings read fails: announces no lifecycle or milestone, but sweeps outbox", async () => {
    // Control: valid settings with scoring open, a 12:20 UTC close, and a 30m mark at T0 (12:00 UTC) enqueues the milestone.
    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: true, milestones: true, marks: "30m" }));
    mocks.getAdminSettings.mockResolvedValue(settings({ scoringEndsAt: "2026-10-14T12:20:00Z" }));
    await runAnnounceTick(T0);
    expect(mocks.enqueueLedgerAnnouncement).toHaveBeenCalledTimes(1);

    // Rejection case: with the exact same config, a settings failure posts no milestone or lifecycle.
    mocks.enqueueLedgerAnnouncement.mockClear();
    mocks.stateCompareSet.mockClear();
    mocks.outboxPrune.mockClear();
    mocks.flushRetries.mockClear();
    mocks.getAdminSettings.mockReset().mockRejectedValue(new Error("settings unavailable"));

    await runAnnounceTick(T0);

    expect(mocks.getAdminSettings).toHaveBeenCalled();
    expect(mocks.stateCompareSet).not.toHaveBeenCalled();
    expect(mocks.enqueueLedgerAnnouncement).not.toHaveBeenCalled();
    expect(mocks.outboxPrune).toHaveBeenCalled();
    expect(mocks.flushRetries).toHaveBeenCalled();
  });
});

describe("milestones tick", () => {
  it("claims a crossed mark and posts the time check", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(config({ milestones: true, marks: "30m" }));
    mocks.getAdminSettings.mockResolvedValue(settings({ scoringEndsAt: "2026-10-14T12:20:00Z" }));
    await runAnnounceTick(T0);
    expect(mocks.enqueueLedgerAnnouncement).toHaveBeenCalledTimes(1);
    expect(mocks.enqueueLedgerAnnouncement).toHaveBeenCalledWith(
      "milestone",
      expect.anything(),
      "ctf:announce:milestone",
      [expect.stringContaining("1800000")],
      { ...captured, expiresAt: Date.parse("2026-10-14T12:20:00Z") },
    );
  });

  it("stamps a milestone with the generation and epoch captured by the tick", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(
      config({
        milestones: true,
        marks: "30m",
        webhookGeneration: 5,
        kindEpochs: { "first-blood": 0, launch: 0, pause: 0, resume: 0, milestone: 3 },
      }),
    );
    mocks.getAdminSettings.mockResolvedValue(settings({ scoringEndsAt: "2026-10-14T12:20:00Z" }));
    await runAnnounceTick(T0);
    expect(mocks.enqueueLedgerAnnouncement).toHaveBeenCalledWith(
      "milestone",
      expect.anything(),
      "ctf:announce:milestone",
      [expect.any(String)],
      { webhookGeneration: 5, kindEpoch: 3, expiresAt: Date.parse("2026-10-14T12:20:00Z") },
    );
  });

  it("posts ONE time check when several marks are crossed at once (no burst)", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(config({ milestones: true, marks: "2h, 1h, 30m" }));
    // 20 minutes left: every one of the three marks has been crossed.
    mocks.getAdminSettings.mockResolvedValue(settings({ scoringEndsAt: "2026-10-14T12:20:00Z" }));
    await runAnnounceTick(T0);
    expect(mocks.enqueueLedgerAnnouncement).toHaveBeenCalledTimes(1);
    const claimed = mocks.enqueueLedgerAnnouncement.mock.calls[0][3] as string[];
    expect(claimed).toHaveLength(3);
  });

  it("claims nothing before launch — a close time with no start must never announce", async () => {
    // Not launched (ADR 59: no scoringStartsAt), close time set and a mark
    // already crossed. The channel must not get "Time remaining" for an
    // event that never opened.
    mocks.getAnnounceConfig.mockResolvedValue(config({ milestones: true, marks: "30m" }));
    mocks.getAdminSettings.mockResolvedValue(settings({ scoringStartsAt: null, scoringEndsAt: "2026-10-14T12:20:00Z" }));
    await runAnnounceTick(T0);
    expect(mocks.enqueueLedgerAnnouncement).not.toHaveBeenCalled();
    expect(lifecycleEntries()).toEqual([]);
  });

  it("claims nothing while scoring is manually paused", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(config({ milestones: true, marks: "30m" }));
    mocks.getAdminSettings.mockResolvedValue(settings({ paused: true, scoringEndsAt: "2026-10-14T12:20:00Z" }));
    await runAnnounceTick(T0);
    expect(mocks.enqueueLedgerAnnouncement).not.toHaveBeenCalled();
    expect(lifecycleEntries()).toEqual([]);
  });

  it("claims nothing while the switch is off — and a first-blood-only box never even reads settings", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(config({ firstBlood: true, milestones: false, marks: "30m" }));
    mocks.getAdminSettings.mockResolvedValue(settings({ scoringEndsAt: "2026-10-14T12:20:00Z" }));
    await runAnnounceTick(T0);
    // Settings exist only for the lifecycle/marks passes; a box running on
    // first blood alone keeps its per-tick reads to config + outbox sweeps.
    expect(mocks.getAdminSettings).not.toHaveBeenCalled();
    expect(mocks.enqueueLedgerAnnouncement).not.toHaveBeenCalled();
    expect(lifecycleEntries()).toEqual([]);
  });

  it("after a master reset (announce state wiped, webhook kept) a tick announces nothing", async () => {
    // The reset wipes ctf:announce:* (no pack, no claims) while the webhook
    // and switches survive — the fresh run must start SILENT, with no
    // challenge-shaped post of any kind replayed into the channel.
    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: true, firstBlood: true, pause: true, milestones: true, marks: "30m" }));
    mocks.getAdminSettings.mockResolvedValue(settings({ scoringStartsAt: null, paused: true }));
    mocks.readStatePack.mockResolvedValue(null);
    mocks.stateCompareSet.mockResolvedValue({ code: 2, seq: 1, prev: "" });
    await runAnnounceTick(T0);
    expect(mocks.stateCompareSet).toHaveBeenCalledWith("ctf:announce:lifecycle", "", "v2|L0P1C0A0", expect.any(Array), 0);
    expect(lifecycleEntries()).toEqual([]);
    expect(mocks.enqueueLedgerAnnouncement).not.toHaveBeenCalled();
  });
});

describe("tick cadence", () => {
  it("an unconfigured or all-off box reports the idle (backoff) cadence", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(config({ webhookConfigured: false, launch: true }));
    expect(await runAnnounceTick(T0)).toBe("idle");
    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: false, pause: false, firstBlood: false, milestones: false }));
    expect(await runAnnounceTick(T0)).toBe("idle");
  });

  it("an armed box reports the active cadence", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: true }));
    expect(await runAnnounceTick(T0)).toBe("active");
  });

  it("a FAILED config read reports 'unknown' — a blip must not back off a configured box", async () => {
    mocks.getAnnounceConfig.mockRejectedValue(new Error("redis down"));
    expect(await runAnnounceTick(T0)).toBe("unknown");
    expectConfigReadOnly();
  });
});

describe("boot cadence", () => {
  it("a failed first config read retries on the active interval, not the five-minute backoff", async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const previousUrl = process.env.UPSTASH_REDIS_REST_URL;
    const previousToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.UPSTASH_REDIS_REST_URL = "https://example.upstash.io";
    process.env.UPSTASH_REDIS_REST_TOKEN = "token";
    try {
      delete (globalThis as Record<string, unknown>).__ctfAnnounceTicker;
      mocks.getAnnounceConfig.mockRejectedValue(new Error("redis down"));
      const ticker = await import("@/lib/announce/ticker");
      ticker.startAnnounceTicker();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(mocks.getAnnounceConfig).toHaveBeenCalledTimes(1);
      // The failed read must not push the retry out to the idle backoff.
      await vi.advanceTimersByTimeAsync(ticker.ANNOUNCE_TICK_MS);
      expect(mocks.getAnnounceConfig).toHaveBeenCalledTimes(2);
    } finally {
      vi.clearAllTimers();
      delete (globalThis as Record<string, unknown>).__ctfAnnounceTicker;
      vi.useRealTimers();
      if (previousUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
      else process.env.UPSTASH_REDIS_REST_URL = previousUrl;
      if (previousToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
      else process.env.UPSTASH_REDIS_REST_TOKEN = previousToken;
    }
  });
});

describe("isLifecyclePassEnabled", () => {
  it("is true if launch or pause is on, false when both are off", () => {
    expect(isLifecyclePassEnabled({ launch: true, pause: false })).toBe(true);
    expect(isLifecyclePassEnabled({ launch: false, pause: true })).toBe(true);
    expect(isLifecyclePassEnabled({ launch: true, pause: true })).toBe(true);
    expect(isLifecyclePassEnabled({ launch: false, pause: false })).toBe(false);
    expect(isLifecyclePassEnabled({})).toBe(false);
  });
});

// --- scheduled releases (#906) ----------------------------------------------

/** The release ledger and seeded marker, as the store scripts keep them. */
const releaseState = { claims: new Set<string>(), seeded: false, nextPack: null as string | null, rev: 0 };

const challenge = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  title: `Title of ${id}`,
  category: "Web",
  description: "",
  points: 100,
  order: 0,
  ...over,
});
/** A challenge whose release instant passed `agoMs` before T0. */
const released = (id: string, agoMs = 10_000, over: Record<string, unknown> = {}) =>
  challenge(id, { enabled: false, releaseAt: new Date(T0 - agoMs).toISOString(), points: 300, ...over });
const field = (id: string, agoMs = 10_000) => releaseField(id, T0 - agoMs);
const liveSettings = (over: Record<string, unknown> = {}) => settings({ enabledModuleIds: ["classic"], ...over });

/** The one release message handed to the claim-and-enqueue script. */
const releaseCall = () => mocks.enqueueLedgerAnnouncement.mock.calls.find((c) => c[0] === "release");
const releaseText = () => JSON.stringify(releaseCall()?.[1] ?? null);

describe("release tick", () => {
  beforeEach(() => {
    releaseState.claims = new Set();
    releaseState.seeded = true;
    releaseState.nextPack = null;
    releaseState.rev = 0;
    mocks.getAnnounceConfig.mockResolvedValue(config({ release: true }));
    mocks.getAdminSettings.mockResolvedValue(liveSettings());
    mocks.readReleaseGate.mockImplementation(async () => ({
      seeded: releaseState.seeded,
      nextPack: releaseState.nextPack,
      rev: releaseState.rev,
    }));
    mocks.readReleaseClaims.mockImplementation(async (fields: string[]) => new Set(fields.filter((f) => releaseState.claims.has(f))));
    // RELEASE_SEED_SCRIPT: an init seed is refused once the marker exists.
    mocks.seedReleaseClaims.mockImplementation(async (mode: string, fields: string[]) => {
      if (mode === "init" && releaseState.seeded) return false;
      for (const f of fields) releaseState.claims.add(f);
      releaseState.seeded = true;
      return true;
    });
    mocks.writeReleaseNext.mockImplementation(async (pack: string) => {
      releaseState.nextPack = pack;
    });
    // CLAIM_LEDGER_AND_ENQUEUE_SCRIPT: all-or-nothing when asked, else wins
    // if ANY field is new.
    mocks.enqueueLedgerAnnouncement.mockImplementation(
      async (_kind: string, _msg: unknown, _key: string, fields: string[], captured: { allOrNothing?: boolean }) => {
        if (captured.allOrNothing && fields.some((f) => releaseState.claims.has(f))) return false;
        const won = fields.filter((f) => !releaseState.claims.has(f));
        for (const f of won) releaseState.claims.add(f);
        return won.length > 0;
      },
    );
    mocks.listStories.mockResolvedValue([]);
  });

  it("a story step still locked for some team posts as a count, with no title or points", async () => {
    mocks.readChallengeRecords.mockResolvedValue([
      challenge("step-1"),
      released("step-2", 10_000, { title: "Secret Second Step", points: 777 }),
    ]);
    mocks.listStories.mockResolvedValue([{ id: "s", title: "Story", intro: "", steps: ["step-1", "step-2"] }]);
    await runAnnounceTick(T0);
    expect(releaseCall()?.[3]).toEqual([field("step-2")]);
    expect(releaseText()).toContain("+1 new story step");
    expect(releaseText()).not.toContain("Secret Second Step");
    expect(releaseText()).not.toContain("777");
    expect(releaseText()).not.toContain("step-2");
  });

  it("the same step posts its title and points once nothing locks it", async () => {
    // Step 1 is hidden, so the visible chain starts at step 2: no team waits
    // on a prerequisite, and the board shows it to everyone.
    mocks.readChallengeRecords.mockResolvedValue([
      challenge("step-1", { enabled: false }),
      released("step-2", 10_000, { title: "Secret Second Step", points: 777 }),
    ]);
    mocks.listStories.mockResolvedValue([{ id: "s", title: "Story", intro: "", steps: ["step-1", "step-2"] }]);
    await runAnnounceTick(T0);
    expect(releaseText()).toContain("Secret Second Step");
    expect(releaseText()).toContain("777");
    expect(releaseText()).not.toContain("new story step");
  });

  it("turned on mid-event: earlier releases are claimed silently and never posted", async () => {
    releaseState.seeded = false;
    mocks.readChallengeRecords.mockResolvedValue([released("wave-1a", 3_600_000), released("wave-1b", 3_600_000)]);
    await runAnnounceTick(T0);
    expect(mocks.seedReleaseClaims).toHaveBeenCalledWith(
      "init",
      [field("wave-1a", 3_600_000), field("wave-1b", 3_600_000)],
      { webhookGeneration: 0, kindEpoch: 0 },
    );
    expect(releaseCall()).toBeUndefined();

    // The next tick, and every later one, finds them claimed.
    await runAnnounceTick(T0 + 30_000);
    expect(releaseCall()).toBeUndefined();
  });

  it("seeds a box with nothing released yet, so the first wave after the switch posts", async () => {
    releaseState.seeded = false;
    mocks.readChallengeRecords.mockResolvedValue([challenge("later", { enabled: false, releaseAt: new Date(T0 + 60_000).toISOString() })]);
    await runAnnounceTick(T0);
    expect(mocks.seedReleaseClaims).toHaveBeenCalledWith("init", [], expect.anything());
    expect(releaseState.nextPack).toBe(encodeReleaseNext(0, T0 + 60_000));
    await runAnnounceTick(T0 + 60_000);
    expect(releaseCall()?.[3]).toEqual([releaseField("later", T0 + 60_000)]);
  });

  it("two challenges with the same releaseAt make one post, once, across two replicas", async () => {
    mocks.readChallengeRecords.mockResolvedValue([released("a"), released("b")]);
    await runAnnounceTick(T0);
    // A second replica on the same tick: its claim script finds both claimed.
    releaseState.nextPack = null;
    await runAnnounceTick(T0);
    const calls = mocks.enqueueLedgerAnnouncement.mock.calls.filter((c) => c[0] === "release");
    expect(calls).toHaveLength(1);
    expect(calls[0][3]).toEqual([field("a"), field("b")]);
    expect(releaseText()).toContain("Title of a");
    expect(releaseText()).toContain("Title of b");
  });

  it("a replica that loses the claim does not skip to the next instant", async () => {
    mocks.readChallengeRecords.mockResolvedValue([released("a")]);
    mocks.enqueueLedgerAnnouncement.mockResolvedValue(false);
    await runAnnounceTick(T0);
    expect(mocks.writeReleaseNext).not.toHaveBeenCalled();
  });

  it("never posts a hidden challenge", async () => {
    mocks.readChallengeRecords.mockResolvedValue([challenge("hidden", { enabled: false })]);
    await runAnnounceTick(T0);
    expect(releaseCall()).toBeUndefined();
  });

  it("moving a released challenge's releaseAt later announces it again at the new instant", async () => {
    releaseState.claims.add(field("moved", 3_600_000));
    mocks.readChallengeRecords.mockResolvedValue([released("moved", 10_000)]);
    await runAnnounceTick(T0);
    expect(releaseCall()?.[3]).toEqual([field("moved", 10_000)]);
  });

  it("an instant already announced is not announced again after a restart", async () => {
    releaseState.claims.add(field("done"));
    mocks.readChallengeRecords.mockResolvedValue([released("done")]);
    await runAnnounceTick(T0);
    expect(releaseCall()).toBeUndefined();
  });

  it("records, without posting, a release that passes before launch or with the board off", async () => {
    mocks.readChallengeRecords.mockResolvedValue([released("pre")]);
    mocks.getAdminSettings.mockResolvedValue(liveSettings({ scoringStartsAt: null }));
    await runAnnounceTick(T0);
    expect(releaseCall()).toBeUndefined();
    expect(mocks.seedReleaseClaims).toHaveBeenLastCalledWith("silent", [field("pre")], expect.anything());

    releaseState.claims.clear();
    releaseState.nextPack = null;
    mocks.getAdminSettings.mockResolvedValue(liveSettings({ enabledModuleIds: ["quiz"] }));
    await runAnnounceTick(T0);
    expect(releaseCall()).toBeUndefined();
    expect(releaseState.claims.has(field("pre"))).toBe(true);
  });

  it("stops after the gate while the stored next release is still ahead", async () => {
    releaseState.nextPack = encodeReleaseNext(0, T0 + 60_000);
    await runAnnounceTick(T0);
    expect(mocks.readReleaseGate).toHaveBeenCalledTimes(1);
    expect(mocks.readChallengeRecords).not.toHaveBeenCalled();
  });

  it("reads the challenges again once a challenge write moves the revision", async () => {
    releaseState.nextPack = encodeReleaseNext(0, T0 + 60_000);
    releaseState.rev = 1;
    mocks.readChallengeRecords.mockResolvedValue([]);
    await runAnnounceTick(T0);
    expect(mocks.readChallengeRecords).toHaveBeenCalledTimes(1);
    expect(releaseState.nextPack).toBe(encodeReleaseNext(1, null));
  });

  it("a second replica's late init seed is refused, so a release after the first baseline still posts", async () => {
    // Replica A seeded at T0 before "late" released; replica B read "not
    // seeded" earlier but runs its seed after the release.
    releaseState.seeded = true;
    mocks.readReleaseGate.mockResolvedValueOnce({ seeded: false, nextPack: null, rev: 0 });
    mocks.readChallengeRecords.mockResolvedValue([released("late")]);
    await runAnnounceTick(T0);
    expect(mocks.seedReleaseClaims).toHaveBeenCalledWith("init", [field("late")], expect.anything());
    expect(releaseState.claims.has(field("late"))).toBe(false);
    expect(mocks.writeReleaseNext).not.toHaveBeenCalled();
    // The next tick finds the pass seeded and posts the release.
    await runAnnounceTick(T0 + 30_000);
    expect(releaseCall()?.[3]).toEqual([field("late")]);
  });

  it("a release timed before the scoring start is claimed silently even when first seen after launch", async () => {
    // Scoring starts at 11:00 (settings()); one release at 10:59:55, one at 11:00:30.
    const start = Date.parse("2026-10-14T11:00:00Z");
    mocks.readChallengeRecords.mockResolvedValue([released("before", T0 - (start - 5_000)), released("after", T0 - (start + 30_000))]);
    await runAnnounceTick(T0);
    expect(mocks.seedReleaseClaims).toHaveBeenCalledWith("silent", [releaseField("before", start - 5_000)], expect.anything());
    expect(releaseCall()?.[3]).toEqual([releaseField("after", start + 30_000)]);
    expect(releaseText()).not.toContain("Title of before");
  });

  it("asks for an all-or-nothing claim, and posts no overlap another replica already claimed", async () => {
    mocks.readChallengeRecords.mockResolvedValue([released("a"), released("b")]);
    // Another replica claims "a" between this tick's claim read and its claim.
    mocks.readReleaseClaims.mockResolvedValueOnce(new Set());
    releaseState.claims.add(field("a"));
    await runAnnounceTick(T0);
    expect(releaseCall()?.[4]).toMatchObject({ allOrNothing: true });
    expect(releaseState.claims.has(field("b"))).toBe(false);
    expect(mocks.writeReleaseNext).not.toHaveBeenCalled();
    // The next tick reads the claims again and posts only "b".
    await runAnnounceTick(T0 + 30_000);
    const calls = mocks.enqueueLedgerAnnouncement.mock.calls.filter((c) => c[0] === "release");
    expect(calls.at(-1)?.[3]).toEqual([field("b")]);
    expect(JSON.stringify(calls.at(-1)?.[1])).not.toContain("Title of a");
  });

  it("writes the next pack with the generation and epoch it read", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(
      config({ release: true, webhookGeneration: 3, kindEpochs: { "first-blood": 0, launch: 0, pause: 0, resume: 0, milestone: 0, release: 2, close: 0 } }),
    );
    mocks.readChallengeRecords.mockResolvedValue([]);
    await runAnnounceTick(T0);
    expect(mocks.writeReleaseNext).toHaveBeenCalledWith(encodeReleaseNext(0, null), { webhookGeneration: 3, kindEpoch: 2 });
    // The seed path writes through the same fence.
    mocks.writeReleaseNext.mockClear();
    releaseState.seeded = false;
    releaseState.nextPack = null;
    await runAnnounceTick(T0);
    expect(mocks.writeReleaseNext).toHaveBeenCalledWith(encodeReleaseNext(0, null), { webhookGeneration: 3, kindEpoch: 2 });
  });

  it("with the release switch off, reads no release state and no challenge", async () => {
    mocks.getAnnounceConfig.mockResolvedValue(config({ launch: true }));
    await runAnnounceTick(T0);
    expect(mocks.readReleaseGate).not.toHaveBeenCalled();
    expect(mocks.readChallengeRecords).not.toHaveBeenCalled();
    expect(mocks.listStories).not.toHaveBeenCalled();
  });
});

describe("close tick", () => {
  it("posts Scoring is closed with the leaderboard link when the close switch is on", async () => {
    process.env.BETTER_AUTH_URL = "https://ctf.example.org/";
    try {
      mocks.getAnnounceConfig.mockResolvedValue(config({ close: true }));
      mocks.getAdminSettings.mockResolvedValue(settings({ scoringEndsAt: "2026-10-14T11:30:00Z" }));
      mocks.readStatePack.mockResolvedValue("v2|L1P0C0A0");
      mocks.stateCompareSet.mockResolvedValue({ code: 1, seq: 2, prev: "v2|L1P0C0A0" });
      await runAnnounceTick(T0);
      const entries = lifecycleEntries() as unknown as { kind: string; enabled: boolean; payload: { embeds: { title?: string; url?: string }[] } }[];
      expect(entries.map((e) => [e.kind, e.enabled])).toEqual([["close", true]]);
      expect(entries[0].payload.embeds[0].title).toBe("Scoring is closed");
      expect(entries[0].payload.embeds[0].url).toBe("https://ctf.example.org/leaderboard");
    } finally {
      delete process.env.BETTER_AUTH_URL;
    }
  });

  it("the close switch alone runs the lifecycle pass", () => {
    expect(isLifecyclePassEnabled({ close: true })).toBe(true);
  });
});
