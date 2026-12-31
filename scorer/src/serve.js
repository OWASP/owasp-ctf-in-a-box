import { createServer } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { PLAYER_ID_RE } from "./player-id.js";
import { IncompatibleRedisError, createMemoryStore, createRedisStore, outsideScoringWindow, pausedAt } from "./store.js";

// Targets and challenge ids share the rubric charset (Redis key/field segments).
const SEGMENT = /^[a-z0-9][a-z0-9-]*$/;

// A GitHub login: the grammar judge.js and sync/src/parse.js accept for a
// score's author. It becomes a Redis key segment (the link key) here.
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}(?:\[bot\])?$/;

// A legitimate score payload is well under 1 KiB; 64 KiB is generous headroom.
// Callers are bearer-authed only, so this is defense-in-depth — a leaked token
// or a misbehaving CI job must not be able to buffer unbounded bytes in memory.
const MAX_BODY_BYTES = 64 * 1024;

/**
 * Constant-time bearer check (issue #48).
 *
 * The token is score-authoritative, and `!==` on a string returns as soon as
 * two bytes differ, so how long the comparison takes is a function of how much
 * of the token the caller already guessed.
 *
 * Both sides are SHA-256'd before the compare, rather than length-guarding and
 * comparing the raw values. Two reasons, and the second is the one that
 * matters: `timingSafeEqual` THROWS on a length mismatch, so it needs a guard
 * either way — and a length guard is itself an early return that leaks the
 * token's length. Digesting makes every comparison 32 bytes against 32 bytes,
 * so a caller learns nothing from the clock regardless of what they send.
 *
 * A missing header compares as the empty string rather than short-circuiting,
 * for the same reason.
 */
function bearerMatches(header, token) {
  const digest = (value) => createHash("sha256").update(String(value ?? ""), "utf8").digest();
  return timingSafeEqual(digest(header), digest(`Bearer ${token}`));
}

// How far ahead of the scorer's clock a score's `at` may be before it is
// treated as clock skew and replaced by now. GitHub's clock and the box's
// disagree by seconds, not minutes; a time further ahead is not a solve time
// anyone could have earned.
const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

/** The master-reset epoch (`resetAt`) as milliseconds, or null. The app
 *  writes epoch milliseconds; an ISO string is read too. Anything else is
 *  not a watermark, the same rule sync applies to the same field. */
