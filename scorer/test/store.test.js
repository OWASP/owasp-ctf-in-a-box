import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  AUTH_USER_ROWS_KEY,
  RECENT_SCRIPT,
  RECENT_SOLVES_DATA_KEY,
  RECENT_SOLVES_GENERATION_KEY,
  RECENT_SOLVES_KEY,
  RECENT_SOLVES_MAX,
  RECENT_SOLVES_SEEN_KEY,
  RECORD_SOLVES_SCRIPT,
  SCHEMA_VERSION_KEY,
  CURRENT_SCHEMA_VERSION,
  createMemoryStore,
  createRedisStore,
  V1_FINGERPRINT_PATTERNS,
  scoreHoldKey,
  solvesKey,
} from "../src/store.js";

const T0 = "2026-08-14T10:00:00.000Z";
const T1 = "2026-08-14T11:00:00.000Z";

test("memory store keeps first-solve timestamps; replays no-op", async () => {
  const store = createMemoryStore();
  await store.recordSolves("dvwa", "octocat", ["sqli-low", "xss-dom"], T0);
  await store.recordSolves("dvwa", "octocat", ["sqli-low"], T1); // replay
  assert.deepEqual(await store.getSolves("dvwa"), {
    "octocat:sqli-low": T0,
    "octocat:xss-dom": T0,
  });
  assert.deepEqual(await store.getSolves("juice-shop"), {}); // targets isolated
});

test("memory store keeps the EARLIEST solve time whatever the arrival order (#821)", async () => {
  const store = createMemoryStore();
  await store.recordSolves("dvwa", "octocat", ["sqli-low"], T1);
  await store.recordSolves("dvwa", "octocat", ["sqli-low"], T0); // judged earlier, presented later
  await store.recordSolves("dvwa", "octocat", ["sqli-low"], T1);
  assert.deepEqual(await store.getSolves("dvwa"), { "octocat:sqli-low": T0 });
});

test("redis store: one EVAL of the solve script via SRH pipeline, bearer token", async (t) => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    calls.push({ url: String(url), opts });
    const commands = JSON.parse(opts.body);
    return new Response(JSON.stringify(commands.map(() => ({ result: "ok" }))), { status: 200 });
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  const store = createRedisStore({ url: "http://srh:80/", token: "redis-token" });
  assert.deepEqual(await store.recordSolves("dvwa", "octocat", ["sqli-low", "xss-dom"], T0), {
    verdict: "ok",
    added: [],
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "http://srh:80/pipeline");
  assert.equal(calls[0].opts.method, "POST");
  assert.equal(calls[0].opts.headers.authorization, "Bearer redis-token");
  assert.deepEqual(JSON.parse(calls[0].opts.body), [
    [
      "EVAL",
      RECORD_SOLVES_SCRIPT,
      5,
      "ctf:solves:dvwa",
      "ctf:score-hold:octocat",
      "ctf:auth:user",
      "ctf:link:github:",
      "ctf:admin:settings",
      "octocat",
      T0,
      "",
      String(Date.parse(T0)),
      "",
      "sqli-low",
      "xss-dom",
    ],
  ]);

  // With the login sync resolved the player from: its link key, lowercased.
  assert.deepEqual(await store.recordSolves("dvwa", "octocat", ["sqli-low"], T0, "OctoCat"), {
    verdict: "ok",
    added: [],
  });
  const [withLogin] = JSON.parse(calls[1].opts.body);
  assert.deepEqual(withLogin.slice(0, 8), [
    "EVAL",
    RECORD_SOLVES_SCRIPT,
    5,
    "ctf:solves:dvwa",
    "ctf:score-hold:octocat",
    "ctf:auth:user",
    "ctf:link:github:octocat",
    "ctf:admin:settings",
  ]);
  assert.deepEqual(withLogin.slice(8), ["octocat", T0, "octocat", String(Date.parse(T0)), "", "sqli-low"]);
  calls.length = 1;

  assert.deepEqual(await store.recordSolves("dvwa", "octocat", [], T1), { verdict: "ok", added: [] });
  assert.equal(calls.length, 1); // nothing to write, no round-trip
});

test("redis store: recordSolves passes the script's refusal verdicts through", async () => {
  for (const verdict of ["pending", "deleted", "unlinked", "pre-reset", "stale"]) {
    const store = createRedisStore({
      url: "http://srh:80",
      token: "redis-token",
      fetchImpl: async () => new Response(JSON.stringify([{ result: verdict }]), { status: 200 }),
    });
    assert.deepEqual(await store.recordSolves("dvwa", "octocat", ["sqli-low"], T0), { verdict, added: [] });
  }
});

