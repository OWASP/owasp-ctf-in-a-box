// The announcer's observation loop (#590). Started once per server
// instance from instrumentation.ts (nodejs runtime only), fire-and-forget,
// unref'd — it must never hold a serverless instance open or gate a request.
//
// Each tick, in order (every step is independently try/caught so one
// failure cannot skip the rest):
//
//   1. read config: no webhook, or no switch on, ends the tick right there —
//      an unconfigured or fully opted-out box does exactly ONE Redis read per
//      tick, and no observation work at all. While the box stays in that
//      state the loop BACKS OFF to a much longer interval (one config read
//      per backoff period instead of per 30s — an idle box must not hammer
//      Redis from every process); a configured tick restores the normal
//      interval, and a config read that FAILS keeps the current one — a
//      Redis blip is not evidence that the box is off. The config is
//      re-read every tick, so a /admin change takes effect on the next pass
//      with no restart; the config and webhook routes also nudge the loop to
//      run that pass immediately, so an opt-in moments before launch still
//      seeds the PRE-launch baseline and the launch edge is announced
//      instead of being swallowed by a first-observation seed.
//   2. read admin settings — only when a pass below can use them (the
//      lifecycle, marks or release switches are on). Plain pipeline reads,
//      SAFE from a timer: the ticker deliberately does NOT use
//      getEnabledModuleIds / getFoldedLeaderboard, whose React cache()
//      awaits Next's connection() and would throw outside a request scope.
//   3. lifecycle CAS (only while launch, pause or close is switched on):
//      derive the snapshot, atomically advance the observed state, announce
//      the edges this replica won. The state freezes while all three are off
//      — no CAS at all — and a box with no stored observation yet (fresh
//      boot, post-reset) seeds silently, so nothing that predates the first
//      observation is ever announced.
//   4. remaining-time marks (only while the switch is on, and only while
//      the event is LAUNCHED and NOT paused/closed — the same
//      launched / not-paused / inside-window state detect.ts derives, so a
//      pre-launch close time or a manual freeze never posts "time
//      remaining"): claim every crossed mark in one Lua script, post at most
//      one time check — a restart, a duplicate tick or a mid-event enable
//      never bursts.
//   5. scheduled Jeopardy releases (only while the switch is on): one gate
//      pipeline, and the challenges are read only once the stored next
//      release instant has come or a challenge write has moved the
//      revision; the releases that passed since are claimed and posted as
//      one wave (tickReleases).
//   6. outbox prune + retry sweep
//
// Nothing here ever logs a webhook URL or a message payload; failures go
// through errorLabel.

import "server-only";
import { errorLabel } from "@/lib/error-label";
import { getAdminSettings, type AdminSettings } from "@/lib/admin-store";
import { DEFAULT_EVENT_IDENTITY } from "@/lib/event-identity";
import { ANNOUNCEMENT_KINDS, kindEnabled, parseMarks, type DiscordFullConfig } from "@/lib/discord-config";
import { listStories, readChallengeRecords } from "@/lib/classic-store";
import { isChallengeVisible } from "@/lib/classic-release";
import { isLocked, storyPositions } from "@/lib/story-lock";
import {
  announcedLifecyclePause,
  decodeLifecycleState,
  encodeLifecycleState,
  encodeReleaseNext,
  formatTimeLeft,
  lifecycleEdges,
  lifecycleSnapshotFrom,
  markCrossed,
  markKey,
  releaseIdle,
  releaseSchedule,
} from "./detect";
import { buildLifecycleMessage, buildReleaseMessage, siteLink, type ReleaseItem } from "./messages";
import { enqueueLedgerAnnouncement, flushRetries } from "./sender";
import { ANNOUNCE_LIFECYCLE_KEY, ANNOUNCE_MILESTONE_KEY, ANNOUNCE_RELEASE_KEY } from "./keys";
import {
  getAnnounceConfig,
  newOutboxId,
  outboxPrune,
  readReleaseClaims,
  readReleaseGate,
  readStatePackWithRev,
  seedReleaseClaims,
  stateCompareSet,
  writeReleaseNext,
  type StateCasEntry,
} from "./store";

