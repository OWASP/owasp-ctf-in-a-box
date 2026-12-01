import { loadConfig, REPO_NAMES } from "./config.js";
import { fetchNewScoreComments } from "./github.js";
import { hasScoreMarker, parseScoreComment } from "./parse.js";
import { submitScore } from "./submit.js";
import { loadState, markSeen, parseState, repoState, retireStateFile, seenKey } from "./state.js";
import { IncompatibleRedisError, makeRedis, SYNC_STATE_KEY } from "./redis.js";

// Fail-safe wrapper: a broken deps.redis (whatever its origin) must never
// reject the tick — a heartbeat that could not be written must not stop the
// poll, and main() persists the cursor separately, after the tick.
async function writeStatusSafely(redis, log, status) {
  try {
    await redis.writeStatus(status);
  } catch (err) {
    log(`redis writeStatus: ${err.message}`);
  }
}

/**
 * One tick's disposition of one repo's bot comments. Every comment the loop
 * consumes lands in exactly one bucket, and the buckets exist because BOTH of
 * the scoring bugs this event hit had the same shape: a comment was consumed,
 * no score was submitted, and nothing was written down. A `continue` that
 * precedes every logged branch is invisible by construction — no amount of
 * tailing the poller's logs would have found either one.
 *
 * The buckets are not equally interesting, which is the point of separating
 * them:
 *
 *   - `duplicate` / `noMarker` are ROUTINE. `since` is inclusive, so the
 *     boundary comment is re-read on most ticks, and the workflow's
 *     placeholder legitimately carries no score. Counting them without
 *     distinguishing them is what would make a "dropped" figure permanently
 *     nonzero — and a counter that is always nonzero is a counter nobody
 *     reads.
 *   - `invalid` / `rejected` are NOT routine. Each one is a score that
 *     existed on a PR and will never reach the leaderboard without a human.
 *     These are what `state.dropped` counts and what /admin shows.
 *   - `held` is a score whose PR author's GitHub login no player has claimed
 *     (`ctf:link:github:<login>`), or claimed only at or after the scoring
 *     close (`linkAfterClose`). It is parked in Redis for release when the
 *     author links in time, so it is not lost and not counted as dropped. The log
 *     names the repo and PR, never the login or comment id.
 *   - `retried` is a submission that failed transiently and was deliberately
 *     un-marked; the next tick re-presents it. Worth logging, not worth
 *     counting as lost.
 *   - `refused` is the scorer's final verdict on WHEN the score was posted:
 *     during a freeze, outside the scoring window, or before the last master
 *     reset (ADR 67). The rule did its job, so it is logged, never counted as
 *     dropped — a counter every pause would bump is a counter nobody reads.
 *   - `preReset` is a comment last edited BEFORE the master-reset epoch
 *     (#551): a score the organizer wiped on purpose. Skipped once (it is
 *     marked seen), and reported once, so the first poll after a reset says
 *     how much of the past it declined to re-bank.
 *
 * Held scores are released before the repos are polled, so they have their
 * own line (`release: …`) rather than a per-repo bucket:
 *
 *   - `released` is a held score that is gone from the hold: judged by the
 *     scorer as `accepted` (scored, counted in `ingested`), `refused` (the
 *     scorer's final verdict on its comment time) or `rejected` (counted as
 *     dropped, like a rejected comment), or `misfiled` (its target is not
 *     the repo it was read from: never posted, counted as dropped, like the
 *     comment pass's `invalid`).
 *   - `kept` stays held for a later tick: its author is unlinked, linked at
 *     or after the scoring close, behind a transient failure (`retried`), or
 *     the entry itself does not parse (`unreadable`, which no tick releases).
 */
const freshTally = () => ({ ingested: 0, duplicate: 0, noMarker: 0, invalid: 0, rejected: 0, held: 0, retried: 0, preReset: 0, refused: 0 });

/** The master-reset epoch as milliseconds, or null when there is none. The
 *  admin panel writes it as epoch milliseconds (`resetEvent`); a state file
 *  from an older build may carry an ISO string — both are read. A value that
 *  is neither is NOT a watermark: skipping on a junk epoch would silently lose
 *  every score, so it is treated as "no reset", the same direction
 *  `getResetAt` takes on a read error. */
/** The cursor for a batch that stopped at a comment still to be read (a
 *  failed submit, a stop): one second before it, so the next poll reads it
 *  even if GitHub's `since` excludes the boundary. What the overlap re-reads
 *  is already marked seen. */