test("redis store: a script error or an unknown verdict throws, never a verdict", async () => {
  const replying = (body) =>
    createRedisStore({
      url: "http://srh:80",
      token: "redis-token",
      fetchImpl: async () => new Response(JSON.stringify(body), { status: 200 }),
    });
  await assert.rejects(
    replying([{ error: "ERR Error running script" }]).recordSolves("dvwa", "octocat", ["sqli-low"], T0),
    /upstash: ERR Error running script/,
  );
  await assert.rejects(
    replying([{ result: 1 }]).recordSolves("dvwa", "octocat", ["sqli-low"], T0),
    /recordSolves: unexpected/,
  );
});

test("score-hold keys match the app's: ctf:score-hold:<id> and the ctf:auth:user rows hash", () => {
  assert.equal(scoreHoldKey("octocat"), "ctf:score-hold:octocat");
  // apps/web auth-store/keys.ts rowsKey(AUTH_PREFIX, "user"); the app pins the same literal.
  assert.equal(AUTH_USER_ROWS_KEY, "ctf:auth:user");
});

test("memory store: with a login, the write lands only while that login links to the player", async () => {
  const store = createMemoryStore();
  assert.deepEqual(await store.recordSolves("dvwa", "octocat", ["sqli-low"], T0, "octo"), { verdict: "unlinked", added: [] });
  store.links.set("octo", "hubot");
  assert.deepEqual(await store.recordSolves("dvwa", "octocat", ["sqli-low"], T0, "octo"), { verdict: "unlinked", added: [] });
  assert.deepEqual(await store.getSolves("dvwa"), {});
  store.links.set("octo", "octocat");
  assert.deepEqual(await store.recordSolves("dvwa", "octocat", ["sqli-low"], T0, "Octo"), {
    verdict: "ok",
    added: ["sqli-low"],
  });
  assert.deepEqual(await store.getSolves("dvwa"), { "octocat:sqli-low": T0 });
});

test("memory store: a score hold refuses the write — pending while the row exists, deleted after", async () => {
  const store = createMemoryStore();
  store.holds.add("octocat");
  store.users.add("octocat");
  assert.deepEqual(await store.recordSolves("dvwa", "octocat", ["sqli-low"], T0), { verdict: "pending", added: [] });
  assert.deepEqual(await store.getSolves("dvwa"), {});
  store.users.delete("octocat");
  assert.deepEqual(await store.recordSolves("dvwa", "octocat", ["sqli-low"], T0), { verdict: "deleted", added: [] });
  assert.deepEqual(await store.getSolves("dvwa"), {});
  assert.deepEqual(await store.recordSolves("dvwa", "hubot", ["sqli-low"], T0), { verdict: "ok", added: ["sqli-low"] });
  assert.deepEqual(await store.getSolves("dvwa"), { "hubot:sqli-low": T0 });
});

test("memory store: a score timed before the current reset epoch is pre-reset, whatever the hold and link, and one judged against another epoch is stale", async () => {
  const store = createMemoryStore();
  store.__setPolicy({ resetAt: String(Date.parse(T1)) });
  assert.deepEqual(await store.recordSolves("dvwa", "octocat", ["sqli-low"], T0), { verdict: "pre-reset", added: [] });
  assert.deepEqual(await store.recordSolves("dvwa", "octocat", ["sqli-low"], T0, "octo"), { verdict: "pre-reset", added: [] });
  assert.deepEqual(await store.getSolves("dvwa"), {});
  // At or after the epoch, the write lands only when judged against it.
  assert.deepEqual(await store.recordSolves("dvwa", "octocat", ["sqli-low"], T1), { verdict: "stale", added: [] });
  assert.deepEqual(await store.recordSolves("dvwa", "octocat", ["sqli-low"], T1, "", String(Date.parse(T1))), {
    verdict: "ok",
    added: ["sqli-low"],
  });
  // A non-numeric epoch is honoured only as the value the judge read.
  store.__setPolicy({ resetAt: "2026-08-14T10:30:00Z" });
  assert.deepEqual(await store.recordSolves("dvwa", "hubot", ["sqli-low"], T1, "", "older"), { verdict: "stale", added: [] });
  assert.deepEqual(await store.recordSolves("dvwa", "hubot", ["sqli-low"], T1, "", "2026-08-14T10:30:00Z"), {
    verdict: "ok",
    added: ["sqli-low"],
  });
});

