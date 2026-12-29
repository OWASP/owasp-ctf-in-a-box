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

const stepNamed = (name) => {
  const found = workflow.jobs.score.steps.find((s) => s.name === name);
  assert.ok(found, `the workflow has no "${name}" step`);
  return found;
};

/** Whether a step runs in a job that is ending early, given the gate's output. */
function runsAtTheEnd(name, skip = "") {
  const condition = stepNamed(name)
    .if.replace("always()", "true")
    .replace("steps.cooldown.outputs.skip", JSON.stringify(skip));
  return new Function(`return ${condition};`)();
}

/** One PR: its comments, a clock, and the workflow's steps by name. */
function pullRequest(t) {
  t.mock.timers.enable({ apis: ["Date"], now: START });
  const runnerTemp = mkdtempSync(join(tmpdir(), "ctf-workflow-"));
  t.after(() => rmSync(runnerTemp, { recursive: true, force: true }));
  mkdirSync(join(runnerTemp, "ctf-out"));
  writeFileSync(join(runnerTemp, "ctf-out", "ctf-score.md"), REPORT);

  const comments = [];
  let apiDown = false;
  let skip;
  const now = () => new Date().toISOString();
  const issues = {
    listComments: async () => {
      if (apiDown) throw new Error("No server is currently available");
      return { data: comments.map((c) => ({ ...c })) };
    },
    createComment: async ({ body }) => void comments.push({ id: comments.length + 1, body, updated_at: now() }),
    updateComment: async ({ comment_id, body }) =>
      void Object.assign(comments.find((c) => c.id === comment_id), { body, updated_at: now() }),
  };

  async function step(name, env = {}) {
    const outputs = {};
    const run = new AsyncFunction("github", "context", "core", "require", "process", stepNamed(name).with.script);
    const done = run(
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
    const error = await done.then(() => null, (err) => err);
    return { outputs, error };
  }

  return {
    wait: (ms) => t.mock.timers.tick(ms),
    body: () => comments[0]?.body,
    comment: (body) => comments.push({ id: comments.length + 1, body, updated_at: now() }),
    /** A push: true when the gate lets it be scored, which posts the pending comment. */
    async push(env) {
      const gate = await step("Re-run cooldown gate", env);
      assert.ifError(gate.error);
      skip = gate.outputs.skip;
      if (skip === "true") return false;
      const pending = await step("Post pending comment");
      assert.ifError(pending.error);
      return true;
    },
    /** A push whose gate stops before it decides. */
    async pushStoppedInGate({ outputsKept }) {
      apiDown = true;
      const gate = await step("Re-run cooldown gate");
      apiDown = false;
      assert.ok(gate.error);
      skip = outputsKept ? gate.outputs.skip : undefined;
    },
    /** The run ends; the final comment is posted if its `if:` allows it. */
    async finish(outcome, env) {
      if (!runsAtTheEnd("Post final comment", skip)) return;
      const { error } = await step("Post final comment", { SCORE_OUTCOME: outcome, PULL_DENIED: "", ...env });
      assert.ifError(error);
    },
  };
}

test("a push that cancels a run in progress is scored", async (t) => {
  const pr = pullRequest(t);
  assert.equal(await pr.push(), true);
  pr.wait(2 * MINUTE);
  await pr.finish("cancelled");
  assert.match(pr.body(), /Scoring did not complete/);
  assert.equal(await pr.push(), true);
});

test("a run that failed or never got the scorer image does not start the cooldown", async (t) => {
  for (const [outcome, env] of [["failure", {}], ["skipped", { PULL_DENIED: "true" }]]) {
    await t.test(outcome, async (t) => {
      const pr = pullRequest(t);
      await pr.push();
      await pr.finish(outcome, env);
      assert.doesNotMatch(pr.body(), /Scoring in progress/);
      assert.equal(await pr.push(), true);
    });
  }
});

test("a run that died before its final comment does not start the cooldown", async (t) => {
  const pr = pullRequest(t);
  await pr.push();
  assert.match(pr.body(), /Scoring in progress/);
  assert.equal(await pr.push(), true);
});

test("a result starts the cooldown, and pushing again does not extend it", async (t) => {
  const pr = pullRequest(t);
  await pr.push();
  await pr.finish("success");
  assert.ok(pr.body().includes(REPORT));

  pr.wait(2 * MINUTE);
  assert.equal(await pr.push(), false);
  await pr.finish("skipped");
  assert.ok(pr.body().includes(REPORT), "the result stays in the comment");
  assert.match(pr.body(), /ctf-score-cooldown-until:2026-01-01T12:05:00\.000Z/);

  pr.wait(2 * MINUTE);
  assert.equal(await pr.push(), false);
  pr.wait(MINUTE);
  assert.equal(await pr.push(), true);
});

test("turning the cooldown off lifts one already noted in the comment", async (t) => {
  const pr = pullRequest(t);
  await pr.push();
  await pr.finish("success");
  assert.equal(await pr.push(), false);
  assert.match(pr.body(), /ctf-score-cooldown-until:/);
  assert.equal(await pr.push({ COOLDOWN_MINUTES: "0" }), true);
});

test("a push stopped inside the gate keeps the result and its cooldown", async (t) => {
  for (const outputsKept of [true, false]) {
    await t.test(`gate outputs ${outputsKept ? "kept" : "lost"}`, async (t) => {
      const pr = pullRequest(t);
      await pr.push();
      await pr.finish("success");
      pr.wait(MINUTE);
      await pr.pushStoppedInGate({ outputsKept });
      await pr.finish("skipped");
      assert.ok(pr.body().includes(REPORT));
      assert.equal(await pr.push(), false);
    });
  }
});

test("a cooldown an older workflow stamped on an unscored run is not honored", async (t) => {
  const pr = pullRequest(t);
  pr.comment(
    `<!-- ctf-score:${TARGET} -->\n❌ Scoring did not complete.\n\n` +
      `<!-- ctf-score-cooldown-until:${new Date(START + 60 * MINUTE).toISOString()} -->`,
  );
  assert.equal(await pr.push(), true);
});
