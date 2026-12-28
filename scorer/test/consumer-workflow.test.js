// Runs the consumer workflow's own github-script steps against a fake GitHub.
// The template ships as YAML, so nothing else executes the cooldown gate and
// the final comment together, and each reads what the other wrote.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { renderReport } from "../src/judge.js";

const workflow = parse(readFileSync(new URL("../consumer-workflow.example.yml", import.meta.url), "utf8"));
const AsyncFunction = (async () => {}).constructor;
const TARGET = "juice-shop";
const START = Date.parse("2026-01-01T12:00:00Z");
const MINUTE = 60_000;

const REPORT = renderReport({
  challenges: [{ id: "a", name: "A", points: 10 }],
  solved: ["a"],
  author: "octocat",
  target: TARGET,
  pr: 7,
  sha: "abc",
  judgedAt: new Date(START).toISOString(),
});

/** One PR: its comments, a clock, and the workflow's steps by name. */
function pullRequest(t) {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const runnerTemp = mkdtempSync(join(tmpdir(), "ctf-workflow-"));
  t.after(() => rmSync(runnerTemp, { recursive: true, force: true }));
  mkdirSync(join(runnerTemp, "ctf-out"));
  writeFileSync(join(runnerTemp, "ctf-out", "ctf-score.md"), REPORT);

  const comments = [];
  const now = () => new Date().toISOString();
  const issues = {
    listComments: async () => ({ data: comments.map((c) => ({ ...c })) }),
    createComment: async ({ body }) => void comments.push({ id: comments.length + 1, body, updated_at: now() }),
    updateComment: async ({ comment_id, body }) =>
      void Object.assign(comments.find((c) => c.id === comment_id), { body, updated_at: now() }),
  };

  async function step(name, env = {}) {
    const found = workflow.jobs.score.steps.find((s) => s.name === name);
    assert.ok(found, `the workflow has no "${name}" step`);
    const outputs = {};
    const run = new AsyncFunction("github", "context", "core", "require", "process", found.with.script);
    await run(
      { rest: { issues } },
      { repo: { owner: "org", repo: TARGET }, issue: { number: 7 }, runId: 1 },
      { setOutput: (key, value) => void (outputs[key] = value), info() {} },
      createRequire(import.meta.url),
      {
        env: {
          TARGET,
          COOLDOWN_MINUTES: workflow.jobs.score.env.COOLDOWN_MINUTES,
          LEADERBOARD_LINK: "",
          RUNNER_TEMP: runnerTemp,
          GITHUB_SERVER_URL: "https://github.com",
          ...env,
        },
      },
    );
    return outputs;
  }

  return {
    wait: (ms) => t.mock.timers.tick(ms),
    body: () => comments[0]?.body,
    /** Whether a push made now would be scored. */
    scored: async () => (await step("Re-run cooldown gate")).skip !== "true",
    pending: () => step("Post pending comment"),
    finish: (outcome, env) => step("Post final comment", { SCORE_OUTCOME: outcome, PULL_DENIED: "", ...env }),
    setBody: (body) => comments.push({ id: comments.length + 1, body, updated_at: now() }),
  };
}

test("a push that cancels a run in progress is scored", async (t) => {
  const pr = pullRequest(t);
  assert.equal(await pr.scored(), true);
  await pr.pending();
  pr.wait(2 * MINUTE);
  // `if: always()`: the cancelled run still posts its final comment.
  await pr.finish("cancelled");
  assert.match(pr.body(), /Scoring did not complete/);
  assert.equal(await pr.scored(), true);
  assert.doesNotMatch(pr.body(), /On cooldown/);
});

test("a run that failed or never got the scorer image does not start the cooldown", async (t) => {
  for (const [outcome, env] of [["failure", {}], ["skipped", { PULL_DENIED: "true" }]]) {
    await t.test(outcome, async (t) => {
      const pr = pullRequest(t);
      await pr.pending();
      await pr.finish(outcome, env);
      assert.equal(await pr.scored(), true);
    });
  }
});

test("a run that died before its final comment does not start the cooldown", async (t) => {
  const pr = pullRequest(t);
  await pr.pending();
  assert.equal(await pr.scored(), true);
});

test("a result starts the cooldown, and pushing again does not extend it", async (t) => {
  const pr = pullRequest(t);
  await pr.pending();
  await pr.finish("success");
  assert.ok(pr.body().includes(REPORT));

  pr.wait(2 * MINUTE);
  assert.equal(await pr.scored(), false);
  assert.ok(pr.body().includes(REPORT), "the result stays in the comment");
  assert.match(pr.body(), /ctf-score-cooldown-until:2026-01-01T12:05:00\.000Z/);

  pr.wait(2 * MINUTE);
  assert.equal(await pr.scored(), false);
  pr.wait(MINUTE);
  assert.equal(await pr.scored(), true);
});

test("a cooldown an older workflow stamped on an unscored run is not honored", async (t) => {
  const pr = pullRequest(t);
  pr.setBody(
    `<!-- ctf-score:${TARGET} -->\n❌ Scoring did not complete.\n\n` +
      `<!-- ctf-score-cooldown-until:${new Date(START + 60 * MINUTE).toISOString()} -->`,
  );
  assert.equal(await pr.scored(), true);
});
