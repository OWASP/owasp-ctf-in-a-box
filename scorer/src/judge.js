import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadRubric } from "./rubric.js";
import { validateProbes, runProbes, waitForApp, joinUrl } from "./probe.js";
import { runExec } from "./exec.js";
import { getTarget } from "./targets.js";

// Mirrors sync/src/parse.js — same grammar, because the author becomes a
// Redis field segment (`<author>:<challengeId>`) in the solves hash.
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}(?:\[bot\])?$/;

// Extracts author/pr/sha from a pull_request webhook payload. Every miss is
// its own message — CI logs are the only debugger an organizer gets.
export function readEvent(path) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    throw new Error(`judge: event file not readable: ${path}`);
  }
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new Error(`judge: event file is not JSON: ${path}`);
  }
  const pull = payload?.pull_request;
  if (!pull) throw new Error(`judge: event has no pull_request payload: ${path}`);
  const author = pull.user?.login;
  if (typeof author !== "string" || author.length === 0) {
    throw new Error("judge: event is missing pull_request.user.login");
  }
  if (!GITHUB_LOGIN.test(author)) {
    throw new Error(`judge: author "${author}" fails the GitHub login grammar (it becomes a Redis key segment)`);
  }
  if (!Number.isInteger(pull.number)) throw new Error("judge: event is missing pull_request.number");
  const sha = pull.head?.sha;
  if (typeof sha !== "string" || sha.length === 0) {
    throw new Error("judge: event is missing pull_request.head.sha");
  }
  return { author, pr: pull.number, sha };
}

// A 20-cell █/░ progress bar for a 0–100 percentage. Rounded so 100% fills
// every cell and 0% fills none; anything in between shows at least the true
// proportion. Pure/dependency-free so it renders identically on any runner.
const BAR_CELLS = 20;
export function progressBar(pct) {
  const clamped = Math.max(0, Math.min(100, pct));
  const filled = Math.round((clamped / 100) * BAR_CELLS);
  return "█".repeat(filled) + "░".repeat(BAR_CELLS - filled);
}

// The redacted PR comment. Three pieces are parsed upstream by regex, so
// their exact shape is pinned by test/judge.test.js:
//   score-action title:  /^## 🏆 CTF Patch Score$/m
//   score-action count:  /\*\*(\d+)\s*\/\s*\d+\*\*\s+challenges patched/
//   sync marker:         sync/src/parse.js MARKER + field validation
// Oracle discipline: challenge name + points + ✅/❌ only — never probe
// paths or expected values, so the comment can't be used to game the checks.
//
// The score summary (bar + points % + patched count) is ALWAYS shown. `disclose`
// controls only the per-challenge table: when false (organizer hid it to protect
// the rubric) the table is replaced by a short note, but the counts and the
// hidden ctf-score marker — which carries the full `solved` list the leaderboard
// reads — are unchanged, so the team view keeps complete detail either way.
export function renderReport({ challenges, solved, author, target, pr, sha, judgedAt, disclose = true }) {
  const done = new Set(solved);
  // judgedAt is when THIS verdict was produced. sync scores the verdict at it
  // rather than at the comment's updated_at, which the workflow also moves when
  // it edits the comment without judging (the cooldown note).
  const fields = typeof judgedAt === "string" ? { author, target, solved, pr, sha, judgedAt } : { author, target, solved, pr, sha };
  const marker = `<!-- ctf-score: ${JSON.stringify(fields)} -->`;
  const totalPoints = challenges.reduce((sum, c) => sum + c.points, 0);
  const earnedPoints = challenges.reduce((sum, c) => sum + (done.has(c.id) ? c.points : 0), 0);
  const pct = totalPoints ? Math.round((earnedPoints / totalPoints) * 100) : 0;

  const detail = disclose
    ? [
        "| Challenge | Points | Result |",
        "| --- | --- | --- |",
        ...challenges.map((c) => `| ${c.name} | ${c.points} | ${done.has(c.id) ? "✅ Patched" : "❌ Not yet"} |`),
      ]
    : ["_Per-challenge details are withheld by the organizer to protect the scoring rubric._"];

  return [
    "## 🏆 CTF Patch Score",
    "",
    `\`${progressBar(pct)}\` **${pct}%** — ${earnedPoints} / ${totalPoints} pts`,
    "",
    `**${solved.length} / ${challenges.length}** challenges patched`,
    "",
    // Static on purpose: the judge cannot see the event's window or pause, and
    // this report posts the same after scoring closes as during it.
    "_Points count only while the event's scoring window is open; see the event site for standings._",
    "",
    ...detail,
    "",
    marker,
    "",
  ].join("\n");
}