test("redis store: HGETALL parses the flat field/value array", async (t) => {
  const bodies = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, opts) => {
    bodies.push(JSON.parse(opts.body));
    return new Response(
      JSON.stringify([{ result: ["octocat:sqli-low", T0, "hubot:xss-dom", T1] }]),
      { status: 200 },
    );
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  const store = createRedisStore({ url: "http://srh:80", token: "redis-token" });
  assert.deepEqual(await store.getSolves("dvwa"), {
    "octocat:sqli-low": T0,
    "hubot:xss-dom": T1,
  });
  assert.deepEqual(bodies, [[["HGETALL", "ctf:solves:dvwa"]]]);
});

test("redis store: HTTP failure and per-command errors throw", async (t) => {
  const realFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  globalThis.fetch = async () => new Response("boom", { status: 503 });
  await assert.rejects(
    createRedisStore({ url: "http://srh:80", token: "redis-token" }).getSolves("dvwa"),
    /upstash pipeline: HTTP 503/,
  );

  globalThis.fetch = async () =>
    new Response(JSON.stringify([{ error: "WRONGTYPE" }]), { status: 200 });
  await assert.rejects(
    createRedisStore({ url: "http://srh:80", token: "redis-token" }).getSolves("dvwa"),
    /upstash: WRONGTYPE/,
  );
});

test("redis store refuses to build without URL/token", () => {
  assert.throws(() => createRedisStore({ url: "", token: "" }), /UPSTASH_REDIS_REST_URL\/TOKEN/);
});

test("solvesKey matches the ctf:solves:<target> data model", () => {
  assert.equal(solvesKey("juice-shop"), "ctf:solves:juice-shop");
});

test("memory store getTeams: [] by default, returns seeded teams with sorted members", async () => {
  const empty = createMemoryStore();
  assert.deepEqual(await empty.getTeams(), []);

  const store = createMemoryStore({
    teams: [
      { slug: "red-team", name: "Red Team", captain: "octocat", members: ["hubot", "octocat"] },
      { slug: "blue-team", name: "Blue Team", captain: "hal9000", members: ["zeus", "ada"] },
    ],
  });
  assert.deepEqual(await store.getTeams(), [
    { slug: "red-team", name: "Red Team", captain: "octocat", members: ["hubot", "octocat"] },
    { slug: "blue-team", name: "Blue Team", captain: "hal9000", members: ["ada", "zeus"] },
  ]);
});

test("redis store getTeams: SCANs ctf:team:*:members, HGET/SMEMBERS per slug", async (t) => {
  const bodies = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, opts) => {
    const commands = JSON.parse(opts.body);
    bodies.push(commands);
    if (commands[0][0] === "SCAN") {
      return new Response(
        JSON.stringify([{ result: ["0", ["ctf:team:red-team:members", "ctf:team:blue-team:members"]] }]),
        { status: 200 },
      );
    }
    // HGET name, HGET captain, SMEMBERS for red-team, then blue-team
    return new Response(
      JSON.stringify(
        [
          { result: "Red Team" },
          { result: "octocat" },
          { result: ["octocat", "hubot"] },
          { result: "Blue Team" },
          { result: "hal9000" },
          { result: ["zeus", "ada"] },
        ],
      ),
      { status: 200 },
    );
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  const store = createRedisStore({ url: "http://srh:80", token: "redis-token" });
  assert.deepEqual(await store.getTeams(), [
    { slug: "red-team", name: "Red Team", captain: "octocat", members: ["hubot", "octocat"] },
    { slug: "blue-team", name: "Blue Team", captain: "hal9000", members: ["ada", "zeus"] },
  ]);
  assert.deepEqual(bodies[0], [["SCAN", "0", "MATCH", "ctf:team:*:members", "COUNT", 1000]]);
  assert.deepEqual(bodies[1], [
    ["HGET", "ctf:team:red-team", "name"],
    ["HGET", "ctf:team:red-team", "captain"],
    ["SMEMBERS", "ctf:team:red-team:members"],
    ["HGET", "ctf:team:blue-team", "name"],
    ["HGET", "ctf:team:blue-team", "captain"],
    ["SMEMBERS", "ctf:team:blue-team:members"],
  ]);
});

test("redis store getTeams: no teams -> []", async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify([{ result: ["0", []] }]), { status: 200 });
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  const store = createRedisStore({ url: "http://srh:80", token: "redis-token" });
  assert.deepEqual(await store.getTeams(), []);
});