/** Whether the ticker's lifecycle observation pass is enabled: launch, pause
 *  and close all off means no observation and no posts. */
export function isLifecyclePassEnabled(config: { launch?: boolean; pause?: boolean; close?: boolean }): boolean {
  return Boolean(config.launch || config.pause || config.close);
}

/** The interval while the announcer is configured and armed. 30s: lifecycle
 *  edges land within half a minute of the change without hammering Redis. */
export const ANNOUNCE_TICK_MS = 30_000;

/** The backoff interval while the box is unconfigured or fully opted-out:
 *  one config read per backoff period is enough to notice an /admin save,
 *  and an idle box should not pay a Redis read every 30s per process. */
export const ANNOUNCE_IDLE_TICK_MS = 5 * 60_000;

/** What a tick learned about the announcer's state, so the loop can pick the
 *  next interval: "active" = configured and armed (normal interval), "idle"
 *  = unconfigured or all-off (backoff), "unknown" = the tick could not tell
 *  (an overlapping tick, or a config read that failed) — keep the current
 *  interval; a blip must not back off a configured box. */
export type TickCadence = "active" | "idle" | "unknown";

/** The loop's process-wide state. It lives on `globalThis` because Next
 *  bundles instrumentation separately from route handlers: a module-local
 *  singleton in the admin route's copy would not be the loop instrumentation
 *  started, and a nudge would begin a SECOND loop instead of waking the
 *  existing one. The key is namespaced so a dev reload shares the one loop. */
type TickerState = {
  /** Guard against overlapping ticks (a slow Redis must not stack runs). */
  ticking: boolean;
  started: boolean;
  /** The pending timeout, so a nudge can replace it instead of running a
   *  second chain alongside it. */
  nextTick: ReturnType<typeof setTimeout> | null;
  /** A nudge that arrived mid-tick: run again as soon as it finishes. */
  pendingNudge: boolean;
  /** The last cadence a tick could prove. The boot default is ACTIVE, not
   *  the backoff: if the first config read fails, a configured box keeps
   *  retrying every 30s instead of waiting five minutes to find out it was
   *  armed. The first successful read settles the interval either way. */
  lastCadence: TickCadence;
};

const TICKER_STATE_KEY = "__ctfAnnounceTicker";

function tickerState(): TickerState {
  const holder = globalThis as typeof globalThis & { [TICKER_STATE_KEY]?: TickerState };
  return (holder[TICKER_STATE_KEY] ??= {
    ticking: false,
    started: false,
    nextTick: null,
    pendingNudge: false,
    lastCadence: "active",
  });
}

/** One observation pass. Exported for tests, which pass a fixed `nowMs`.
 *  Returns the cadence the next interval should follow. When `nowMs` is
 *  omitted the observation time is sampled AFTER the state and settings
 *  reads: a slow read must not derive a snapshot from an earlier instant
 *  than the baseline it captured, or a replica that stalled across launch
 *  could write the pre-launch pack back over one already advanced past it. */