export async function judge(env = process.env, { fetchImpl = fetch } = {}) {
  const { TARGET, APP_URL } = env;
  if (!TARGET) throw new Error("judge: TARGET is required");
  if (!APP_URL) throw new Error("judge: APP_URL is required");

  const rubricDir = env.RUBRIC_DIR ?? "/rubric";
  const rubric = loadRubric(rubricDir);
  if (!rubric) throw new Error(`judge: no rubric found in ${rubricDir}`);
  if (!rubric.targets.has(TARGET)) {
    throw new Error(`judge: target "${TARGET}" is not in the rubric (have: ${[...rubric.targets.keys()].join(", ")})`);
  }
  // Validate the whole catalogue before touching the network or the event file.
  // Rubrics are baked into the scorer image and validated as one catalogue.
  // Keep malformed content from silently shipping alongside a working target.
  // Exec challenges carry a test file instead of probes — there is no probe
  // grammar to validate, and their test files are only reachable at run time.
  for (const [target, { challenges }] of rubric.targets) {
    for (const c of challenges) {
      if (!c.exec) validateProbes(c.probes, `${target}/${c.id}`);
    }
  }

  const { author, pr, sha } = readEvent(env.GITHUB_EVENT_PATH ?? "/github/event.json");

  // A literal APP_READY_TRIES=0 means "a bring-up script already proved this app
  // ready — do not probe it from here". Security Shepherd's bring-up sets it: it
  // proves readiness with a real admin login (a much stronger signal than any
  // 200), and its TLS certificate expired in 2019, so probing it from THIS
  // process would mean disabling certificate verification process-wide, for
  // every other request the judge makes.
  // This exception relies on organizer-controlled environment configuration;
  // a flag cannot authenticate a caller that controls the judge process.
  const boundedInteger = (key, fallback, max) => {
    const raw = env[key] ?? String(fallback);
    const text = String(raw).trim();
    // Validate the decimal representation before Number() can round it into
    // range; malformed and non-canonical values fail closed.
    if (!/^(?:0|[1-9]\d*)$/.test(text)) {
      throw new Error(`judge: ${key} must be an integer between 0 and ${max}`);
    }
    const value = Number(text);
    if (!Number.isSafeInteger(value) || value > max) {
      throw new Error(`judge: ${key} must be an integer between 0 and ${max}`);
    }
    return value;
  };
  const tries = boundedInteger("APP_READY_TRIES", 60, 600);
  const delayMs = boundedInteger("APP_READY_DELAY", 5, 60) * 1000;
  const readinessPath = getTarget(TARGET)?.readinessPath;
  const readinessUrl = readinessPath ? joinUrl(APP_URL, readinessPath) : APP_URL;
  if (tries === 0) {
    console.error(`ctf-score-engine: readiness probe skipped (APP_READY_TRIES=0) — the bring-up script vouched for ${APP_URL}`);
  } else if (!(await waitForApp(readinessUrl, { tries, delayMs, fetchImpl }))) {
    throw new Error(`judge: ${APP_URL} never became reachable after ${tries} tries`);
  }

  const { challenges } = rubric.targets.get(TARGET);
  let solved;
  if (challenges.some((c) => c.exec)) {
    // Exec rubric: children reach the app through the same APP_URL this process
    // just proved reachable, passed down the target's conventional URL env var
    // as well as APP_URL so a test can read either.
    const urlEnv = getTarget(TARGET)?.urlEnv;
    // Static source-analysis challenges (e.g. juice-shop 09/12/16) inspect the
    // contestant's TypeScript rather than probing HTTP; they read CTF_UPSTREAM_DIR
    // for the source root. Point it at the PR workspace — the same checkout the
    // app image was built from — so those challenges see the patched source.
    // A pre-set CTF_UPSTREAM_DIR (e.g. a local dev run) still wins.
    const workspace = env.GITHUB_WORKSPACE ?? "/github/workspace";
    const run = await runExec(challenges, {
      concurrency: getTarget(TARGET)?.defaultConcurrency ?? 1,
      env: {
        ...env,
        CTF_UPSTREAM_DIR: env.CTF_UPSTREAM_DIR ?? workspace,
        ...(urlEnv ? { [urlEnv]: APP_URL } : {}),
      },
    });
    // An aborted run measured nothing: the runner short-circuited the remaining
    // challenges because the target stopped answering. Its zero is NOT a score,
    // and writing it would tell the contestant their patch earned nothing —
    // then the consumer workflow's cooldown would lock them out on the strength
    // of it. Throw instead: with no ctf-score.md the workflow renders
    // "❌ Scoring did not complete" with a link to this run, which is the truth.
    if (run.aborted) {
      throw new Error(`judge: ${APP_URL} stopped answering — the run aborted before every challenge was scored, so no score was written`);
    }
    solved = run.solved;
  } else {
    solved = [];
    for (const c of challenges) {
      if (await runProbes(APP_URL, c.probes, { fetchImpl })) solved.push(c.id);
    }
  }

  // CTF_DISCLOSE_TABLE gates the per-challenge table in the PR comment (the
  // progress bar + counts always show). Default is to disclose; only an explicit
  // "0"/"false"/"no" (case-insensitive) hides it, so an unset or empty value —
  // the common case — keeps today's behaviour. The scorer runs in Actions with
  // no access to the box's Redis, so this is wired from a repo/org Actions
  // variable in the consumer workflow, not from the admin panel at run time.
  const disclose = !/^(0|false|no)$/i.test(String(env.CTF_DISCLOSE_TABLE ?? "").trim());
  // SECURITY: write the report to a DEDICATED output dir, never the PR checkout.
  // The report carries the sync ingest marker (<!-- ctf-score: {json} -->) and
  // is posted verbatim as github-actions[bot]; if it lived in GITHUB_WORKSPACE
  // (the untrusted PR checkout), a contestant could commit their own
  // ctf-score.md with a forged marker and have it posted as the bot. The
  // consumer workflow mounts CTF_OUT_DIR outside the checkout and reads the
  // report only from there, only on scorer success. Defaults to the workspace
  // for local/acceptance callers that run the judge directly.
  const outDir = env.CTF_OUT_DIR ?? env.GITHUB_WORKSPACE ?? "/github/workspace";
  const reportPath = join(outDir, "ctf-score.md");
  writeFileSync(reportPath, renderReport({ challenges, solved, author, target: TARGET, pr, sha, judgedAt: new Date().toISOString(), disclose }));

  // No count: contestants can read this log, and a run cancelled right here
  // posts no verdict and so starts no cooldown.
  console.error(`ctf-score-engine: ${TARGET} judged (${reportPath})`);
  return { solved, total: challenges.length, reportPath };
}