test("redis store getTeams: falls back to slug when name is empty", async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, opts) => {
    const commands = JSON.parse(opts.body);
    if (commands[0][0] === "SCAN") {
      return new Response(
        JSON.stringify([{ result: ["0", ["ctf:team:nameless:members"]] }]),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify([{ result: null }, { result: "octocat" }, { result: ["octocat"] }]),
      { status: 200 },
    );
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });

  const store = createRedisStore({ url: "http://srh:80", token: "redis-token" });
  assert.deepEqual(await store.getTeams(), [
    { slug: "nameless", name: "nameless", captain: "octocat", members: ["octocat"] },
  ]);
});

test("scorer v1 fingerprint patterns match the shared fixture", async () => {
  const url = new URL("../../test/fixtures/v1-fingerprints.json", import.meta.url);
  const { patterns } = JSON.parse(await readFile(url, "utf8"));
  assert.deepEqual(V1_FINGERPRINT_PATTERNS, patterns);
});

test("redis store findKeysByPatterns: scans multiple patterns and pages, deduplicating keys", async () => {
  const calls = [];

  const pages = [
    ["7", ["ctf:user:alice", "ctf:user:bob"]],
    ["0", ["ctf:user:bob", "ctf:user:charlie"]],
    ["0", ["ctf:team:red"]],
  ];

  const store = createRedisStore({
    url: "http://srh:80",
    token: "redis-token",
    fetchImpl: async (_url, opts) => {
      const commands = JSON.parse(opts.body);
      calls.push(commands);

      return new Response(
        JSON.stringify([{ result: pages.shift() }]),
        { status: 200 },
      );
    },
  });

  const keys = await store.findKeysByPatterns([
    "ctf:user:*",
    "ctf:team:*",
  ]);

  assert.deepEqual(keys, [
    "ctf:user:alice",
    "ctf:user:bob",
    "ctf:user:charlie",
    "ctf:team:red",
  ]);

  assert.deepEqual(calls, [
    [["SCAN", "0", "MATCH", "ctf:user:*", "COUNT", 1000]],
    [["SCAN", "7", "MATCH", "ctf:user:*", "COUNT", 1000]],
    [["SCAN", "0", "MATCH", "ctf:team:*", "COUNT", 1000]],
  ]);
});


test("redis findKeysByPatterns: rejects malformed SCAN responses", async () => {
  for (const malformed of [null, ["invalid", []], ["0", null], ["0", ["not-a-valid-response", 42]]]) {
    const store = createRedisStore({
      url: "http://srh:80",
      token: "t",
      fetchImpl: async () =>
        new Response(JSON.stringify([{ result: malformed }]), { status: 200 }),
    });

    await assert.rejects(
      store.findKeysByPatterns(["ctf:user:*"]),
      /invalid Redis SCAN response/,
    );
  }
});

test("redis ensureCompatible: initializes a fresh Redis database", async () => {
  const calls = [];
  const store = createRedisStore({
    url: "http://srh:80",
    token: "t",
    fetchImpl: async (_url, opts) => {
      const commands = JSON.parse(opts.body);
      calls.push(commands[0]);
      const command = commands[0][0];
      const result = command === "GET" ? null
        : command === "SCAN" ? ["0", []]
        : command === "SET" ? "OK" : null;
      return new Response(JSON.stringify([{ result }]), { status: 200 });
    },
  });

  await store.ensureCompatible();
  assert.equal(calls[0][0], "GET");
  assert.deepEqual(calls.at(-1), ["SET", SCHEMA_VERSION_KEY, CURRENT_SCHEMA_VERSION, "NX"]);
});

test("redis ensureCompatible: accepts an existing v2 marker without scanning", async () => {
  let calls = 0;
  const store = createRedisStore({
    url: "http://srh:80",
    token: "t",
    fetchImpl: async () => {
      calls++;
      return new Response(JSON.stringify([{ result: "2" }]), { status: 200 });
    },
  });

  await store.ensureCompatible();
  assert.equal(calls, 1);
});

test("redis ensureCompatible: refuses recognizable v1 data", async () => {
  const store = createRedisStore({
    url: "http://srh:80",
    token: "t",
    fetchImpl: async (_url, opts) => {
      const command = JSON.parse(opts.body)[0];
      const result = command[0] === "GET" ? null
        : ["0", command[3] === "ctf:solves:*" ? ["ctf:solves:dvwa"] : []];
      return new Response(JSON.stringify([{ result }]), { status: 200 });
    },
  });

  await assert.rejects(store.ensureCompatible(), (error) => {
    assert.ok(
      error.message.includes(
        "Incompatible Redis data detected (matching fingerprint: ctf:solves:*). " +
        "Export required data, perform a master reset on v1, then deploy v2.",
      ),
    );
    assert.doesNotMatch(error.message, /ctf:solves:dvwa/);
    return true;
  });
});

