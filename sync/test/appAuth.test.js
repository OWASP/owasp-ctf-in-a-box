import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mintAppJwt } from "../src/appAuth.js";

const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});

const decode = (part) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

test("mintAppJwt builds a verifiable RS256 JWT with the right claims", () => {
  const now = 1_700_000_000_000; // fixed epoch-ms
  const jwt = mintAppJwt({ appId: "12345", privateKey, now });
  const [h, p, sig] = jwt.split(".");
  assert.deepEqual(decode(h), { alg: "RS256", typ: "JWT" });
  const payload = decode(p);
  assert.equal(payload.iss, "12345");
  assert.equal(payload.iat, Math.floor(now / 1000) - 60); // backdated 60s
  assert.equal(payload.exp, payload.iat + 600);           // <= 10 min
  // Signature verifies against the public key over "header.payload".
  const ok = crypto.createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, sig, "base64url");
  assert.equal(ok, true);
});

import { makeAppAuth } from "../src/appAuth.js";

// Minimal fetch stub: routes by URL substring, records calls.
function stubFetch(routes) {
  const calls = [];
  const impl = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    for (const [needle, resp] of routes) {
      if (String(url).includes(needle)) return resp(opts);
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  impl.calls = calls;
  return impl;
}
const jsonRes = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

test("getToken mints, exchanges with the JWT bearer, and caches", async () => {
  const auth = makeAppAuth({ appId: "1", privateKey, installationId: 99, apiUrl: "https://api.github.test" });
  const fetchImpl = stubFetch([
    ["/app/installations/99/access_tokens", (opts) => {
      assert.match(opts.headers.authorization, /^Bearer .+\..+\..+$/); // a JWT
      assert.equal(opts.method, "POST");
      return jsonRes(201, { token: "ghs_installtok", expires_at: "2033-11-14T00:00:00Z" });
    }],
  ]);
  const now = 1_700_000_000_000;
  const t1 = await auth.getToken(fetchImpl, now);
  assert.equal(t1, "ghs_installtok");
  // Second call well before expiry: served from cache, no new fetch.
  const t2 = await auth.getToken(fetchImpl, now + 1000);
  assert.equal(t2, "ghs_installtok");
  assert.equal(fetchImpl.calls.length, 1);
});

test("getToken refreshes when within 5 min of expiry", async () => {
  const auth = makeAppAuth({ appId: "1", privateKey, installationId: 99, apiUrl: "https://api.github.test" });
  let n = 0;
  const fetchImpl = stubFetch([
    ["/access_tokens", () => jsonRes(201, { token: `tok${++n}`, expires_at: new Date(1_700_000_000_000 + 3600_000).toISOString() })],
  ]);
  const base = 1_700_000_000_000;
  assert.equal(await auth.getToken(fetchImpl, base), "tok1");
  // 56 min later: within 5 min of the 60-min expiry -> refresh.
  assert.equal(await auth.getToken(fetchImpl, base + 56 * 60_000), "tok2");
  assert.equal(fetchImpl.calls.length, 2);
});

test("getToken discovers the installation id when not configured", async () => {
  const auth = makeAppAuth({ appId: "1", privateKey, apiUrl: "https://api.github.test" });
  const fetchImpl = stubFetch([
    ["/app/installations/77/access_tokens", () => jsonRes(201, { token: "tok", expires_at: "2033-11-14T00:00:00Z" })],
    ["/app/installations", () => jsonRes(200, [{ id: 77 }])], // list (checked after the more specific route)
  ]);
  const t = await auth.getToken(fetchImpl, 1_700_000_000_000);
  assert.equal(t, "tok");
  assert.ok(fetchImpl.calls.some((c) => c.url.endsWith("/app/installations")));
});

// Review (#479): an App installed on several orgs used to hand back the
// FIRST installation's token, which polls nothing when that one is not the
// event's org. With an org, discovery asks GitHub for THAT org's installation
// directly (GET /orgs/{org}/installation), so the answer does not depend on
// the /app/installations list, which pages at 30.
test("getToken asks for the event org's own installation, never the first listed", async () => {
  const auth = makeAppAuth({ appId: "1", privateKey, org: "Event-Org", apiUrl: "https://api.github.test" });
  const fetchImpl = stubFetch([
    ["/app/installations/22/access_tokens", () => jsonRes(201, { token: "event-tok", expires_at: "2033-11-14T00:00:00Z" })],
    ["/orgs/Event-Org/installation", (opts) => {
      assert.match(opts.headers.authorization, /^Bearer .+\..+\..+$/); // the App JWT
      return jsonRes(200, { id: 22, account: { login: "Event-Org" } });
    }],
    ["/app/installations", () => jsonRes(200, [{ id: 11, account: { login: "other-org" } }])],
  ]);
  assert.equal(await auth.getToken(fetchImpl, 1_700_000_000_000), "event-tok");
  // The list (and with it its first page of 30) is never consulted.
  assert.ok(!fetchImpl.calls.some((c) => c.url.endsWith("/app/installations")));
});

test("getToken refuses when the App is not installed on the event's org", async () => {
  const auth = makeAppAuth({ appId: "1", privateKey, org: "event-org", apiUrl: "https://api.github.test" });
  const fetchImpl = stubFetch([["/orgs/event-org/installation", () => jsonRes(404, { message: "Not Found" })]]);
  await assert.rejects(() => auth.getToken(fetchImpl, 1_700_000_000_000), /not installed on event-org.*GITHUB_APP_INSTALLATION_ID/);
  assert.ok(!fetchImpl.calls.some((c) => c.url.includes("access_tokens")));
});

// Reinstalling the App gives the org a new installation id, and the old one
// answers 404 from then on.
test("getToken looks the installation up again when it refreshes the token", async () => {
  const base = 1_700_000_000_000;
  const auth = makeAppAuth({ appId: "1", privateKey, org: "event-org", apiUrl: "https://api.github.test" });
  let current = 22;
  const mint = (id) => () =>
    id === current
      ? jsonRes(201, { token: `tok-${id}`, expires_at: new Date(base + 3600_000).toISOString() })
      : jsonRes(404, { message: "Not Found" });
  const fetchImpl = stubFetch([
    ["/orgs/event-org/installation", () => jsonRes(200, { id: current })],
    ["/app/installations/22/access_tokens", mint(22)],
    ["/app/installations/33/access_tokens", mint(33)],
  ]);
  assert.equal(await auth.getToken(fetchImpl, base), "tok-22");
  current = 33;
  assert.equal(await auth.getToken(fetchImpl, base + 56 * 60_000), "tok-33");
});

test("getToken never looks up another installation when one is configured", async () => {
  const auth = makeAppAuth({ appId: "1", privateKey, installationId: 99, org: "event-org", apiUrl: "https://api.github.test" });
  const fetchImpl = stubFetch([["/app/installations/99/access_tokens", () => jsonRes(404, { message: "Not Found" })]]);
  await assert.rejects(() => auth.getToken(fetchImpl, 1_700_000_000_000), /GitHub 404 minting installation token/);
  await assert.rejects(() => auth.getToken(fetchImpl, 1_700_000_000_000), /GitHub 404 minting installation token/);
});

test("getToken with no org refuses to guess between several installations", async () => {
  const auth = makeAppAuth({ appId: "1", privateKey, apiUrl: "https://api.github.test" });
  const fetchImpl = stubFetch([["/app/installations", () => jsonRes(200, [{ id: 11, account: { login: "a" } }, { id: 22, account: { login: "b" } }])]]);
  await assert.rejects(() => auth.getToken(fetchImpl, 1_700_000_000_000), /2 installations.*GITHUB_APP_INSTALLATION_ID/);
});

// new Date("garbage").getTime() is NaN, and `NaN - now > skew` is always false
// — so a token with an unusable expiry would be re-minted on EVERY call,
// silently. A malformed expiry is a broken response; say so.
test("getToken rejects an installation token whose expires_at is unusable", async () => {
  const auth = makeAppAuth({ appId: "1", privateKey, installationId: 99, apiUrl: "https://api.github.test" });
  const fetchImpl = stubFetch([
    ["/access_tokens", () => jsonRes(201, { token: "tok", expires_at: "garbage" })],
  ]);
  await assert.rejects(auth.getToken(fetchImpl, 1_700_000_000_000), /expires_at/);
});

// `new Date(null).getTime()` is 0 and a past date is finite too: both cache an
// already-expired token, so the "refresh when near expiry" check fails forever
// and every call re-mints. Only a real, future expiry may be cached.
test("getToken rejects a null expires_at", async () => {
  const auth = makeAppAuth({ appId: "1", privateKey, installationId: 99, apiUrl: "https://api.github.test" });
  const fetchImpl = stubFetch([["/access_tokens", () => jsonRes(201, { token: "tok", expires_at: null })]]);
  await assert.rejects(auth.getToken(fetchImpl, 1_700_000_000_000), /expires_at/);
});

test("getToken rejects an expires_at that is already in the past", async () => {
  const auth = makeAppAuth({ appId: "1", privateKey, installationId: 99, apiUrl: "https://api.github.test" });
  const fetchImpl = stubFetch([["/access_tokens", () => jsonRes(201, { token: "tok", expires_at: "2000-01-01T00:00:00Z" })]]);
  await assert.rejects(auth.getToken(fetchImpl, 1_700_000_000_000), /expires_at/);
});
