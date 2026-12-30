import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { loadConfig } from "../src/config.js";
import { fetchNewScoreComments } from "../src/github.js";

const { privateKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const API = "https://api.example";
const ENV = {
  GITHUB_APP_ID: "1",
  GITHUB_APP_PRIVATE_KEY: Buffer.from(privateKey).toString("base64"),
  GITHUB_ORG: "evt",
  SCORER_TOKEN: "s",
  GITHUB_API_URL: API,
};

/** A GitHub with one App on one org. `installed` is the org's current
 *  installation id, or null. Uninstalling ends every token minted for it. */
function fakeGitHub(installed) {
  const gh = { installed, minted: 0, lookups: 0, pollStatus: 200 };
  const json = (status, body) => new Response(JSON.stringify(body), { status });
  gh.fetch = async (url, { headers }) => {
    const path = String(url).slice(API.length);
    if (path === "/orgs/evt/installation") {
      gh.lookups++;
      return gh.installed === null ? json(404, {}) : json(200, { id: gh.installed });
    }
    const mint = path.match(/^\/app\/installations\/(\d+)\/access_tokens$/);
    if (mint) {
      if (Number(mint[1]) !== gh.installed) return json(404, {});
      gh.minted++;
      return json(201, { token: `t-${gh.installed}`, expires_at: new Date(Date.now() + 3_600_000).toISOString() });
    }
    assert.match(path, /^\/repos\/evt\//);
    if (headers.authorization !== `Bearer t-${gh.installed}`) return json(401, { message: "Bad credentials" });
    return json(gh.pollStatus, []);
  };
  return gh;
}

const poll = (cfg, gh) => fetchNewScoreComments(cfg, "DVWA", {}, gh.fetch);

test("a poll works again after the App is reinstalled under a new installation id", async () => {
  const gh = fakeGitHub(11);
  const cfg = loadConfig(ENV);
  await poll(cfg, gh);

  gh.installed = 22;
  await assert.rejects(poll(cfg, gh), /GitHub 401 polling DVWA/);
  await poll(cfg, gh);
});

test("while the App is uninstalled a poll says so, and works once it is back", async () => {
  const gh = fakeGitHub(11);
  const cfg = loadConfig(ENV);
  await poll(cfg, gh);

  gh.installed = null;
  await assert.rejects(poll(cfg, gh), /GitHub 401 polling DVWA/);
  await assert.rejects(poll(cfg, gh), /not installed on evt/);
  gh.installed = 22;
  await poll(cfg, gh);
});

test("only a refused token is replaced: a rate limit or an outage keeps it", async () => {
  const gh = fakeGitHub(11);
  const cfg = loadConfig(ENV);
  for (const status of [403, 429, 500]) {
    gh.pollStatus = status;
    await assert.rejects(poll(cfg, gh), new RegExp(`GitHub ${status}`));
  }
  gh.pollStatus = 200;
  await poll(cfg, gh);
  assert.deepEqual([gh.lookups, gh.minted], [1, 1]);
});