export async function runAnnounceTick(nowMs?: number): Promise<TickCadence> {
  const state = tickerState();
  if (state.ticking) return "unknown";
  state.ticking = true;
  // The cadence this tick can PROVE: only a successful config read sets it,
  // so a failure anywhere later still reports the armed/unarmed state the
  // read established.
  let cadence: TickCadence = "unknown";
  try {
    let config: DiscordFullConfig;
    try {
      config = await getAnnounceConfig();
    } catch (err) {
      // A failed READ is not "all off" (a NOAUTH or a blip must not disable
      // a configured announcer, nor back its loop off): skip the tick and
      // keep the current cadence.
      console.error("[announce] config read failed, skipping tick:", errorLabel(err));
      return "unknown";
    }
    // The whole pass is opt-in: nothing configured (or every switch off) is
    // a single config read and done — no settings, no state CAS, no outbox
    // sweep. This is the box's default state until an organizer opts in.
    const armed = config.webhookConfigured && ANNOUNCEMENT_KINDS.some((kind) => kindEnabled(config, kind));
    cadence = armed ? "active" : "idle";
    if (!armed) return cadence;

    let observedNowMs: number | undefined = nowMs;
    let expectedLifecycle = "";
    let expectedLifecycleRev: number | null = null;
    let settings: AdminSettings | null = null;
    const lifecycleOn = isLifecyclePassEnabled(config);
    if (lifecycleOn || config.milestones || config.release) {
      // The lifecycle pack is captured BEFORE the settings read. `next` is
      // derived from those settings, so reading the pack after them could
      // capture a state a concurrent observer already advanced from newer
      // settings — our stale CAS would then match and overwrite it. With the
      // pack from before the read, any concurrent update makes the CAS lose.
      if (lifecycleOn) {
        const observed = await readStatePackWithRev(ANNOUNCE_LIFECYCLE_KEY);
        expectedLifecycle = observed?.pack ?? "";
        expectedLifecycleRev = observed?.rev ?? null;
      }
      try {
        settings = await getAdminSettings();
      } catch (err) {
        // FAIL CLOSED: a settings read error posts no lifecycle or milestone
        // message. It never assumes not-launched or not-paused. The outbox
        // sweep still runs.
        console.error("[announce] settings read failed, skipping lifecycle/milestones:", errorLabel(err));
      }
      // Sample the default observation time only once both reads are done.
      observedNowMs ??= Date.now();
    }
    observedNowMs ??= Date.now();
    if (settings) {
      if (lifecycleOn) {
        await tickLifecycle(config, settings, observedNowMs, expectedLifecycle, expectedLifecycleRev);
      }
      if (config.milestones) await tickMilestones(config, settings, observedNowMs);
      // Only while the switch is on: a box with it off reads no release key
      // and no challenge (the cost contract in release-cost.test.ts).
      if (config.release) await tickReleases(config, settings, observedNowMs);
    }

    await outboxPrune(undefined, observedNowMs).catch(() => {});
    await flushRetries();
    return cadence;
  } catch (err) {
    console.error("[announce] tick failed:", errorLabel(err));
    return cadence;
  } finally {
    state.ticking = false;
  }
}

/** Starts the loop once per process. Called from instrumentation.ts in the
 *  nodejs runtime; a no-op when Redis env is absent (a quiz box with no
 *  REST credentials has nothing to observe) or when already started. The
 *  loop is a self-scheduling timeout, not an interval, so the next delay can
 *  follow the last tick's cadence (backed off while idle). */
export function startAnnounceTicker(): void {
  const state = tickerState();
  if (state.started) return;
  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) return;
  state.started = true;
  // A first observation soon after boot picks up edges that happened while
  // the box was down (the CAS makes the catch-up announce once, not twice).
  scheduleTick(3_000);
}

/** Runs an observation pass NOW after an /admin config save, instead of
 *  waiting out the current timer. The immediate pass is what lets a webhook
 *  enabled shortly before launch record the pre-launch baseline, so the
 *  launch itself is an announced edge rather than a silent first-observation
 *  seed. Safe to call from a request: it only schedules work and never
 *  awaits Redis. No-op when the loop is not running (no Redis env), since
 *  there is nothing to observe. */
export function nudgeAnnounceTicker(): void {
  // A save can arrive before the boot timer ran (or after a failed start):
  // start it now, then replace its first delay with an immediate pass.
  const state = tickerState();
  if (!state.started) startAnnounceTicker();
  if (!state.started) return;
  if (state.ticking) {
    state.pendingNudge = true;
    return;
  }
  if (state.nextTick) {
    clearTimeout(state.nextTick);
    state.nextTick = null;
  }
  void tickAndReschedule();
}