test("redis ensureCompatible: accepts a v2 marker created during fingerprint scanning", async () => {
  let markerReads = 0;
  const store = createRedisStore({
    url: "http://srh:80",
    token: "t",
    fetchImpl: async (_url, opts) => {
      const command = JSON.parse(opts.body)[0];
      let result;

      if (command[0] === "GET") {
        markerReads++;
        result = markerReads === 1 ? null : "2";
      } else if (command[0] === "SCAN") {
        result = [
          "0",
          command[3] === "ctf:sd:held:*" ? ["ctf:sd:held:by:alice"] : [],
        ];
      }

      return new Response(JSON.stringify([{ result }]), { status: 200 });
    },
  });

  await store.ensureCompatible();
  assert.equal(markerReads, 2);
});

test("redis ensureCompatible: accepts a v2 marker created concurrently", async () => {
  const calls = [];
  let markerReads = 0;

  const store = createRedisStore({
    url: "http://srh:80",
    token: "t",
    fetchImpl: async (_url, opts) => {
      const command = JSON.parse(opts.body)[0];
      calls.push(command);

      let result;
      if (command[0] === "GET") {
        markerReads++;
        result = markerReads === 1 ? null : "2";
      } else if (command[0] === "SCAN") {
        result = ["0", []];
      } else if (command[0] === "SET") {
        result = null;
      }

      return new Response(JSON.stringify([{ result }]), { status: 200 });
    },
  });

  await store.ensureCompatible();

  assert.equal(markerReads, 2);
  assert.equal(calls.at(-2)[0], "SET");
  assert.deepEqual(calls.at(-1), ["GET", SCHEMA_VERSION_KEY]);
});

test("redis ensureCompatible: refuses unsupported schema versions", async () => {
  const store = createRedisStore({
    url: "http://srh:80",
    token: "t",
    fetchImpl: async () => new Response(JSON.stringify([{ result: "3" }]), { status: 200 }),
  });

  await assert.rejects(store.ensureCompatible(), /unsupported Redis schema version: 3/);
});

test("redis ensureCompatible: fails closed when Redis is unavailable", async () => {
  const store = createRedisStore({
    url: "http://srh:80",
    token: "t",
    fetchImpl: async () => { throw new Error("Redis unavailable"); },
  });

  await assert.rejects(store.ensureCompatible(), /Redis unavailable/);
});

// --- isPaused honors the scheduled scoring window (manual toggle OR window) ---
import { outsideScoringWindow, outsideWindow } from "../src/store.js";

// Mock a single HMGET [paused, scoringStartsAt, scoringEndsAt] reply.
function pausedFetch(row) {
  return async (_url, _opts) => new Response(JSON.stringify([{ result: row }]), { status: 200 });
}
const PAST = "2000-01-01T00:00:00.000Z";
const FUTURE = "2999-01-01T00:00:00.000Z";

test("outsideWindow: before start / after end / inside / unbounded / bad", () => {
  const now = Date.parse("2026-06-01T12:00:00Z");
  assert.equal(outsideWindow(now, FUTURE, null), true);   // before start
  assert.equal(outsideWindow(now, null, PAST), true);     // after end
  assert.equal(outsideWindow(now, PAST, FUTURE), false);  // inside
  assert.equal(outsideWindow(now, null, null), false);    // unbounded
  assert.equal(outsideWindow(now, "nope", "bad"), false); // unparseable ignored
});

// Shared differential corpus (issue #232): same cases run verbatim against
// apps/web's schedule-window.ts and sync/src/redis.js, so a <-><= flip
// surviving this suite's own hand-written cases still fails wherever the
// corpus DOES catch it, and vice versa — the three readers can't drift apart
// on the exact boundary instant without CI noticing.
test("outsideWindow: shared boundary-instant corpus", async (t) => {
  const url = new URL("../../test/fixtures/window-corpus.json", import.meta.url);
  const { cases } = JSON.parse(await readFile(url, "utf8"));
  // A floor at the committed row count: an emptied or truncated corpus would
  // otherwise run zero subtests here and pass.
  assert.ok(Array.isArray(cases) && cases.length >= 16, `window-corpus.json has ${cases?.length} rows, expected at least 16`);
  for (const { description, nowMs, startsAt, endsAt, expected } of cases) {
    await t.test(description, () => {
      assert.equal(outsideWindow(nowMs, startsAt, endsAt), expected);
    });
  }
});