function oneSecondBefore(iso) {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms - 1000).toISOString() : iso;
}

function resetEpochMs(resetAt) {
  if (typeof resetAt !== "string" || resetAt === "") return null;
  const ms = /^\d+$/.test(resetAt) ? Number(resetAt) : Date.parse(resetAt);
  return Number.isFinite(ms) ? ms : null;
}

/** The tally as a log line, listing only what actually happened. Returns null
 *  when the tick was routine (nothing at all, or only the expected boundary
 *  re-read), so a quiet poller stays quiet and any line it does print means
 *  something. */
function summarize(repo, tally) {
  if (tally.noMarker + tally.invalid + tally.rejected + tally.held + tally.retried + tally.preReset + tally.refused === 0) return null;
  const parts = Object.entries(tally)
    .filter(([, n]) => n > 0)
    .map(([name, n]) => `${n} ${name}`);
  return `poll ${repo}: ${parts.join(", ")}`;
}

/**
 * The one close rule for a GitHub link, shared by the release step and the
 * comment pass: true when the link does not count because it was made at or
 * after `scoringEndsAt`, or carries no time (which cannot prove it beat the
 * close). With no parseable end the event never closes and every link counts.
 */
export function linkAfterClose(link, endsAt) {
  const endMs = typeof endsAt === "string" && endsAt !== "" ? Date.parse(endsAt) : NaN;
  // `>=`, unlike outsideWindow's inclusive end for a comment: a comment at the
  // close instant is still in the window, but a link made at that instant was
  // not in place while scoring was open.
  return Number.isFinite(endMs) && (link.linkedAt ?? Infinity) >= endMs;
}

const KNOWN_TARGETS = Object.keys(REPO_NAMES);

const freshRelease = () => ({ released: 0, accepted: 0, refused: 0, rejected: 0, misfiled: 0, kept: 0, retried: 0, unreadable: 0 });

/**
 * Posts the scores held for PR authors who have since linked a kit account,
 * each with its comment's own time, so the scorer judges the window and the
 * freeze exactly as it would have when the comment was read.
 *
 * A link counts only if it was made before the scoring close: a link made at
 * or after `scoringEndsAt`, or with no recorded time (which cannot prove it
 * beat the close), leaves the author's scores held. With no parseable end the
 * event never closes, so any link releases.
 *
 * An entry whose target is not in this tick's `targets` (the organizer turned
 * it off after the hold) stays held: the comment pass does not score that
 * target either, and turning it back on releases the entry. With no `targets`
 * every target counts.
 *
 * Per author, entries go oldest first (the scorer keeps a solve's first-posted
 * time). A scorer verdict of any kind (accepted, refused, rejected) is final,
 * so the entry is deleted; a throw from the scorer or from Redis stops that
 * author and keeps the rest for the next tick. Throws only when the author
 * index or the window cannot be read; the caller logs that and polls anyway.
 * Logs carry counts and reasons, never a login, player id or PR.
 */
/** A score held for an unlinked PR author, or released once they link: what
 *  an organizer reads when a player says "my PR scored but I have 0 points".
 *  The container log line names only the target and the challenge count,
 *  never the login, the PR or the comment, like every sync log line; the
 *  login and the PR go to the admin-only activity log row, which /admin
 *  shows next to Support's held scores. */
async function recordHeldEvent(redis, log, kind, { login, player = null, target, pr, solved, why }) {
  // Fail-open as a whole: the hold or release it describes has already
  // happened, and a throw here would make the caller retry it.
  try {
    const n = Array.isArray(solved) ? solved.length : 0;
    const count = `${n} challenge${n === 1 ? "" : "s"}`;
    log(`${kind === "held" ? "hold" : "release"}: ${target}, ${count} (${why})`);
    await redis.logActivity?.({
      at: new Date().toISOString(),
      type: kind === "held" ? "sd-held" : "sd-released",
      userId: player,
      login,
      name: `@${login}`,
      detail: `${target} PR #${pr}, ${count}: ${why}`,
    });
  } catch {
    // Nothing to report through: the log itself may be what failed.
  }
}

