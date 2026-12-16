// Redis keys for the Discord announcements (#590). Two families, split by
// lifetime:
//
//   - `ctf:admin:discord*` — organizer CONFIGURATION (the webhook URL and
//     the per-type switches/options). Kept by the master reset, exactly like
//     `ctf:admin:settings`, because it is something the organizer SET, not
//     event data. The webhook URL lives in its OWN key (`:webhook`) so the
//     config hash can be read into an API response without the secret ever
//     being in the same object.
//
//   - `ctf:announce:*` — runtime announcement STATE (dedup ledgers, the
//     delivery outbox, the lifecycle observation, status counters).
//     Wiped by the master reset (`RESET_PREFIXES` in admin-store.ts) so a
//     fresh run re-announces its own launches and first bloods, while the
//     organizer's webhook setup survives.

/** The non-secret config hash: one field per switch/option (see
 *  announce/store.ts for the field names). Absent field = default = off. */
export const DISCORD_CONFIG_KEY = "ctf:admin:discord";

/** The webhook URL, alone. NEVER returned to a client, never logged, never
 *  audited by value — writeAdminAudit records only "set"/"cleared". */
export const DISCORD_WEBHOOK_KEY = "ctf:admin:discord:webhook";

/** Bumped atomically when the webhook is cleared and before and after the
 *  wipe in a master reset. An entry whose `webhookGeneration` predates the
 *  current value is stale: its producer read the old config before the
 *  change and enqueued after the cancellation scan. It lives OUTSIDE
 *  `ctf:announce:*` so a reset cannot delete it back to a value a pre-reset
 *  entry still carries. */
export const ANNOUNCE_WEBHOOK_GENERATION_KEY = "ctf:admin:discord:webhook-generation";

// --- announcement state (all wiped by the master reset) ---------------------

/** Per-challenge first SOLVER records: field `<module>:<challengeId>` → JSON
 *  `{playerId, at}` (the notifier reads `playerId`). The awarding Lua script
 *  writes this with HSETNX in the same script that banks the solve, so the
 *  record names the true first solver rather than whichever notification
 *  happened to run first. */
export const ANNOUNCE_FIRST_KEY = "ctf:announce:first";

/** Per-challenge first-blood ANNOUNCEMENT claims: field
 *  `<module>:<challengeId>` → ISO instant. Kept separate from
 *  ANNOUNCE_FIRST_KEY: the solver record is fact, the announcement claim is
 *  delivery dedup, and a second solver must not be able to claim the post. */
export const ANNOUNCE_FIRST_ANNOUNCED_KEY = "ctf:announce:first-announced";

/** Remaining-time-mark claims: field `<endsAtMs>:<markMs>` → ISO instant.
 *  Keyed by the scoring-close instant, so moving Scoring closes re-arms the
 *  marks for the new window rather than inheriting the old one's claims. */
export const ANNOUNCE_MILESTONE_KEY = "ctf:announce:milestone";

/** Scheduled Jeopardy release claims: field `<challengeId>:<releaseAtMs>` →
 *  ISO instant. Keyed by the release instant, so moving a challenge's
 *  `releaseAt` re-arms it, and a restart or a second replica finds the
 *  instant it already announced claimed. A claim written by the silent seed
 *  is indistinguishable from an announced one on purpose: both mean "never
 *  post this release". */
export const ANNOUNCE_RELEASE_KEY = "ctf:announce:release";

/** Set (to the ISO instant) once the release pass has claimed, silently,
 *  every release that had already passed when it first ran. While absent,
 *  the next release tick seeds instead of posting. Deleted when the release
 *  switch goes from off to on (CONFIG_PATCH_SCRIPT) and by the master reset
 *  (RESET_SCRIPT), so neither replays earlier waves. */
export const ANNOUNCE_RELEASE_SEEDED_KEY = "ctf:announce:release-seeded";

/** `<rev>:<ms>` (or `<rev>:none`): the earliest `releaseAt` still in the
 *  future when the release pass last read the challenges, and the challenge
 *  revision that read saw (detect.ts encodeReleaseNext). A tick before that
 *  instant, at the same revision, stops after one pipeline instead of
 *  reading every challenge. Absent or unreadable = unknown: the next release
 *  tick reads the challenges. */