// The scoring window's own corpus (#464): a start is REQUIRED — an absent or
// unparseable scoringStartsAt means the event has not launched. Same rows run
// against apps/web's schedule-window.ts and sync/src/redis.js.
test("outsideScoringWindow: shared scoring-window corpus (#464)", async (t) => {
  const url = new URL("../../test/fixtures/scoring-window-corpus.json", import.meta.url);
  const { cases } = JSON.parse(await readFile(url, "utf8"));
  // A floor at the committed row count: an emptied or truncated corpus would
  // otherwise run zero subtests here and pass.
  assert.ok(Array.isArray(cases) && cases.length >= 10, `scoring-window-corpus.json has ${cases?.length} rows, expected at least 10`);
  for (const { description, nowMs, startsAt, endsAt, expected } of cases) {
    await t.test(description, () => {
      assert.equal(outsideScoringWindow(nowMs, startsAt, endsAt), expected);
    });
  }
});

test("redis store isPaused: no scoringStartsAt means not launched, so paused (#464)", async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = pausedFetch([null, null, null]);
  t.after(() => { globalThis.fetch = realFetch; });
  const store = createRedisStore({ url: "http://srh:80", token: "t" });
  assert.equal(await store.isPaused(), true);
});

test("redis store isPaused: manual paused flag wins", async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = pausedFetch(["1", null, null]);
  t.after(() => { globalThis.fetch = realFetch; });
  const store = createRedisStore({ url: "http://srh:80", token: "t" });
  assert.equal(await store.isPaused(), true);
});

test("redis store isPaused: scheduled window (after end) pauses even without the manual flag", async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = pausedFetch([null, null, PAST]);
  t.after(() => { globalThis.fetch = realFetch; });
  const store = createRedisStore({ url: "http://srh:80", token: "t" });
  assert.equal(await store.isPaused(), true);
});

test("redis store isPaused: inside the window is not paused", async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = pausedFetch([null, PAST, FUTURE]);
  t.after(() => { globalThis.fetch = realFetch; });
  const store = createRedisStore({ url: "http://srh:80", token: "t" });
  assert.equal(await store.isPaused(), false);
});

test("redis store isPaused: fails OPEN when redis errors", async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("redis down"); };
  t.after(() => { globalThis.fetch = realFetch; });
  const store = createRedisStore({ url: "http://srh:80", token: "t" });
  assert.equal(await store.isPaused(), false);
});

// Fail-open is the right direction for the pause read, but silently is not:
// sync/src/redis.js logs the same failure, and an operator watching the
// scorer's stream must see a Redis outage too.
test("redis store isPaused: a failed read fails OPEN and is logged", async () => {
  const logs = [];
  const store = createRedisStore({
    url: "http://srh:80",
    token: "t",
    fetchImpl: async () => { throw new Error("redis down"); },
    log: (m) => logs.push(m),
  });
  assert.equal(await store.isPaused(), false);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /isPaused.*redis down/);
});

test("redis store: a hung backend times out instead of hanging the request", async () => {
  /** A fake fetch that settles only when its signal aborts. The ref'd timer
   *  does two jobs: it keeps the event loop alive (a real fetch holds a
   *  socket, but `AbortSignal.timeout`'s own timer is unref'd, so without it
   *  Node 22 drains the loop before the timeout fires and the test dies as
   *  "promise still pending"), and it fails the test fast if the abort never
   *  arrives. */
  const hangUntilAborted = (_url, { signal }) =>
    new Promise((_, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const giveUp = setTimeout(() => reject(new Error("fake backend: abort never arrived")), 5_000);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(giveUp);
          reject(signal.reason);
        },
        { once: true },
      );
    });
  const store = createRedisStore({ url: "http://srh:80", token: "t", fetchImpl: hangUntilAborted, timeoutMs: 20 });
  await assert.rejects(store.getSolves("dvwa"), /timeout/i);
});

// Same rule as sync/src/redis.js: a Redis error's "with args beginning with"
// tail echoes the caller's own arguments, which must never reach a log or an
// error body. The store keeps the error's Redis text and drops the echo.
test("redis store: a per-command error surfaces its Redis text, never its echoed arguments", async () => {
  const store = createRedisStore({
    url: "http://srh:80",
    token: "t",
    fetchImpl: async () =>
      new Response(JSON.stringify([{ error: "ERR unknown command 'hgetall', with args beginning with: 'ctf:solves:dvwa' 'sneaky' " }]), { status: 200 }),
  });
  await assert.rejects(store.getSolves("dvwa"), (err) => {
    assert.match(err.message, /ERR unknown command 'hgetall'/);
    assert.doesNotMatch(err.message, /sneaky|with args beginning with/);
    return true;
  });
});