/** Schedules the next pass, replacing any pending one so the loop stays a
 *  single chain. Unref'd: it must never pin a process open. */
function scheduleTick(delayMs: number): void {
  const state = tickerState();
  if (state.nextTick) clearTimeout(state.nextTick);
  state.nextTick = setTimeout(() => {
    state.nextTick = null;
    void tickAndReschedule();
  }, delayMs);
  state.nextTick.unref?.();
}

/** One tick, then schedule the next on that tick's cadence. */
async function tickAndReschedule(): Promise<void> {
  const state = tickerState();
  const cadence = await runAnnounceTick();
  if (cadence !== "unknown") state.lastCadence = cadence;
  if (state.pendingNudge) {
    state.pendingNudge = false;
    return tickAndReschedule();
  }
  scheduleTick(state.lastCadence === "active" ? ANNOUNCE_TICK_MS : ANNOUNCE_IDLE_TICK_MS);
}

// --- helpers ----------------------------------------------------------------

/** The event's display name, falling back to the kit default. */
function eventName(settings: AdminSettings): string {
  const name = settings.eventIdentity.eventName;
  return name && name.trim() !== "" ? name : DEFAULT_EVENT_IDENTITY.eventName;
}

/** Lifecycle observation: derive this tick's snapshot, atomically advance
 *  the stored one, and announce the edges this replica won — only for the
 *  kinds the config switches allow. The state advances while either
 *  lifecycle switch is on, so enabling the other later fires only on a real
 *  change it then watches. `expected` is the pack captured before the
 *  settings read, so a concurrent update during that read makes the CAS lose
 *  rather than letting this tick overwrite newer state. */
async function tickLifecycle(
  config: DiscordFullConfig,
  settings: AdminSettings,
  nowMs: number,
  expected: string,
  expectedRev: number | null,
): Promise<void> {
  try {
    const derived = lifecycleSnapshotFrom(
      {
        scoringStartsAt: settings.scoringStartsAt,
        scoringEndsAt: settings.scoringEndsAt,
        paused: settings.paused,
      },
      nowMs,
    );
    // `announced` depends on the STORED pause, not just the settings: a hold
    // announced live stays announced across a close and an extension, while
    // one born while closed never is. The CAS still swaps on the pack string,
    // so a racing replica still loses cleanly.
    const prevSnap = decodeLifecycleState(expected);
    let announced = announcedLifecyclePause(prevSnap, derived);
    // A pause edge the switch suppresses tells the channel nothing, so it owes
    // no resume later. Keep a bit carried from the previous state: that pause
    // was already announced, and a switch change must not un-announce it.
    if (announced && !prevSnap?.announced && !kindEnabled(config, "pause")) announced = false;
    const snap = { ...derived, announced };
    const next = encodeLifecycleState(snap);
    if (expected === next) return;
    // Build the edge entries BEFORE the CAS and let the script write them in
    // the same atomic step as the state swap. An unknown stored shape
    // (`prevSnap === null`) seeds silently: there is no trustworthy baseline
    // to announce from, so no entries are passed.
    const name = eventName(settings);
    // Every edge rides the CAS — including ones whose switch is off — so a
    // concurrent enable during the settings read invalidates this observation
    // instead of silently consuming the edge. Disabled edges are never
    // written to the outbox (the script's capturedEnabled flag).
    const entries: StateCasEntry[] =
      prevSnap === null
        ? []
        : lifecycleEdges(prevSnap, snap).map((edge) => ({
            id: newOutboxId(edge.kind),
            kind: edge.kind,
            payload: buildLifecycleMessage({
              kind: edge.kind,
              eventName: name,
              ...(edge.kind === "close" ? { url: siteLink(process.env.BETTER_AUTH_URL, "/leaderboard") } : {}),
            }),
            webhookGeneration: config.webhookGeneration,
            kindEpoch: config.kindEpochs[edge.kind],
            enabled: kindEnabled(config, edge.kind),
          }));
    const cas = await stateCompareSet(ANNOUNCE_LIFECYCLE_KEY, expected, next, entries, expectedRev);
    // 0 = someone else won or the state moved on; 2 = silent init. Either
    // way the script wrote no entries for this caller.
    if (cas.code !== 1) return;
  } catch (err) {
    console.error("[announce] lifecycle tick failed:", errorLabel(err));
  }
}