function resetEpochMs(resetAt) {
  if (typeof resetAt !== "string" || resetAt === "") return null;
  const ms = /^\d+$/.test(resetAt) ? Number(resetAt) : Date.parse(resetAt);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The verdict on a score timed at `atMs`, judged against the event's settings
 * at that instant rather than at arrival: null to record it, `{ refused }`
 * for a final refusal sync drops for good, `{ retry: true }` for one it
 * re-presents next tick.
 *
 * A freeze with no recorded start is the one retry. Its start is unknown, so
 * refusing for good could throw away a score made before it; answering as
 * the arrival-time freeze did keeps the comment until the freeze lifts. The
 * window and reset refusals come first because they are final either way.
 */
export function judgeScoreTime(atMs, policy) {
  const resetMs = resetEpochMs(policy.resetAt);
  if (resetMs !== null && atMs < resetMs) {
    return { refused: "pre-reset", error: "the score predates the last master reset" };
  }
  if (outsideScoringWindow(atMs, policy.startsAt, policy.endsAt)) {
    return { refused: "outside-window", error: "the score was posted outside the scoring window" };
  }
  const since = policy.pausedSince ? Date.parse(policy.pausedSince) : NaN;
  if (policy.paused && !Number.isFinite(since)) return { retry: true };
  if (pausedAt(atMs, policy.paused, policy.pausedSince, policy.pauses)) {
    return { refused: "paused", error: "the score was posted while scoring was frozen" };
  }
  return null;
}

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

export function createHandler({
  rubric = null,
  store,
  token,
  now = () => new Date().toISOString(),
  work = { enter: () => true, leave() {} },
  onFeedTask = null,
}) {
  if (!token) throw new Error("refusing to start: set CTF_SCORE_BEARER_TOKEN or SCORER_TOKEN");
  // Without a rubric the board can only cover targets this process has seen
  // solves for — degenerate, but honest.
  const seenTargets = new Set();
  const targetsInPlay = () => (rubric ? [...rubric.targets.keys()] : [...seenTargets].sort());

  /**
   * When a score was earned, or the response refusing it.
   *
   * `at` is the score comment's GitHub time, which sync sends with every
   * score (ADR 67): the solve is timed by it, and the window, the freeze and
   * the reset epoch are judged at it, so a score that waited in a sync
   * backlog keeps its own time and one posted while scoring was closed stays
   * refused after it reopens. A sync that sends no `at` predates that rule
   * and keeps the arrival-time one: the effective freeze is checked now (503,
   * which sync retries) and the solve is timed now. Both reads fail open on a
   * store error, so a Redis blip never drops a live submission — see
   * store.js's isPaused and readScoringPolicy.
   */
  async function solveTime(at) {
    if (at === undefined || at === null) {
      // One settings snapshot answers both the arrival-time freeze and the
      // epoch the write checks against, so a reset cannot land between them:
      // a snapshot taken after the reset's first write sees its freeze, and
      // one taken before carries the old epoch, which the solve script then
      // refuses. A failed read falls back to isPaused (open on error) with no
      // epoch, which the solve script answers 503 once any reset has happened.
      const policy = await store.readScoringPolicy();
      const iso = now();
      const paused = policy
        ? policy.paused || outsideScoringWindow(Date.parse(iso), policy.startsAt, policy.endsAt)
        : await store.isPaused();
      if (paused) return { status: 503, body: { error: "scoring is paused" } };
      return { iso, resetAt: typeof policy?.resetAt === "string" ? policy.resetAt : "" };
    }
    let atMs = typeof at === "string" ? Date.parse(at) : NaN;
    if (!Number.isFinite(atMs)) return { status: 400, body: { error: "invalid at" } };
    const nowMs = Date.parse(now());
    if (atMs > nowMs + MAX_FUTURE_SKEW_MS) atMs = nowMs;
    const policy = await store.readScoringPolicy();
    const verdict = policy ? judgeScoreTime(atMs, policy) : null;
    if (verdict?.retry) return { status: 503, body: { error: "scoring is paused" } };
    if (verdict) return { status: 422, body: { error: verdict.error, refused: verdict.refused } };
    const resetAt = typeof policy?.resetAt === "string" ? policy.resetAt : "";
    return { iso: new Date(atMs).toISOString(), resetAt };
  }

  async function score(req, res) {
    if (!bearerMatches(req.headers.authorization, token)) return json(res, 401, { error: "unauthorized" });
    let body = "";
    let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        // 413 first, then kill the socket once the response is flushed so the
        // client stops streaming a body we will never read.
        res.writeHead(413, { "content-type": "application/json", connection: "close" });
        res.end(JSON.stringify({ error: `body exceeds ${MAX_BODY_BYTES} bytes` }), () => req.destroy());
        return;
      }
      body += chunk;
    }
    // From here on the request does store work, which a shutdown waits for;
    // a body still arriving is not (see createDrain). One that finishes
    // arriving after the shutdown began is refused with a 503, which sync
    // retries, so admitted work always fits the drain cap.
    if (!work.enter()) return json(res, 503, { error: "the scorer is stopping" });
    try {
      return await scoreBody(res, body);
    } finally {
      work.leave();
    }
  }

  async function scoreBody(res, body) {
    let data;
    try {
      data = JSON.parse(body);
    } catch {
      return json(res, 400, { error: "body must be JSON" });
    }
    // The player id becomes a Redis field segment (`<player>:<challengeId>`).
    const { player, target, solved, at, login } = data ?? {};
    if (typeof player !== "string" || !PLAYER_ID_RE.test(player)) return json(res, 400, { error: "invalid player" });
    // The login sync resolved `player` from. Optional on the wire for a caller
    // that resolves no link (the acceptance and dev-stack seeds); sync always
    // sends it, and with it the write lands only while that link still names
    // the player.
    if (login !== undefined && (typeof login !== "string" || !GITHUB_LOGIN.test(login))) {
      return json(res, 400, { error: "invalid login" });
    }
    if (typeof target !== "string" || !SEGMENT.test(target)) return json(res, 400, { error: "invalid target" });
    if (rubric && !rubric.targets.has(target)) return json(res, 400, { error: `unknown target: ${target}` });
    if (!Array.isArray(solved) || solved.some((s) => typeof s !== "string")) {
      return json(res, 400, { error: "solved must be an array of strings" });
    }
    // Unknown ids are dropped, not fatal — a stale CI rubric must not lose the
    // rest of the batch. Without a rubric only the charset gate applies.
    const ids = [...new Set(solved)].filter((id) =>
      rubric ? rubric.pointsFor(target, id) !== undefined : SEGMENT.test(id),
    );
    const solvedAt = await solveTime(at);
    if (solvedAt.status) return json(res, solvedAt.status, solvedAt.body);
    // The reset check, the hold check, the link check and the write are one
    // script: a score timed before the CURRENT reset epoch answers 422
    // pre-reset (a reset that landed after the judge above read the
    // settings), a delete or unlink in progress, a link that changed since
    // sync resolved it, or an epoch that changed since the judge read it (or
    // that the judge could not read) answers 503 (sync retries and judges
    // again), a deleted player
    // 422 (final, ADR 67). A store error throws to the 500 below, so sync
    // retries and nothing is lost.
    // Captured BEFORE the score write: a master reset during scoring advances
    // the generation, and the async feed write below then refuses to restore a
    // pre-reset solve into the fresh event. A failed capture only skips the
    // cosmetic feed line; it never fails the score.
    let feedGeneration = null;
    if (rubric && ids.length > 0 && typeof store.getFeedGeneration === "function") {
      try {
        feedGeneration = await store.getFeedGeneration();
      } catch (err) {
        const label = err instanceof Error ? err.message : "non-Error throw";
        console.error(`[recent-solves] feed generation read failed: ${label}`);
      }
    }
    const written = await store.recordSolves(target, player, ids, solvedAt.iso, login ?? "", solvedAt.resetAt);
    const verdict = typeof written === "string" ? written : written.verdict;
    const added = typeof written === "string" ? [] : written.added;
    if (verdict === "pre-reset") {
      return json(res, 422, { error: "the score predates the last master reset", refused: "pre-reset" });
    }
    if (verdict === "stale") return json(res, 503, { error: "the master reset changed while the score was judged" });
    if (verdict === "pending") return json(res, 503, { error: "player scores on hold" });
    if (verdict === "unlinked") return json(res, 503, { error: "the login no longer links to this player" });
    if (verdict === "deleted") return json(res, 422, { error: "player deleted", refused: "player-deleted" });
    if (!rubric) seenTargets.add(target);
    res.writeHead(202).end();
    // The projector feed: only newly banked solves become lines, storing the
    // team id so display names resolve live on the board. Cosmetic and
    // fail-open: the score is acknowledged immediately (202) so feed writes
    // never delay a scoring response.
    if (
      rubric &&
      added.length > 0 &&
      feedGeneration !== null &&
      typeof store.getTeamForPlayer === "function" &&
      typeof store.recordRecentSolves === "function"
    ) {
      const task = (async () => {
        try {
          const team = await store.getTeamForPlayer(player);
          if (team) {
            await store.recordRecentSolves(
              added.map((id) => ({
                target,
                id,
                points: rubric.pointsFor(target, id) ?? 0,
                at: solvedAt.iso,
                teamId: team.slug,
                teamCreatedAt: team.createdAt,
              })),
              feedGeneration,
            );
          }
        } catch (err) {
          const label = err instanceof Error ? err.message : "non-Error throw";
          console.error(`[recent-solves] secure-development feed write failed: ${label}`);
        }
      })();
      if (typeof onFeedTask === "function") {
        onFeedTask(task);
      }
    }
  }

  return async (req, res) => {
    try {
      if (req.method === "POST" && req.url === "/score") return await score(req, res);
      const [path, query] = req.url.split("?");
      if (req.method === "GET" && path === "/leaderboard") {
        const allSeries = new URLSearchParams(query).get("series") === "all";
        const board = await buildLeaderboard({ store, rubric, targets: targetsInPlay(), allSeries });
        return json(res, 200, {
          leaderboard: board.entries,
          series: board.series,
          teams: board.teams,
          teamSeries: board.teamSeries,
          catalog: board.catalog,
        });
      }
      // The live challenge catalogue the app's /challenges page prefers over
      // its static per-app cards.
      //
      // This route did not exist for a long time while the app asked for it
      // on every render: `getChallengeCatalog()` fetched it, got a 404, logged
      // an error and fell back to the static counts. The fallback is correct,
      // so nothing looked broken — but the error fired on every request, which
      // is exactly the noise that hides a real one during an event.
      //
      // `owasp` goes out as the bare CODE, not a code/label/link object. The
      // rubric knows the code; how to name and link a category is the app's
      // business (apps/web/src/lib/owasp.ts). Sending presentation strings
      // from here would put OWASP's taxonomy in two repos.
      //
      // Degenerate mode (serve with no rubric) has no per-challenge metadata
      // at all, so this reports an empty catalogue rather than 404ing: "this
      // deployment has no catalogue" is a different answer from "this route
      // does not exist", and the app's `challenges.length === 0` guard already
      // treats the former as "stay on the static cards".
      if (req.method === "GET" && req.url.split("?")[0] === "/challenges") {
        const challenges = rubric
          ? targetsInPlay().flatMap((target) =>
              (rubric.targets.get(target)?.challenges ?? []).map((c) => ({
                app: target,
                id: c.id,
                name: c.name,
                points: c.points,
                owasp: c.owasp ?? null,
              })),
            )
          : [];
        const counts = {};
        for (const c of challenges) counts[c.app] = (counts[c.app] ?? 0) + 1;
        return json(res, 200, { challenges, counts, total: challenges.length });
      }
      if (req.method === "GET" && req.url === "/healthz") return json(res, 200, { ok: true });
      res.writeHead(404).end();
    } catch (err) {
      if (!res.headersSent) json(res, 500, { error: err.message });
    }
  };
}