export async function releaseHeldScores({
  cfg,
  redis,
  fetchImpl = fetch,
  log = console.error,
  readWindow = () => redis.readScoringWindow(),
  targets = null,
  // A SIGTERM: stop before the next author or entry. An entry already
  // submitted finishes its release first, and the rest stay held.
  shouldStop = () => false,
}) {
  const counts = freshRelease();
  const enabled = targets ? new Set(targets) : null;
  const authors = await redis.heldAuthors();
  if (authors.length === 0) return counts;
  const { endsAt } = await readWindow();

  for (const login of authors) {
    if (shouldStop()) break;
    let entries = null;
    try {
      entries = await redis.heldFor(login);
      const link = await redis.resolveGithubLink(login);
      if (!link) {
        counts.kept += entries.length;
        continue;
      }
      if (linkAfterClose(link, endsAt)) {
        counts.kept += entries.length;
        continue;
      }
      const ready = [];
      for (const { field, entry } of entries) {
        const atMs = entry && typeof entry.at === "string" ? Date.parse(entry.at) : NaN;
        if (!Number.isFinite(atMs)) {
          counts.unreadable++;
          counts.kept++;
          continue;
        }
        // A held entry records the repo its comment was read from. One whose
        // target is not that repo's is the misfiled score the comment pass
        // refuses (it can have been held before that check existed): it leaves
        // the hold as a drop and is never posted. An entry with no `repo`
        // cannot be judged and is released as before.
        // Its removal is handled per entry: a failure keeps this one entry
        // for the next tick and leaves the author's other entries to go on.
        if (typeof entry.repo === "string" && REPO_NAMES[entry.target] !== entry.repo) {
          try {
            await redis.releaseHeld(login, field);
          } catch (err) {
            counts.retried++;
            counts.kept++;
            log(`release: retrying next tick (${err.message})`);
            continue;
          }
          counts.released++;
          counts.misfiled++;
          await recordHeldEvent(redis, log, "released", {
            login, player: link.player, target: entry.target, pr: entry.pr, solved: entry.solved,
            why: `dropped: ${entry.repo} cannot score target ${entry.target}`,
          });
          continue;
        }
        if (enabled && !enabled.has(entry.target)) {
          counts.kept++;
          continue;
        }
        ready.push({ field, entry, atMs });
      }
      ready.sort((a, b) => a.atMs - b.atMs || (a.field < b.field ? -1 : a.field > b.field ? 1 : 0));
      for (let i = 0; i < ready.length; i++) {
        if (shouldStop()) {
          counts.kept += ready.length - i;
          break;
        }
        const { field, entry } = ready[i];
        // Exactly the scorer's contract: `repo` is a display name for the
        // admin list and is not sent. `login` is the link just resolved: the
        // scorer writes only while it still names this player.
        const { target, solved, pr, sha, at } = entry;
        try {
          const verdict = await submitScore(cfg, { player: link.player, login, target, solved, pr, sha, at }, fetchImpl);
          await redis.releaseHeld(login, field);
          counts.released++;
          counts[verdict.outcome]++;
          const why = verdict.outcome === "accepted" ? "scored" : verdict.reason ? `${verdict.outcome}: ${verdict.reason}` : verdict.outcome;
          await recordHeldEvent(redis, log, "released", { login, player: link.player, target, pr, solved, why });
        } catch (err) {
          counts.retried++;
          counts.kept += ready.length - i;
          log(`release: retrying next tick (${err.message})`);
          break;
        }
      }
    } catch (err) {
      counts.retried++;
      counts.kept += entries?.length ?? 0;
      log(`release: retrying next tick (${err.message})`);
    }
  }

  if (counts.released + counts.retried + counts.unreadable > 0) {
    const parts = Object.entries(counts)
      .filter(([, n]) => n > 0)
      .map(([name, n]) => `${n} ${name}`);
    log(`release: ${parts.join(", ")}`);
  }
  return counts;
}