test("redis store: a per-command error longer than 200 characters is capped", async () => {
  const store = createRedisStore({
    url: "http://srh:80",
    token: "t",
    fetchImpl: async () => new Response(JSON.stringify([{ error: `ERR ${"x".repeat(1000)}` }]), { status: 200 }),
  });
  await assert.rejects(store.getSolves("dvwa"), (err) => {
    assert.equal(err.message.replace(/^upstash: /, "").length, 200);
    return true;
  });
});

// --- the pause log: pausedAt and the scoring-policy read --------------------
import { pausedAt } from "../src/store.js";

// The manual freeze judged at an instant, not "right now": a Secure
// Development score is timed by its score comment, so the scorer has to know
// whether the freeze covered THAT instant. Same rows run against apps/web's
// schedule-window.ts and sync/src/redis.js.
test("pausedAt: shared pause-interval corpus", async (t) => {
  const url = new URL("../../test/fixtures/pause-interval-corpus.json", import.meta.url);
  const { cases } = JSON.parse(await readFile(url, "utf8"));
  assert.ok(cases.length > 0, "the corpus must not be empty");
  for (const { description, tMs, paused, pausedSince, pauses, expected } of cases) {
    await t.test(description, () => {
      assert.equal(pausedAt(tMs, paused, pausedSince, pauses), expected);
    });
  }
});

test("redis store readScoringPolicy: one HMGET + one LRANGE, decoded", async () => {
  let sent;
  const store = createRedisStore({
    url: "http://srh:80",
    token: "t",
    fetchImpl: async (_url, opts) => {
      sent = JSON.parse(opts.body);
      return new Response(
        JSON.stringify([
          { result: ["1", "2026-08-14T10:30:00.000Z", "2026-08-14T09:00:00.000Z", "2026-08-14T18:00:00.000Z", "1755160000000"] },
          { result: ['{"from":"2026-08-14T10:00:00.000Z","to":"2026-08-14T10:10:00.000Z"}'] },
        ]),
        { status: 200 },
      );
    },
  });
  assert.deepEqual(await store.readScoringPolicy(), {
    paused: true,
    pausedSince: "2026-08-14T10:30:00.000Z",
    startsAt: "2026-08-14T09:00:00.000Z",
    endsAt: "2026-08-14T18:00:00.000Z",
    resetAt: "1755160000000",
    pauses: ['{"from":"2026-08-14T10:00:00.000Z","to":"2026-08-14T10:10:00.000Z"}'],
  });
  assert.deepEqual(sent, [
    ["HMGET", "ctf:admin:settings", "paused", "pausedSince", "scoringStartsAt", "scoringEndsAt", "resetAt"],
    ["LRANGE", "ctf:admin:pauses", 0, -1],
  ]);
});

test("redis store readScoringPolicy: absent fields decode as not paused, nulls, no intervals", async () => {
  const store = createRedisStore({
    url: "http://srh:80",
    token: "t",
    fetchImpl: async () =>
      new Response(JSON.stringify([{ result: [null, null, null, null, null] }, { result: [] }]), { status: 200 }),
  });
  assert.deepEqual(await store.readScoringPolicy(), {
    paused: false,
    pausedSince: null,
    startsAt: null,
    endsAt: null,
    resetAt: null,
    pauses: [],
  });
});

// Same direction as isPaused: a Redis blip must not drop a live score, so an
// unreadable policy is "nothing to judge against" (null), and it is logged.
test("redis store readScoringPolicy: a failed read fails OPEN (null) and is logged", async () => {
  const logs = [];
  const store = createRedisStore({
    url: "http://srh:80",
    token: "t",
    fetchImpl: async () => new Response(JSON.stringify([{ result: [] }, { error: "WRONGTYPE Operation" }]), { status: 200 }),
    log: (m) => logs.push(m),
  });
  assert.equal(await store.readScoringPolicy(), null);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /readScoringPolicy.*WRONGTYPE/);
});

test("memory store readScoringPolicy: null until a test sets one", async () => {
  const store = createMemoryStore();
  assert.equal(await store.readScoringPolicy(), null);
  const policy = { paused: false, pausedSince: null, startsAt: T0, endsAt: null, resetAt: null, pauses: [] };
  store.__setPolicy(policy);
  assert.deepEqual(await store.readScoringPolicy(), policy);
});

test("redis store: recordSolves extracts newly banked ids from array reply", async () => {
  const store = createRedisStore({
    url: "http://srh:80",
    token: "t",
    fetchImpl: async () => new Response(JSON.stringify([{ result: ["ok", "sqli-low"] }]), { status: 200 }),
  });
  assert.deepEqual(await store.recordSolves("dvwa", "octocat", ["sqli-low", "xss-dom"], T0), {
    verdict: "ok",
    added: ["sqli-low"],
  });
});