// Earlier solve wins ties; a player with no counted solves sorts last.
function compareLastSolve(a, b) {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

// Same-timestamp solves need a deterministic secondary order so the series is
// reproducible: challenge id first, then target (a solve's id is only unique
// within its target).
function compareSolve(a, b) {
  if (a.at !== b.at) return a.at < b.at ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  if (a.target !== b.target) return a.target < b.target ? -1 : 1;
  return 0;
}

// Top-N players charted in the score-over-time series (CTFd-style "top
// players" line chart) — same cap the app's chart renders. The leaderboard
// page asks for every history instead (`?series=all`) and picks its own ten:
// its ranking also counts the other modules, hint spend and team adjustments,
// none of which the scorer knows.
const SERIES_TOP_N = 10;

// Aggregates the solves hashes into the exact GET /leaderboard shape the app's
// lambda source parses (apps/web/src/lib/leaderboard/lambda.ts):
// { leaderboard: [{ rank, player, points, lastSolveAt, apps: { <target>:
//   { solved, total, solvedIds } } }], catalog: { <target>: [{ id, name,
//   points, owasp }] } }. `solvedIds` (per entry and per team) and the
//   top-level `catalog` let the app show WHICH flags are solved, not just
//   counts — ids join to catalog entries. `catalog` is `{}` without a rubric
//   (degenerate mode has no per-challenge metadata).
//   With a rubric, points and totals come from it and
// foreign ids (not in the rubric) are skipped so solved never exceeds total;
// without one, every solve is 1 point and a target's total is the count of
// distinct solved ids seen for it across all players.
//
// Also returns `series`: the cumulative-score-over-time history for the top
// SERIES_TOP_N players by final score (same ranking as `entries`), or for
// every player with `allSeries` (`teamSeries` likewise), for the
// app's leaderboard line chart. Points require a rubric — without one there is
// no per-challenge score to accumulate, so `series` is empty.
export async function buildLeaderboard({ store, rubric, targets, allSeries = false }) {
  const seriesCap = allSeries ? Infinity : SERIES_TOP_N;
  const players = new Map(); // player -> { points, lastSolveAt, perTarget: Map, solves: [] }
  const totals = new Map(); // target -> total challenge count
  for (const target of targets) {
    const solves = await store.getSolves(target);
    const known = rubric?.targets.get(target);
    const distinct = new Set();
    for (const [field, at] of Object.entries(solves)) {
      const i = field.indexOf(":");
      if (i < 1) continue;
      const player = field.slice(0, i);
      const id = field.slice(i + 1);
      const points = known ? known.points.get(id) : 1;
      if (points === undefined) continue;
      distinct.add(id);
      let a = players.get(player);
      if (!a) players.set(player, (a = { points: 0, lastSolveAt: null, perTarget: new Map(), solves: [] }));
      a.points += points;
      if (a.lastSolveAt === null || at > a.lastSolveAt) a.lastSolveAt = at;
      a.perTarget.set(target, (a.perTarget.get(target) ?? 0) + 1);
      a.solves.push({ at, id, target, points });
    }
    totals.set(target, known ? known.challenges.length : distinct.size);
  }

  const entries = [...players.entries()].map(([player, a]) => ({
    player,
    points: a.points,
    lastSolveAt: a.lastSolveAt,
    apps: Object.fromEntries(
      targets.map((t) => [
        t,
        {
          solved: a.perTarget.get(t) ?? 0,
          total: totals.get(t),
          solvedIds: a.solves.filter((s) => s.target === t).map((s) => s.id),
        },
      ]),
    ),
  }));
  entries.sort(
    (x, y) =>
      y.points - x.points ||
      compareLastSolve(x.lastSolveAt, y.lastSolveAt) ||
      (x.player < y.player ? -1 : x.player > y.player ? 1 : 0),
  );
  const ranked = entries.map((e, i) => ({ rank: i + 1, ...e }));

  const series = rubric
    ? ranked.slice(0, seriesCap).map(({ player }) => {
        const sorted = [...players.get(player).solves].sort(compareSolve);
        let cumulative = 0;
        return {
          player,
          points: sorted.map((s) => ({ t: s.at, score: (cumulative += s.points) })),
        };
      })
    : [];

  // Team rollup (additive — the individual `entries`/`series` above are
  // untouched). A team scores the UNION of its members' solves: a flag solved
  // by two members counts once, at the earliest `at` seen for it. Membership is
  // read fresh from the store, so a solve recorded before a player joined a team
  // still rolls in retroactively. Foreign ids were already dropped upstream (an
  // player only carries solves the rubric — or degenerate charset — accepted).
  const teamsData = await store.getTeams();
  const teamEntries = teamsData.map((team) => {
    const union = new Map(); // `${target}:${id}` -> { at (min), id, target, points }
    for (const member of team.members) {
      const a = players.get(member);
      if (!a) continue;
      for (const s of a.solves) {
        const key = `${s.target}:${s.id}`;
        const seen = union.get(key);
        if (!seen) union.set(key, { ...s });
        else if (s.at < seen.at) seen.at = s.at;
      }
    }
    let points = 0;
    let lastSolveAt = null;
    const perTarget = new Map();
    for (const it of union.values()) {
      points += it.points;
      if (lastSolveAt === null || it.at > lastSolveAt) lastSolveAt = it.at;
      perTarget.set(it.target, (perTarget.get(it.target) ?? 0) + 1);
    }
    return {
      slug: team.slug,
      name: team.name,
      captain: team.captain,
      members: team.members,
      points,
      lastSolveAt,
      apps: Object.fromEntries(
        targets.map((t) => [
          t,
          {
            solved: perTarget.get(t) ?? 0,
            total: totals.get(t),
            solvedIds: [...union.values()].filter((u) => u.target === t).map((u) => u.id),
          },
        ]),
      ),
      _union: [...union.values()],
    };
  });
  teamEntries.sort(
    (x, y) =>
      y.points - x.points ||
      compareLastSolve(x.lastSolveAt, y.lastSolveAt) ||
      (x.name < y.name ? -1 : x.name > y.name ? 1 : 0) ||
      // Names are not guaranteed unique (a team renamed before the app indexed
      // names keeps its old claim), and getTeams' order is SCAN order: the
      // slug makes the rank stable.
      (x.slug < y.slug ? -1 : x.slug > y.slug ? 1 : 0),
  );
  const rankedTeams = teamEntries.map((e, i) => ({ rank: i + 1, ...e }));

  const teamSeries = rubric
    ? rankedTeams.slice(0, seriesCap).map((tm) => {
        const sorted = [...tm._union].sort(compareSolve);
        let cumulative = 0;
        return {
          slug: tm.slug,
          name: tm.name,
          points: sorted.map((s) => ({ t: s.at, score: (cumulative += s.points) })),
        };
      })
    : [];

  const teams = rankedTeams.map(({ _union, ...rest }) => rest);

  // Per-target challenge catalogue (name/points/OWASP per id) — lets the app
  // render which flags are solved, not just counts. Present only with a rubric
  // (degenerate mode has no per-challenge metadata); ids join to the
  // `solvedIds` carried on each entry/team's `apps.<target>`.
  const catalog = rubric
    ? Object.fromEntries(
        targets
          .filter((t) => rubric.targets.get(t))
          .map((t) => [
            t,
            rubric.targets.get(t).challenges.map((c) => ({
              id: c.id,
              name: c.name,
              points: c.points,
              owasp: c.owasp ?? null,
            })),
          ]),
      )
    : {};

  return { entries: ranked, series, teams, teamSeries, catalog };
}

export function startServer({ port = 0, ...opts }) {
  const server = createServer(createHandler(opts));
  return new Promise((resolve) => server.listen(port, () => resolve(server)));
}

/** The port `serve()` listens on: PORT if set, else 4000.
 *
 *  Checked lexically, not by `Number()`: `Number("abc")` is NaN and
 *  `Number(" ")` is 0, and `listen()` turns either into an ephemeral port —
 *  the API would come up somewhere compose's port mapping does not point,
 *  with a "serving on :54321" line as the only clue. Refuse instead. */
function parsePort(raw) {
  if (raw === undefined || raw === "") return 4000;
  const text = typeof raw === "string" ? raw.trim() : "";
  const n = /^\d{1,5}$/.test(text) ? Number(text) : NaN;
  if (!Number.isInteger(n) || n > 65535) {
    throw new Error(`PORT must be an integer between 0 and 65535 (got ${JSON.stringify(raw)})`);
  }
  return n;
}

/** Runs the startup compatibility check, waiting out a Redis that is not
 *  answering yet (srh still starting) with its own log line, so a slow start
 *  never reads like the v1-data refusal. A refusal is rethrown at once; a
 *  Redis that never answers throws after `tries`. Resolves true once Redis
 *  answers, or false when `shouldStop` (a SIGTERM during the wait) ends it. */
export async function waitForCompatibleRedis(
  store,
  {
    log = console.error,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    waitMs = 2000,
    tries = 30,
    shouldStop = () => false,
  } = {},
) {
  for (let attempt = 1; ; attempt++) {
    try {
      await store.ensureCompatible();
      return true;
    } catch (err) {
      if (err instanceof IncompatibleRedisError) {
        throw new IncompatibleRedisError(`Redis compatibility check failed: ${err.message}`);
      }
      if (attempt >= tries) throw new Error(`Redis did not answer after ${attempt} tries: ${err.message}`);
      if (shouldStop()) return false;
      if (attempt === 1 || attempt % 10 === 0) log(`ctf-score-engine: waiting for Redis (${err.message}), retrying`);
      await sleep(waitMs);
      if (shouldStop()) return false;
    }
  }
}

/** SIGTERM handling for `score serve`: stop accepting connections and exit
 *  once the open ones end. A score already past its body read is waited for,
 *  even when its client has disconnected and the server has closed, up to
 *  `capMs`, which covers its policy read, the `isPaused()` fallback and its
 *  write at the store's 10 s request timeout each, with margin; the
 *  container's stop grace period (docker-compose.yml) must stay above it. No
 *  new score is admitted once the stop begins (`enter()` answers false). After
 *  `idleMs`, a connection with no score in progress (a stalled upload, a held
 *  keep-alive) no longer delays the exit. */
export function createDrain({
  exit,
  log,
  idleMs = 11_000,
  capMs = 35_000,
  setTimer = (fn, ms) => setTimeout(fn, ms).unref(),
}) {
  let busy = 0;
  let stopping = false;
  // Either lets the last score in progress end the process: the server has
  // closed (its callback follows connections, not handlers), or the idle
  // backstop has passed.
  let canEnd = false;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    exit(0);
  };
  return {
    work: {
      enter() {
        if (stopping) return false;
        busy++;
        return true;
      },
      leave() {
        busy--;
        if (canEnd && busy === 0) finish();
      },
    },
    stop(server) {
      if (stopping) return;
      stopping = true;
      log("ctf-score-engine: stopping");
      const end = () => {
        canEnd = true;
        if (busy === 0) finish();
      };
      server.close(end);
      server.closeIdleConnections?.();
      setTimer(end, idleMs);
      setTimer(finish, capMs);
    },
  };
}