export async function tick(cfg, state, deps = {}) {
  // `shouldStop` (a SIGTERM in main()) ends the tick at the next comment
  // boundary: the comments handled so far are marked seen, and the cursor
  // stops just before the first one not handled, as it does for a failed submit, so a
  // stop neither drops a score nor re-reads one already handled.
  const { fetchImpl = fetch, log = console.error, redis = null, shouldStop = () => false } = deps;
  // Every read below (freeze, targets, reset epoch, PR author links) is a
  // Redis read; main() refuses to start without a client, and a tick without
  // one must not guess.
  if (!redis) throw new Error("tick needs a Redis client");
  const nowIso = deps.nowIso ?? (() => new Date().toISOString());
  state.ingested ??= 0;
  state.dropped ??= 0;

  // A drop is worth a counter AND a description: "3 dropped" tells an
  // organizer something is wrong, `lastDrop` tells them where to look.
  const drop = (why, n = 1) => {
    state.dropped += n;
    state.lastDrop = why;
    state.lastDropAt = nowIso();
    log(why);
  };

  // The effective freeze, for the heartbeat only. The poller does not act on
  // it: every score goes to the scorer with its comment's time, and the
  // scorer judges the window and the freeze AT that time (ADR 67). Holding
  // the cursor here would be wrong both ways — a comment posted before the
  // pause and read during it must still score, and one posted during it must
  // not score after the resume. Read before the target list so even the
  // unreadable-targets heartbeat below carries the real value.
  const paused = await redis.isPaused();

  // Resolve THIS TICK's target list before anything else touches state or
  // Redis. With no admin override this is the app's full six-target
  // catalogue, but a transport error or an unparseable stored value must not
  // be treated as "poll nothing" (silently going dark) or "poll all six"
  // (silently widening scope back open) — either is a wrong guess dressed up
  // as a safe default. So a failure here fails the WHOLE tick closed: no
  // repo is polled, no cursor moves, and the heartbeat says why. This is
  // deliberately unlike the isPaused/getResetAt reads, which fail open/silent
  // because a miss there already has its own safe direction.
  let targets;
  try {
    targets = await redis.getSecureDevTargets();
  } catch (err) {
    await writeStatusSafely(redis, log, {
      lastPollAt: nowIso(),
      ingested: state.ingested,
      dropped: state.dropped,
      lastDrop: state.lastDrop ?? null,
      reposPolled: 0,
      paused,
      lastError: `targets unreadable: ${err.message}`,
    });
    return state;
  }

  // Master-reset epoch: when it advances, drop the cursor so this poll
  // re-reads from scratch; the caller persists `state` after this tick.
  if (redis.getResetAt) {
    const resetAt = await redis.getResetAt();
    if (resetAt && resetAt !== state.resetAt) {
      state.repos = {};
      state.resetAt = resetAt;
    }
  }
  // Dropping the cursor re-reads EVERY bot comment, including the ones scored
  // before the reset — and the seen-set that would have deduped them was just
  // cleared, so without this the scorer re-banks them and the wipe un-wipes
  // itself one poll later (#551). The epoch is the watermark the loop below
  // applies: a comment last edited before it is the past the organizer wiped.
  const resetMs = resetEpochMs(state.resetAt);

  // The scoring window, read at most once per tick and only when a link has to
  // be judged against the close. A failed read is memoized too: every caller
  // this tick treats it as "cannot judge" and retries next tick.
  let windowRead = null;
  const readWindow = () => (windowRead ??= redis.readScoringWindow());

  // Before the comment pass: a held score is older than any comment this tick
  // reads, and the scorer keeps a solve's first-posted time, so it must reach
  // the scorer first. A failure of the step itself leaves every held score in
  // place for the next tick and must not stop the poll.
  try {
    const released = await releaseHeldScores({ cfg, redis, fetchImpl, log, readWindow, targets, shouldStop });
    state.ingested += released.accepted;
    if (released.rejected > 0) {
      drop(`release: ${released.rejected} held score${released.rejected === 1 ? "" : "s"} rejected (4xx), dropped`, released.rejected);
    }
    if (released.misfiled > 0) {
      drop(`release: ${released.misfiled} held score${released.misfiled === 1 ? "" : "s"} for a target other than its repo's, dropped`, released.misfiled);
    }
  } catch (err) {
    log(`release: skipped this tick (${err.message})`);
  }

  let reposPolled = 0;
  let lastError = null;
  for (const target of targets) {
    if (shouldStop()) break;
    reposPolled++;
    const repo = REPO_NAMES[target];
    const rs = repoState(state, repo);
    let result;
    try {
      result = await fetchNewScoreComments(cfg, repo, rs, fetchImpl);
    } catch (err) {
      log(`poll ${repo}: ${err.message}`);
      lastError = err.message;
      continue;
    }
    let stopAt;
    const tally = freshTally();
    // Authors with a comment that failed this tick (lowercased). Their later
    // comments wait for it: the scorer keeps a solve's first time, so a newer
    // one posted, or held and released, before the older retry would keep the
    // newer comment's time for good. They stay unseen, and the cursor stops at
    // the first failure, so next tick reads them again in order.
    const failedAuthors = new Set();
    for (const c of result.comments) {
      if (shouldStop()) {
        stopAt ??= c.updated_at;
        break;
      }
      // Keyed on the comment REVISION, not its id — the workflow upserts one
      // comment per target, so the id alone made a re-scored PR unreachable.
      if (!markSeen(rs, c.id, c.updated_at)) {
        tally.duplicate++;
        continue;
      }
      // After markSeen on purpose: a pre-reset revision is skipped ONCE and
      // then deduped like any other, while a re-run that edits the comment
      // past the epoch is a new revision key and lands as normal. An
      // unparseable `updated_at` compares NaN < x → false, so it is ingested
      // rather than lost.
      if (resetMs !== null && Date.parse(c.updated_at) < resetMs) {
        tally.preReset++;
        continue;
      }
      // Parsed against every known target, not only the enabled ones, so a
      // marker naming another target reaches the repo check below and is
      // reported as misfiled rather than as unreadable. Whatever passes that
      // check names this repo's target, which is enabled.
      const payload = parseScoreComment(c.body, { targets: KNOWN_TARGETS });
      if (!payload) {
        // A marker that is PRESENT and unusable is a real loss — the workflow
        // meant to report a score and the poller cannot read it. A comment
        // with no marker is just a comment.
        if (hasScoreMarker(c.body)) {
          tally.invalid++;
          drop(`submit ${repo}: comment ${c.id} carries an unusable ctf-score marker, dropped`);
        } else {
          tally.noMarker++;
        }
        continue;
      }
      // The marker's target must be this repo's. Each repo's workflow names its
      // own target, so a mismatch is a workflow copied into the wrong repo, and
      // scoring it would credit another target's challenges. Final, like any
      // other unusable marker: re-reading the comment cannot change it.
      if (payload.target !== target) {
        tally.invalid++;
        drop(`submit ${repo}: comment ${c.id} scores target ${payload.target}, not ${target}, dropped`);
        continue;
      }
      // The verdict's own time: the judge's judgedAt, unless it is missing
      // (an older scorer image) or later than the comment, which no honest
      // run produces. updated_at has whole-second precision, so a judgedAt in
      // the same second as the comment is not later. updated_at alone is not the verdict's time: the
      // workflow also edits the comment without judging (the cooldown note),
      // and that edit would carry a frozen, pre-start or pre-reset verdict
      // into a live window.
      const at =
        payload.judgedAt !== null && !(Date.parse(payload.judgedAt) >= Date.parse(c.updated_at) + 1000) ? payload.judgedAt : c.updated_at;
      if (resetMs !== null && Date.parse(at) < resetMs) {
        tally.preReset++;
        continue;
      }
      const authorKey = String(payload.author).toLowerCase();
      if (failedAuthors.has(authorKey)) {
        rs.seen = rs.seen.filter((k) => k !== seenKey(c.id, c.updated_at));
        stopAt ??= c.updated_at;
        tally.retried++;
        continue;
      }
      try {
        // The verdict's time (above): the scorer times the solve by it and
        // judges the window and the freeze at it. A marker field named `at`
        // is never read.
        // Resolved inside the try so a Redis error un-marks the comment like
        // a transient submit failure: the next poll retries it.
        // A link made at or after the close is no link: the score is held
        // (unclaimed), the same verdict the release step gives it.
        const link = await redis.resolveGithubLink(payload.author);
        if (!link || linkAfterClose(link, (await readWindow()).endsAt)) {
          await redis.holdScore(payload.author, seenKey(c.id, c.updated_at), {
            target: payload.target, solved: payload.solved, pr: payload.pr, sha: payload.sha, at, repo,
          });
          tally.held++;
          // A late link is a link, just one that cannot release the score, and
          // a link with no recorded time counts as late (linkAfterClose): the
          // admin row says which, so Support does not ask a linked player to
          // link again, nor state a time nobody recorded.
          const why = !link
            ? "waiting for the author to link GitHub"
            : link.linkedAt == null
              ? "the author's GitHub link has no recorded time, so it counts as made after scoring closed"
              : "the author linked GitHub at or after scoring closed";
          await recordHeldEvent(redis, log, "held", { ...payload, login: authorKey, why });
          continue;
        }
        // An older score for the same author and target still held (its
        // release failed this tick, the step was skipped, or the link landed
        // after the release step ran) goes first: the scorer keeps a solve's
        // first-posted time, so posting this one now would replace the older
        // comment's time for good. Hold it behind the older one; the release
        // step posts both, oldest first. An entry with no readable time never
        // releases, so it does not hold anything back.
        const waiting = (await redis.heldFor(payload.author)).some(
          ({ entry }) => entry?.target === payload.target && typeof entry.at === "string" && Number.isFinite(Date.parse(entry.at)),
        );
        if (waiting) {
          await redis.holdScore(payload.author, seenKey(c.id, c.updated_at), {
            target: payload.target, solved: payload.solved, pr: payload.pr, sha: payload.sha, at, repo,
          });
          tally.held++;
          await recordHeldEvent(redis, log, "held", { ...payload, login: authorKey, why: "an older held score for this target goes first" });
          continue;
        }
        const player = link.player;
        // The login goes as the one `player` was resolved from: the scorer
        // writes only while that link still names this player, and answers
        // 503 (retried here, re-resolved next tick) once it moved.
        const { author: _login, judgedAt: _judgedAt, ...rest } = payload;
        const verdict = await submitScore(cfg, { player, login: authorKey, ...rest, at }, fetchImpl);
        if (verdict.outcome === "accepted") {
          state.ingested++;
          tally.ingested++;
        } else if (verdict.outcome === "refused") {
          tally.refused++;
          log(`submit ${repo}#${payload.pr}: refused (${verdict.reason}), not scored`);
        } else {
          tally.rejected++;
          drop(`submit ${repo}#${payload.pr}: rejected (4xx), dropped`);
        }
      } catch (err) {
        // Retry next tick: drop THIS revision's key, not every key sharing
        // the comment's id.
        rs.seen = rs.seen.filter((k) => k !== seenKey(c.id, c.updated_at));
        failedAuthors.add(authorKey);
        stopAt ??= c.updated_at; // record first failure's timestamp
        lastError = err.message;
        tally.retried++;
        log(`submit ${repo}#${payload.pr}: ${err.message}`);
      }
    }
    const summary = summarize(repo, tally);
    if (summary) log(summary);
    // advance cursor to first failure or to full batch, reset etag if any failure
    rs.since = stopAt ? oneSecondBefore(stopAt) : result.cursor.since;
    rs.etag = stopAt ? null : result.cursor.etag;
  }

  // A stopped tick skips the heartbeat: the cursor save that follows is what
  // the stop grace period is budgeted for, and a stale heartbeat is harmless.
  if (shouldStop()) return state;
  await writeStatusSafely(redis, log, {
    lastPollAt: nowIso(),
    ingested: state.ingested,
    dropped: state.dropped,
    lastDrop: state.lastDrop ?? null,
    reposPolled,
    paused,
    lastError,
  });
  return state;
}