test("redis store: getTeamForPlayer reads ctf:user:<playerId> team slug and ctf:team:<slug> createdAt", async () => {
  const bodies = [];
  const store = createRedisStore({
    url: "http://srh:80",
    token: "t",
    fetchImpl: async (_url, opts) => {
      const cmd = JSON.parse(opts.body);
      bodies.push(cmd);
      if (cmd[0][1].startsWith("ctf:user:")) return new Response(JSON.stringify([{ result: "red-team" }]), { status: 200 });
      return new Response(JSON.stringify([{ result: T0 }]), { status: 200 });
    },
  });
  const playerId = "11111111-1111-4111-8111-111111111111";
  assert.deepEqual(await store.getTeamForPlayer(playerId), { slug: "red-team", createdAt: T0 });
  assert.deepEqual(bodies[0], [["HGET", `ctf:user:${playerId}`, "team"]]);
  assert.deepEqual(bodies[1], [["HGET", "ctf:team:red-team", "createdAt"]]);
});

test("redis store: getFeedGeneration and recordRecentSolves send RECENT_SCRIPT with seen set and teamCreatedAt", async () => {
  const bodies = [];
  const store = createRedisStore({
    url: "http://srh:80",
    token: "t",
    fetchImpl: async (_url, opts) => {
      const cmd = JSON.parse(opts.body);
      bodies.push(cmd);
      if (cmd[0][0] === "GET") return new Response(JSON.stringify([{ result: "3" }]), { status: 200 });
      return new Response(JSON.stringify(cmd.map(() => ({ result: 1 }))), { status: 200 });
    },
  });
  assert.equal(await store.getFeedGeneration(), "3");
  assert.deepEqual(bodies[0], [["GET", RECENT_SOLVES_GENERATION_KEY]]);

  await store.recordRecentSolves(
    [{ target: "dvwa", id: "sqli-low", points: 10, teamId: "red-team", teamCreatedAt: T0, at: T0 }],
    "3",
  );
  assert.deepEqual(bodies[1][0].slice(0, 7), [
    "EVAL",
    RECENT_SCRIPT,
    4,
    RECENT_SOLVES_KEY,
    RECENT_SOLVES_DATA_KEY,
    RECENT_SOLVES_GENERATION_KEY,
    RECENT_SOLVES_SEEN_KEY,
  ]);
  assert.equal(bodies[1][0][7], `secure-development:dvwa:sqli-low:red-team:${T0}`);
  assert.equal(bodies[1][0][8], String(Date.parse(T0)));
  assert.deepEqual(JSON.parse(bodies[1][0][9]), {
    module: "secure-development",
    app: "dvwa",
    challengeId: "sqli-low",
    points: 10,
    teamId: "red-team",
    teamCreatedAt: T0,
    at: T0,
  });
  assert.equal(bodies[1][0][10], String(RECENT_SOLVES_MAX));
  assert.equal(bodies[1][0][11], "3");
});

test("memory store: recent-solves deduplication survives eviction past the 50-entry window and clears on reset", async () => {
  const store = createMemoryStore();
  const baseMs = Date.parse(T0);
  // Write 55 distinct entries so entry 0 is evicted from the 50-entry display window.
  for (let i = 0; i < 55; i++) {
    await store.recordRecentSolves(
      [{ target: "dvwa", id: `c-${i}`, points: 10, teamId: "red", teamCreatedAt: T0, at: new Date(baseMs + i * 1000).toISOString() }],
      "0",
    );
  }
  assert.equal((await store.getRecentSolves()).length, 50);

  // Re-submitting evicted c-0 must STILL be deduplicated (seen set is independent of retention).
  await store.recordRecentSolves(
    [{ target: "dvwa", id: "c-0", points: 10, teamId: "red", teamCreatedAt: T0, at: new Date(baseMs + 999_000).toISOString() }],
    "0",
  );
  assert.ok(!(await store.getRecentSolves()).some((e) => e.challengeId === "c-0"));

  // Master reset clears both retention and seen set, allowing c-0 in the next generation.
  store.__resetFeed();
  await store.recordRecentSolves(
    [{ target: "dvwa", id: "c-0", points: 10, teamId: "red", teamCreatedAt: T0, at: T1 }],
    "1",
  );
  assert.deepEqual((await store.getRecentSolves()).map((e) => e.challengeId), ["c-0"]);
});