/** Remaining-time marks, claim-first: every crossed mark is claimed on the
 *  tick that first sees it (all of them in one Lua script), and however many
 *  the gap swallowed the caller posts ONE time check carrying the current
 *  time left. That is what keeps a restart, a duplicate tick or a mid-event
 *  enable to at most one post instead of a burst of "1h left" / "15m left"
 *  checks. Claims run only while the switch is on and a webhook exists
 *  (runAnnounceTick gates this pass), so a box that never opted in keeps its
 *  per-tick Redis work at the single config read.
 *
 *  The whole pass is gated on the event being LAUNCHED and NOT paused/closed
 *  — the same snapshot detect.ts derives for the lifecycle pass. A close
 *  time with no scoring start (not launched, ADR 59) must never post "Time
 *  remaining" for an event that never opened, and a manual freeze (or a
 *  passed window) silences the marks for as long as it holds. Claims are
 *  per-mark HSETNXs, so marks crossed while paused simply stay unclaimed: a
 *  resume posts at most ONE check (the current time left) on the next tick,
 *  late but truthful, never a burst of the marks the pause swallowed. */
async function tickMilestones(config: DiscordFullConfig, settings: AdminSettings, nowMs: number): Promise<void> {
  try {
    const snap = lifecycleSnapshotFrom(
      {
        scoringStartsAt: settings.scoringStartsAt,
        scoringEndsAt: settings.scoringEndsAt,
        paused: settings.paused,
      },
      nowMs,
    );
    if (!snap.launched || snap.paused || snap.closed) return;
    const endsAtMs = Date.parse(settings.scoringEndsAt ?? "");
    if (!Number.isFinite(endsAtMs)) return;
    const parsed = parseMarks(config.marks);
    if (!parsed.ok) return;
    const crossed = parsed.marks.filter((m) => markCrossed(nowMs, endsAtMs, m));
    if (crossed.length === 0) return;
    if (!config.webhookConfigured || !config.milestones) return;
    // Claim every crossed mark AND enqueue the single time check in one
    // script: no replica can win the claims and then lose the announcement.
    await enqueueLedgerAnnouncement(
      "milestone",
      buildLifecycleMessage({
        kind: "milestone",
        eventName: eventName(settings),
        timeLeft: formatTimeLeft(nowMs, endsAtMs) ?? undefined,
      }),
      ANNOUNCE_MILESTONE_KEY,
      crossed.map((m) => markKey(endsAtMs, m)),
      // The time left is fixed now; a retry that outlives the close would
      // count down to a window that has already shut (entryExpired).
      { webhookGeneration: config.webhookGeneration, kindEpoch: config.kindEpochs.milestone, expiresAt: endsAtMs },
    );
  } catch (err) {
    console.error("[announce] milestone tick failed:", errorLabel(err));
  }
}

/** Scheduled Jeopardy releases: one post per wave, claim-first.
 *
 *  Cheap by construction. The gate (seeded marker, stored next instant,
 *  challenge revision) is one pipeline; while the pass is seeded and the
 *  stored next release is still ahead at the same revision, the tick stops
 *  there and never reads the challenges.
 *
 *  Silent where nobody was told: the first observation after the switch
 *  goes on (or after a reset) claims every release that already passed and
 *  posts none, and so does a release that passes while the event is not live
 *  (not launched, closed, or the Jeopardy board switched off), so none of
 *  them is announced later as if it were new. A release timed before the
 *  scoring start is part of the board the launch opens, not a wave: it is
 *  claimed silently even when the first tick to see it comes after launch.
 *
 *  Secret where the board is secret (ADR 60): a released story step that is
 *  locked for a team with no solves (any step after the first in the visible
 *  chain) goes into the post as a count, never its title or points. */