// Exported for the tests: every collaborator is injectable so main() can be
// exercised WITHOUT a real env, Redis, GitHub, or an unstoppable poll loop.
//
// config-v2 (#386): sync no longer decides "am I enabled" — that used to be
// a module key in the old bind-mounted YAML config, and loadConfig could
// return null for "nothing to poll" (a quiz-only event). Now whether sync
// runs at all is the compose profile's call: if this container is up, it
// polls. The only thing left to guard against is a genuinely broken config
// (GITHUB_ORG unset, a missing secret, ...), which loadConfig reports by
// throwing — caught here so it is a clean, named refusal at startup rather
// than an uncaught rejection.
export async function main(deps = {}) {
  const {
    load = loadConfig,
    log = console.log,
    logErr = console.error,
    readState = loadState,
    retireFile = retireStateFile,
    makeRedisImpl = makeRedis,
    runTick = tick,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    exit = process.exit,
    onStop = (fn) => {
      process.once("SIGTERM", fn);
      process.once("SIGINT", fn);
    },
    redisWaitMs = 2000,
    redisWaitTries = 30,
  } = deps;

  let cfg;
  try {
    cfg = load();
  } catch (err) {
    logErr(`ctf-sync: ${err.message}`);
    return exit(1);
  }

  const redis = makeRedisImpl();
  if (!redis) {
    logErr("ctf-sync: Secure Development needs Redis to attribute PRs to players");
    return exit(1);
  }

  // One stop handler for the whole run, registered before the Redis wait and
  // the state load: until the first tick there is nothing to save, so a stop
  // then exits at once. After that, a stop during a tick ends it at its next
  // comment (tick's `shouldStop`) and the loop saves the cursor; one between
  // ticks exits at once if the cursor is saved, or retries the save first.
  let starting = true;
  let stopping = false;
  let idle = false;
  let saved = true;
  let finalSave = null;
  let saveAndExit = null;
  onStop(() => {
    if (stopping) return;
    stopping = true;
    if (starting || (idle && saved)) {
      logErr("ctf-sync: stopping");
      exit(0);
      return;
    }
    if (!idle) return;
    finalSave = saveAndExit();
    // Awaited by the loop once its sleep returns; this only keeps the
    // rejection from reading as unhandled before then.
    finalSave.catch(() => {});
  });

  // A refusal (v1 data, an unknown schema) is final. Anything else is Redis
  // not answering yet, usually srh still starting next to this container: wait
  // it out with its own log line, so a slow start never reads like the v1-data
  // refusal, and give up only after redisWaitTries.
  for (let attempt = 1; ; attempt++) {
    try {
      await redis.ensureCompatible();
      break;
    } catch (err) {
      if (err instanceof IncompatibleRedisError) {
        logErr(`ctf-sync: Redis compatibility check failed: ${err.message}`);
        return exit(1);
      }
      if (attempt >= redisWaitTries) {
        logErr(`ctf-sync: Redis did not answer after ${attempt} tries: ${err.message}`);
        return exit(1);
      }
      if (stopping) return;
      if (attempt === 1 || attempt % 10 === 0) logErr(`ctf-sync: waiting for Redis (${err.message}), retrying`);
      await sleep(redisWaitMs);
      if (stopping) return;
    }
  }

  // No static repo count here any more: which of the six targets get polled
  // is decided per tick from Redis (config-v2), so a count printed once at
  // startup would just be stale the moment an organizer changes it in /admin.
  logErr(`ctf-sync: polling ${cfg.org} every ${cfg.pollIntervalMs}ms`);
  // Where the durable state lives (ADR 64): in `ctf:sync:state`, next to the
  // scores; the file is read at most once, as a migration seed. `logErr` so a
  // state repair lands in the same stream as the poller's other operational
  // lines — a warning nobody sees is the silent repair this guards against
  // (#63).
  const state = await loadDurableState(cfg, redis, { readState, retire: retireFile, logErr, sleep });
  const persist = async () => {
    try {
      await redis.writePollState(state);
      return true;
    } catch (err) {
      // Not fatal: the in-memory state stays authoritative for this process
      // and the next tick writes again. Only a restart before a write lands
      // rewinds the cursor to the last one that did; the re-read that causes
      // counts no point twice, but can bring back a solve a per-contestant
      // reset removed since (see loadDurableState).
      logErr(`ctf-sync: could not save poll state to Redis (${SYNC_STATE_KEY}): ${err.message} — retrying next tick`);
      return false;
    }
  };

  // There is no next tick to retry a failed save: try a few more times, or
  // the next start resumes from the older cursor and re-reads from there.
  saveAndExit = async () => {
    // Two retries keep the whole stop inside sync's 120 s grace period
    // (docker-compose.yml).
    for (let i = 0; !saved && i < 2; i++) {
      await sleep(1000);
      saved = await persist();
    }
    logErr(saved ? "ctf-sync: stopping" : "ctf-sync: stopping; the last poll cursor was not saved");
    return exit(0);
  };
  starting = false;
  if (stopping) return saveAndExit();

  for (;;) {
    idle = false;
    await runTick(cfg, state, { redis, shouldStop: () => stopping });
    saved = await persist();
    if (stopping) return saveAndExit();
    idle = true;
    const jitter = cfg.pollIntervalMs * 0.2 * (2 * Math.random() - 1);
    await sleep(cfg.pollIntervalMs + jitter);
    if (finalSave) return finalSave;
  }
}

