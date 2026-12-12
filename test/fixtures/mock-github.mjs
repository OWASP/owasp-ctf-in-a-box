import { createServer } from "node:http";
import { existsSync } from "node:fs";

const score = (author, target, solved, pr) =>
  `Scored ✅\n<!-- ctf-score: ${JSON.stringify({ author, target, solved, pr, sha: "deadbeef" })} -->`;

// Each comment lives in ONE repo, as on GitHub: sync refuses a marker whose
// target is not the repo it was read from, so serving every comment from every
// repo would make each out-of-repo copy a drop. `repo` is the name in
// sync/src/config.js REPO_NAMES and is not part of the served payload.
const comments = [
  { repo: "DVWA", id: 1, user: { login: "github-actions[bot]" }, updated_at: "2026-08-13T10:00:00Z",
    body: score("octocat", "dvwa", ["sqli-low", "exec-low"], 7) },
  { repo: "DVWA", id: 2, user: { login: "mallory" }, updated_at: "2026-08-13T10:05:00Z",
    body: score("mallory", "dvwa", ["sqli-low", "exec-low", "csrf-low", "upload-low"], 8) }, // forged — must be ignored
  { repo: "juice-shop", id: 3, user: { login: "github-actions[bot]" }, updated_at: "2026-08-13T10:10:00Z",
    body: score("mona", "juice-shop", ["restfulXss"], 3) },
];

// A 4th, initially-hidden comment — smoke.sh's freeze stage touches
// EXTRA_COMMENT_FLAG to make it appear mid-run, simulating a fresh
// contributor score landing while scoring is frozen, without needing to
// rebuild this fixture (or the sync image) mid-test.
const EXTRA_COMMENT_FLAG = "/tmp/extra-comment";
const extraComment = { repo: "DVWA", id: 4, user: { login: "github-actions[bot]" }, updated_at: "2026-08-13T10:15:00Z",
  body: score("trinity", "dvwa", ["csrf-low"], 9) };

createServer((req, res) => {
  const listing = /^\/repos\/[^/]+\/([^/]+)\/issues\/comments/.exec(req.url);
  if (listing) {
    const all = existsSync(EXTRA_COMMENT_FLAG) ? [...comments, extraComment] : comments;
    const body = all.filter((c) => c.repo === listing[1]).map(({ repo: _repo, ...c }) => c);
    res.writeHead(200, { "content-type": "application/json", etag: 'W/"fixture"' });
    res.end(JSON.stringify(body));
    return;
  }
  // GitHub App auth (sync mints an App JWT then exchanges it here).
  if (req.url === "/app/installations") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify([{ id: 1 }]));
    return;
  }
  if (/^\/app\/installations\/\d+\/access_tokens$/.test(req.url)) {
    res.writeHead(201, { "content-type": "application/json" });
    res.end(JSON.stringify({ token: "ghs_mock_installation", expires_at: "2099-01-01T00:00:00Z" }));
    return;
  }
  res.writeHead(404).end();
}).listen(8080, () => console.error("mock-github on :8080"));