export const ANNOUNCE_RELEASE_NEXT_KEY = "ctf:announce:release-next";

/** The challenge revision: INCR'd in the same pipeline as every Jeopardy
 *  challenge write that can move a release instant (classic-store.ts), so an
 *  edit that brings a release earlier makes the stored next instant stale
 *  on the very next tick. A counter rather than a DEL of the next instant:
 *  a tick that read the challenges just before the write and stores its
 *  next instant just after it would otherwise put the stale value back. */
export const ANNOUNCE_RELEASE_REV_KEY = "ctf:announce:release-rev";

/** The observed lifecycle state (`v2|L<0|1>P<0|1>C<0|1>A<0|1>`), advanced
 *  atomically by STATE_CAS_SCRIPT or STATE_CAS_ENQUEUE_SCRIPT so exactly one
 *  replica announces each transition. */
export const ANNOUNCE_LIFECYCLE_KEY = "ctf:announce:lifecycle";

/** Monotonic id source bumped inside the lifecycle CAS scripts, so every
 *  announced transition/outbox entry gets a unique id even when the same
 *  edge repeats (pause → resume → pause). */
export const ANNOUNCE_SEQ_KEY = "ctf:announce:seq";

/** Monotonic revision of the lifecycle observation. Bumped by every
 *  successful CAS alongside the pack, and compared with the revision the
 *  caller read: a pack can return to an earlier value after a pause/resume
 *  cycle, so the pack alone cannot tell a delayed observer that its snapshot
 *  is stale. */
export const ANNOUNCE_LIFECYCLE_REV_KEY = "ctf:announce:lifecycle-rev";

/** The delivery outbox: field = announcement id, value = JSON
 *  `{kind, payload, at, n, status, webhookGeneration, kindEpoch}`. `status`
 *  is `pending` (queued here or on another replica, guarded by its lease
 *  key), `sent`, or `failed` (retryable until `n` reaches
 *  ANNOUNCE_MAX_ATTEMPTS). `webhookGeneration` is the generation the enqueue
 *  observed, so an entry produced from a snapshot taken before a clear is
 *  rejected instead of delivered to a later URL. `kindEpoch` is the switch
 *  epoch it observed, so an entry produced from a snapshot taken before a
 *  switch disable is rejected after the switch is turned back on. */
export const ANNOUNCE_OUTBOX_KEY = "ctf:announce:outbox";

/** Per-id delivery lease: `ctf:announce:lease:<id>` SET NX PX, the single
 *  cross-replica guard on "who delivers this". A crashed owner's lease
 *  expires and the next retry sweep may re-claim. */
export const ANNOUNCE_LEASE_PREFIX = "ctf:announce:lease:";
/** The per-id lease key under that prefix. */
export const announceLeaseKey = (id: string) => `${ANNOUNCE_LEASE_PREFIX}${id}`;

/** Discord rate-limit cooldown. While this key is set, both delivery sweeps
 *  leave every entry untouched — no attempts spent, no status changed — until
 *  the instant the 429 response asked us to retry at. */
export const ANNOUNCE_COOLDOWN_KEY = "ctf:announce:cooldown";

/** Delivery lease / retry backoff: long enough to cover the coalesce window
 *  plus a full send with timeout, short enough that a crashed owner's item
 *  is retried within a tick or two. */
export const ANNOUNCE_LEASE_MS = 90_000;

/** Attempt cap per announcement; beyond it the outbox entry stays `failed`
 *  and the sweeps stop touching it (counted as dropped in the status hash). */
export const ANNOUNCE_MAX_ATTEMPTS = 5;

/** How long a failed announcement waits before its next attempt: index
 *  `n - 1` after its `n`th failure. Spread over about 50 minutes, so a webhook
 *  an organizer deletes and replaces, or a Discord incident, still delivers
 *  what queued meanwhile; retrying on every 30 s tick spent the whole budget
 *  in about a minute. One entry per retry, so its length is
 *  ANNOUNCE_MAX_ATTEMPTS - 1. */
export const ANNOUNCE_RETRY_DELAYS_MS: readonly number[] = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000];

/** Status counters + last post/failure, for the /admin section. */
export const ANNOUNCE_STATUS_KEY = "ctf:announce:status";