/** The migration seed exists but could not be read (#508 review). */
class LegacyStateUnreadable extends Error {
  constructor(path, cause) {
    super(`cannot read ${path}: ${cause.message}`, { cause });
    this.path = path;
  }
}

/** The seed reached Redis but the file could not be moved aside (#508 review). */
class LegacyStateUnretired extends Error {
  constructor(path, cause) {
    super(`cannot move ${path} aside: ${cause.message}`, { cause });
    this.path = path;
  }
}

/**
 * Moves the legacy file aside once its contents are in Redis, or throws
 * LegacyStateUnretired so the caller holds. A file left at STATE_PATH is a
 * stale cursor: if Redis is later wiped, it would seed the key again and
 * resume from it instead of re-reading everything, so polling waits for the
 * move rather than proceeding with the file still there.
 */
function retireOrHold(path, retire, logErr, announce) {
  let moved;
  try {
    moved = retire(path);
  } catch (err) {
    throw new LegacyStateUnretired(path, err);
  }
  if (moved && announce) {
    logErr(`ctf-sync: migrated poll state from ${path} to Redis ${SYNC_STATE_KEY}; the file is now ${path}.migrated`);
  }
}

/**
 * Reads the poller's durable state from Redis before the first tick (ADR 64).
 *
 * FAIL DIRECTION: if Redis cannot be read, the poller HOLDS — it does not
 * tick, logs why on every attempt, and retries each poll interval until the
 * read succeeds. The alternative, starting from an empty cursor, re-reads
 * every score comment: no points are double-counted (the scorer writes with
 * HSETNX), but every Secure Development solve an organizer removed with a
 * per-contestant reset comes back, and /admin's ingested/dropped counters
 * restart at 0 — losing the only record of dropped scores. Holding costs
 * nothing: the comments stay on GitHub and are read once Redis answers, and
 * while Redis is unreadable the scorer could not have written a score anyway.
 * The stale heartbeat (`ctf:sync:status.lastPollAt`) is what shows it in
 * /admin and /health/deep; writing a fresh one here would hide the hold.
 *
 * A key that is ABSENT is different: that is a first boot, or the first boot
 * after upgrading from a build that kept state only on disk. Then an
 * existing state file seeds Redis once and is moved aside (`.migrated`), so a
 * later wipe of Redis — scores and cursor together — re-reads everything and
 * rebuilds the board, instead of resuming from a stale file cursor.
 */