async function tickReleases(config: DiscordFullConfig, settings: AdminSettings, nowMs: number): Promise<void> {
  try {
    const gate = await readReleaseGate();
    if (gate.seeded && releaseIdle(gate.nextPack, gate.rev, nowMs)) return;
    // The revision was read BEFORE the challenges, so a write landing between
    // the two leaves the stored pack one revision behind and the next tick
    // reads again, never the other way round.
    const [records, stories] = await Promise.all([readChallengeRecords(), listStories()]);
    const { due, nextAtMs } = releaseSchedule(records, nowMs);
    const nextPack = encodeReleaseNext(gate.rev, nextAtMs);
    const captured = { webhookGeneration: config.webhookGeneration, kindEpoch: config.kindEpochs.release };

    const snap = lifecycleSnapshotFrom(
      { scoringStartsAt: settings.scoringStartsAt, scoringEndsAt: settings.scoringEndsAt, paused: settings.paused },
      nowMs,
    );
    const live = snap.launched && !snap.closed && settings.enabledModuleIds?.includes("classic") === true;
    if (!gate.seeded || !live) {
      if (!gate.seeded || due.length > 0) {
        const mode = gate.seeded ? "silent" : "init";
        if (!(await seedReleaseClaims(mode, due.map((d) => d.field), captured))) return;
      }
      await writeReleaseNext(nextPack, captured);
      return;
    }

    const claimed = await readReleaseClaims(due.map((d) => d.field));
    const unclaimed = due.filter((d) => !claimed.has(d.field));
    // Live now, so scoringStartsAt parses (isLaunched needs it to).
    const startMs = Date.parse(settings.scoringStartsAt ?? "");
    const preLaunch = unclaimed.filter((d) => d.atMs < startMs);
    const fresh = unclaimed.filter((d) => !(d.atMs < startMs));
    if (preLaunch.length > 0) {
      if (!(await seedReleaseClaims("silent", preLaunch.map((d) => d.field), captured))) return;
    }
    if (fresh.length === 0) {
      await writeReleaseNext(nextPack, captured);
      return;
    }

    const visible = new Set(records.filter((c) => isChallengeVisible(c, nowMs)).map((c) => c.id));
    const positions = storyPositions(stories, visible);
    const items: ReleaseItem[] = [];
    let lockedSteps = 0;
    for (const { record } of fresh) {
      const pos = positions.get(record.id);
      if (pos && isLocked(pos, new Set())) lockedSteps += 1;
      else items.push({ title: record.title, category: record.category, points: record.points });
    }
    items.sort((a, b) => a.category.localeCompare(b.category) || a.points - b.points || a.title.localeCompare(b.title));

    const written = await enqueueLedgerAnnouncement(
      "release",
      buildReleaseMessage({ items, lockedSteps, boardUrl: siteLink(process.env.BETTER_AUTH_URL, "/flags") }),
      ANNOUNCE_RELEASE_KEY,
      fresh.map((d) => d.field),
      // All or nothing: the message names every challenge in it, so a wave
      // overlapping one another replica already claimed must not post.
      { ...captured, allOrNothing: true },
    );
    // Not written: another replica claimed part or all of the wave, or the
    // switch, its epoch or the generation moved since the config read.
    // Either way the next tick reads the claims again rather than skipping
    // to the next instant.
    if (written) await writeReleaseNext(nextPack, captured);
  } catch (err) {
    console.error("[announce] release tick failed:", errorLabel(err));
  }
}