/** Process entry for `score serve`: validates env, loads the rubric, picks
 *  the store (Redis via SRH when UPSTASH_REDIS_REST_URL is set, memory
 *  otherwise) and listens. `log` is injectable so tests can boot it quietly. */
export async function serve(
  env = process.env,
  {
    log = console.error,
    fetchImpl,
    onStop = (fn) => {
      process.once("SIGTERM", fn);
      process.once("SIGINT", fn);
    },
    exit = process.exit,
  } = {},
) {
  const token = env.CTF_SCORE_BEARER_TOKEN ?? env.SCORER_TOKEN;
  if (!token) throw new Error("refusing to start: set CTF_SCORE_BEARER_TOKEN or SCORER_TOKEN");
  const port = parsePort(env.PORT);
  // Loaded here, not at module load: the rubric parser's YAML dependency is
  // needed only by the process entry, so createHandler and judgeScoreTime
  // import without the scorer's node_modules (the app's live suite does).
  const { loadRubric } = await import("./rubric.js");
  const rubric = loadRubric(env.RUBRIC_DIR);
  const useRedis = Boolean(env.UPSTASH_REDIS_REST_URL);
  const store = useRedis ? createRedisStore({ url: env.UPSTASH_REDIS_REST_URL, token: env.UPSTASH_REDIS_REST_TOKEN, log, ...(fetchImpl ? { fetchImpl } : {}) }) : createMemoryStore();
  // One stop handler for the whole run, registered before the Redis wait: a
  // stop that lands before the server listens has nothing in flight and
  // exits at once; after that it drains (createDrain).
  let stopEarly = false;
  let stopServer = null;
  onStop(() => {
    if (stopServer) return stopServer();
    if (stopEarly) return;
    stopEarly = true;
    log("ctf-score-engine: stopping");
    exit(0);
  });
  if (useRedis && !(await waitForCompatibleRedis(store, { log, shouldStop: () => stopEarly }))) return null;
  const drain = createDrain({ exit, log });
  const server = await startServer({ rubric, store, token, port, work: drain.work });
  stopServer = () => drain.stop(server);
  log(
    `ctf-score-engine: serving on :${server.address().port} ` +
      `(${rubric ? `${rubric.targets.size} rubric target(s)` : "no rubric — degenerate mode"}, ` +
      `${useRedis ? "redis" : "memory"} store)`,
  );
  return server;
}