async function loadDurableState(cfg, redis, { readState, retire, logErr, sleep }) {
  for (;;) {
    try {
      const raw = await redis.readPollState();
      if (raw !== null) {
        const state = parseState(raw, `Redis ${SYNC_STATE_KEY}`, { log: logErr });
        // A retry after a failed move lands here: the key is established, so
        // this finishes the migration (or is a no-op once the file is gone).
        retireOrHold(cfg.statePath, retire, logErr, true);
        return state;
      }
      let seed;
      try {
        seed = readState(cfg.statePath, { log: logErr, strict: true });
      } catch (err) {
        // A file that EXISTS but cannot be read is not a first boot: seeding
        // an empty cursor and retiring the file would re-ingest every score
        // comment for good. Hold, exactly as for an unreadable Redis.
        throw new LegacyStateUnreadable(cfg.statePath, err);
      }
      // Establish the key BEFORE the first tick, so the file can be retired
      // only once its contents are safely in Redis.
      await redis.writePollState(seed);
      const hadCursor = Object.keys(seed.repos).length > 0 || (seed.ingested ?? 0) > 0;
      retireOrHold(cfg.statePath, retire, logErr, hadCursor);
      return seed;
    } catch (err) {
      logErr(
        err instanceof LegacyStateUnreadable
          ? `ctf-sync: cannot read the legacy state file ${err.path} (${err.cause.message}) — not polling until it is readable or removed (seeding Redis with an empty cursor would re-ingest every score comment); retrying in ${cfg.pollIntervalMs}ms`
          : err instanceof LegacyStateUnretired
          ? `ctf-sync: poll state is in Redis ${SYNC_STATE_KEY}, but could not move ${err.path} aside (${err.cause.message}) — not polling until it is moved or deleted (a leftover file would re-seed a wiped Redis with a stale cursor); retrying in ${cfg.pollIntervalMs}ms`
          : `ctf-sync: cannot load poll state from Redis (${SYNC_STATE_KEY}): ${err.message} — not polling until it is readable (starting from an empty cursor would re-ingest every score comment); retrying in ${cfg.pollIntervalMs}ms`,
      );
      await sleep(cfg.pollIntervalMs);
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(`ctf-sync fatal: ${err.message}`);
    process.exit(1);
  });
}
