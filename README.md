<p align="center">
  <img alt="OWASP CTF in a Box: a fox guarding a server box with a capture-the-flag flag, beside the OWASP mark" src="docs/assets/logo.png" width="420">
</p>

<h1 align="center">OWASP CTF in a Box</h1>

<p align="center">
  <em>A self-hosted control plane for security-learning events — one box, one free GitHub org.<br>
  Run it for a university, a high school, an OWASP chapter, a meetup.</em>
</p>

<p align="center">
  <a href="https://github.com/OWASP/owasp-ctf-in-a-box/actions/workflows/ci.yml"><img alt="ci" src="https://github.com/OWASP/owasp-ctf-in-a-box/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://owasp.github.io/owasp-ctf-in-a-box/"><img alt="docs" src="https://img.shields.io/badge/docs-github%20pages-blue"></a>
  <a href="LICENSE"><img alt="code license MIT" src="https://img.shields.io/badge/code-MIT-green"></a>
  <a href="docs/LICENSE"><img alt="docs license CC BY-SA 4.0" src="https://img.shields.io/badge/docs-CC%20BY--SA%204.0-green"></a>
  <a href="https://owasp.org/projects/ctf-in-a-box"><img alt="OWASP incubator project" src="https://img.shields.io/badge/OWASP-incubator%20project-0072c6"></a>
</p>

<p align="center">
  <img alt="Walkthrough of the contestant team leaderboard: sweeping the score-over-time graph to read each team's points, then expanding the leading team to its member chips and its per-module totals for Secure Development, Quiz and Jeopardy" src="docs/assets/demo.gif" width="820">
</p>

## What this is

Everything a security event needs, on one machine you control: player
accounts (username and password, with GitHub as the optional OAuth sign-in
provider — see [Player accounts](docs/hosting.md#player-accounts) and
[Sign-in providers](docs/hosting.md#sign-in-providers)),
teams, a live leaderboard, an organizer admin panel, and the
scoring behind it. For players, GitHub is needed only in **Secure Development**,
where they link their GitHub account so patch pull requests score; Quiz and
Jeopardy players need no GitHub (the setup wizard still requires an
organizer signed into the `gh` CLI for every event). You pick which challenge
**modules** run, alone or
together on one leaderboard:

- **Secure Development** — contestants fork a deliberately vulnerable app,
  **patch** the flaw, and open a pull request. The patch is tested
  automatically and scored. It teaches defence, not attack.
- **Quiz** — single- and multi-select security questions.
- **Jeopardy** — a board of flag challenges in categories, with optional
  paid hints.

It runs from Docker Compose on a laptop, a spare desktop or a small VPS, plus
one free GitHub org if you run Secure Development. The scoring rubrics for
all six vulnerable apps ship in the box, so there is no private image to
request and no scoring code to write. The kit is free and nothing phones
home; a cloud host or VPS costs whatever your provider charges.

**Who it's for:** course instructors, club organizers, OWASP chapter leads,
workshop facilitators, and security teams running an internal training day —
anyone who wants to run an event without becoming a cloud operator.

## Status

**Current release: v2.1.0.** The kit is proven at two live events: October
7–9, 2026, on the [AWS module](docs/aws.md) behind Cloudflare, and BSides
Philly on December 11, 2026 (running v2.0.0). Figures from the October 7–9
event:

| | |
|---|---|
| Teams | 28 |
| Players | 41 (24 attempted or scored) |
| Secure Development scores ingested | 498, none dropped |
| Requests served | about 465,000 on the two busiest days |

Known limits are listed in the open in
[Status and upstream dependencies](docs/operations.md#status-and-upstream-dependencies).

## Quickstart

**See it running in two minutes** — no GitHub org, no OAuth app, nothing to
configure. You need **Docker with Compose v2** and **`openssl`**:

```sh
git clone https://github.com/OWASP/owasp-ctf-in-a-box
cd owasp-ctf-in-a-box
./scripts/dev-stack up
```

It builds the stack, seeds a demo leaderboard and prints the URL to open.
`./scripts/dev-stack score alice-dev juice-shop 3` lands three more solves
live; `./scripts/dev-stack down` tears it down.

**Run a real event** with the guided wizard. You also need the
**[`gh` CLI](https://cli.github.com)**, signed in, and a free GitHub org if
the event runs Secure Development:

```sh
./setup/ctf-setup.sh check      # verify the tooling
./setup/ctf-setup.sh            # guided, prompts for values, resumable
```

It asks only for what your event needs, writes `.env`, does every step it
can automate, and walks you through the few that need the GitHub website.
`--dry-run` previews the steps that change anything. Setup prints a one-time
**admin claim code** once: when the box is up, sign in, open `/admin/claim`
and enter it to become the first organizer (`./setup/ctf-setup.sh
admin-code` prints a new one if it is lost). Everything else — the event's
name, which modules run, which targets — is set at runtime in `/admin`, so
there is no config file to edit.
With Secure Development, the five containers idle at about 665 MB, so give
the event box about 2 GB of memory; without it, scorer and sync do not run.

<p align="center">
  <img alt="The ctf-setup.sh guided wizard: ASCII banner and step-by-step prompts" src="docs/assets/wizard.jpg" width="820">
</p>

**In a cloud instead?** [docs/aws.md](docs/aws.md) (Terraform: ECS Fargate,
ElastiCache and an ALB; sizing options including `scorer_desired_count` in the
[AWS module README](https://github.com/OWASP/owasp-ctf-in-a-box/blob/main/deploy/aws-terraform/README.md))
or [docs/fly.md](docs/fly.md) (one Fly machine). Both deploy scripts warn on a
stale scorer image — see [AWS deploy](docs/aws.md#deploy) and
[Fly image builds](docs/fly.md#1-images-are-built-here-not-by-fly).
Fly runs the whole stack, scorer included, so it needs a scorer image
(`SCORE_IMAGE`) and suits an event that runs Secure Development; a
Quiz/Jeopardy-only event uses Compose or AWS. Every step in detail:
[docs/hosting.md](docs/hosting.md#quickstart-zero-to-a-scored-event).

## The modules

**Secure Development** — a GitHub Action in the contestant's fork runs the
target's tests against the patch and posts the result on the pull request.
The box polls for it about every 30 seconds and the leaderboard recomputes
every 10, so a score normally shows within about 40 seconds of the score
comment.
Six targets, 321 challenges. An unpatched app scores 0, and a correct patch
earns its points; CI checks both directions.

**Quiz** — graded the moment it is answered (all-or-nothing on
multi-select), with an attempt cap and a retry cooldown. Needs no GitHub.

**Jeopardy** — flags are trimmed and matched case-insensitively unless a
challenge is marked case-sensitive, with a submission cooldown and optional
paid hints. Challenges can be hidden or scheduled for later release. Needs no
GitHub.

Quiz and Jeopardy content is written in `/admin` or imported as one JSON
bundle. Around whichever modules you enable, the platform provides:

- **Teams** — self-registration with captains, join codes and `/join/<code>`
  links; **Play solo** makes a team of one.
- **A live leaderboard** with a score-over-time graph from real solve times.
- **The `/admin` panel** — freeze, scoring and registration windows, hints,
  team cap, cooldowns, module content, per-contestant support actions, an
  activity stream, engagement metrics and an audit log. All of it changes at
  runtime, with no rebuild.
- **Event archive** — export the event's content and settings, and import
  them into another box. Contestant progress is not exported.
  The archive holds every flag and quiz answer in plain text, so keep it as
  private as `/admin`.

| Contestant breakdown | Challenge browser |
|---|---|
| ![A contestant's row expanded: total points, solved count, and per-target Secure Development progress](docs/assets/hero.jpg) | ![The challenge browser: one card per vulnerable app, expandable to every challenge with its point value and OWASP category, searchable by challenge, app or OWASP code](docs/assets/challenges.jpg) |

| Jeopardy flag board | Quiz |
|---|---|
| ![The Jeopardy board: challenges grouped by category as compact tiles with points, team solve counts, First blood badges, and a green check once solved](docs/assets/flags.jpg) | ![The quiz: single- and multi-select questions, answered ones collapsed to what they earned and open ones showing choices, remaining attempts and point value](docs/assets/quiz.jpg) |

## Secure Development targets

| Target | Challenges | Points | Notes |
|---|---:|---:|---|
| `vulnerableapp` | 110 | 187 | Largest target |
| `webgoat` | 69 | 137 | Two-stage build: Maven, then the runtime image |
| `dvwa` | 55 | 108 | Needs a MariaDB sibling |
| `securityshepherd` | 40 | 79 | HTTPS, three-container stack |
| `juice-shop` | 38 | 141 | The only target with 6-star challenges |
| `vampi` | 9 | 16 | Small and quick — a good first target |
| **Total** | **321** | **668** | Setup forks all six; pick the live subset in `/admin` |

The rubrics live in `scorer/rubric.owasp/`, vendored from
[OWASP-CTF/dc34-owasp-secure-development-ctf](https://github.com/OWASP-CTF/dc34-owasp-secure-development-ctf).
They are public: the targets and their solutions are already published, so a
private rubric only protects against gaming the checks. To use your own, or
to write new ones, see [docs/scorer.md](docs/scorer.md). Public-fork scoring
requires an org Actions policy allowing `pull_request_target` for
`.github/workflows/ctf-score.yml`, created by `./setup/ctf-setup.sh org`; see
[Prerequisites](docs/hosting.md#prerequisites).

<img src="docs/assets/diagrams/secure-development-loop.svg" alt="A contestant forks a target repository from the event org, patches a vulnerability and opens a pull request. An active org Actions policy allows pull_request_target for .github/workflows/ctf-score.yml, which runs the rubric outside the PR checkout and posts a bot-authored score comment. Sync polls comments about every 30 seconds and resolves the author's GitHub login via ctf:link:github to a player id. Linked authors score immediately through scorer POST /score onto the leaderboard; unlinked authors have their score held in ctf:sd:held:* until they link GitHub before scoring closes, when sync releases it.">

## How it works

One Docker Compose stack. Caddy terminates TLS in front of the Next.js app,
and the app reaches Redis only through a REST proxy on a split network, so
nothing internet-facing can reach Redis directly. Quiz and Jeopardy are
graded inside the app.

Secure Development is graded *outside* the box: the contestant's fork runs a
GitHub Action that boots the target, tests the patch, and posts a score
comment on the pull request. The box's `sync` service polls GitHub for those
comments, so nothing has to reach your box from outside — it works behind NAT,
on a campus network or on venue wifi. Scores only ever go up: a later failing
run never takes back a solve.

<img src="docs/assets/diagrams/score-ingest-overview.svg" alt="A contestant answers quiz and Jeopardy challenges in the app, and opens a patch PR against a fork in the event org. The fork's Action runs the rubric and posts a score comment on the PR. Sync polls that comment about every 30 seconds with zero inbound network surface, resolves the author's GitHub login to a player id (holding the score until they link before close), and sends the score through one audited writer, the scorer's bearer-authed POST /score, which validates and writes monotonically into redis. The app renders the live leaderboard from it.">

<img src="docs/assets/diagrams/system-overview.svg" alt="One docker-compose box at runtime. The contestant browser reaches caddy over HTTPS; caddy proxies to the app; the app reads accounts, teams, links and hints from srh — accounts and hints keyed by player id, teams by team slug, and links by GitHub login — and the leaderboard from scorer, and sends optional Discord webhook announcements directly from the app. Scorer is the one writer for secure-development score state, landing it in redis via srh. Secure-development scores arrive exclusively by sync polling GitHub and posting to scorer directly with zero inbound scoring surface; unlinked authors are held until linked before close. Quiz and Jeopardy score entirely app-side and never touch scorer.">

Components, the score data flow and the security model:
[docs/architecture.md](docs/architecture.md). Why it is built this way:
[docs/decisions.md](docs/decisions.md).

## Running an event

- **Contestants** create an account on the box (or sign in with GitHub if
  turned on) and form or join a team (a team is required to score), then play whichever modules you enabled.
  With Secure Development on, each contestant also links GitHub from their
  profile: a PR scores for the account its author is linked to, and an
  unlinked author's score is held until they link, which must be before
  scoring closes.
- **Organizers** run everything from `/admin`: the schedule, the freeze,
  registration, content, and optional
  [Discord announcements](docs/operations.md#discord-announcements) (including
  scheduled Jeopardy releases and scoring close) — and when one contestant
  gets stuck, they fix that one contestant instead of resetting the event.
  `/admin` flags a failing Discord webhook and surfaces held Secure
  Development scores (searchable by GitHub login in **Support**).
- **Before the doors open**, walk [the security checklist](docs/security-checklist.md).
- **When it's over**, `./setup/ctf-setup.sh teardown` archives the target
  repos; then uninstall the GitHub App and delete the org's Actions secrets
  yourself.

On a Compose box, all state lives in named Docker volumes, so a reboot loses
nothing; the AWS module keeps it in ElastiCache instead. The full
organizer guide is [docs/operations.md](docs/operations.md).

<img src="docs/assets/diagrams/event-lifecycle.svg" alt="An organizer runs ctf-setup.sh to write .env and provision the event org, then claims the first admin seat at /admin/claim with the one-time bootstrap code. Everything else is configured live in /admin before launching the scoring window. During play, contestants score across enabled modules and organizers handle support actions without resetting the event. Afterward, scoring freezes and closes, the organizer exports the event archive, and ctf-setup.sh teardown archives the target repos.">

<p align="center">
  <img alt="Organizer workflow in /admin: enabling Secure Development, Quiz and Jeopardy modules, checking launch status and the scoring schedule, viewing live Overview metrics, and looking up a contestant in Support to inspect their team, points and per-contestant controls without resetting the event" src="docs/assets/organizer-workflow.gif" width="820">
</p>

<p align="center">
  <img alt="Projector display mode (?display=1): event logo, remaining time, live badge, ranked team standings, recent solves feed, sponsor strip and join QR code" src="docs/assets/projector-board.jpg" width="820">
</p>

<p align="center">
  <img alt="Contestant first steps: creating a username and password account, starting a solo team on the profile page, opening the Jeopardy board, submitting a flag and seeing the solved tile" src="docs/assets/contestant-first-steps.gif" width="820">
</p>

## What it is not

- **Not a general CTF platform.** For a conventional jeopardy or
  attack-defense event with maximum flexibility, use
  [CTFd](https://ctfd.io/). This kit's Jeopardy module is deliberately
  smaller.
- **Not a hosted practice gym.** If you don't need to run your *own* event,
  [picoCTF](https://picoctf.org/) needs zero operations.
- **Not an attack trainer.** The flagship module grades *patches*, not
  exploits.

## Documentation

| Read this when you're… | Document |
|---|---|
| Standing the kit up | [docs/hosting.md](docs/hosting.md) — prerequisites, the wizard and every step, player accounts and sign-in providers, the `.env` bootstrap, upgrading from v1 |
| Deploying to a cloud | [docs/aws.md](docs/aws.md) (Terraform: ECS Fargate + ElastiCache + ALB) · [docs/fly.md](docs/fly.md) (one Fly machine) |
| About to open the doors | [docs/security-checklist.md](docs/security-checklist.md) — the one-page pre-event walk |
| Running the event | [docs/operations.md](docs/operations.md) — teams, the admin panel, the module guides, teardown |
| Fixing something | [docs/troubleshooting.md](docs/troubleshooting.md) — symptom by symptom |
| Understanding the system | [docs/architecture.md](docs/architecture.md) — diagram, score data flow, security model, testing |
| Writing a rubric | [docs/scorer.md](docs/scorer.md) — both rubric formats, authoring and building |
| Building a new module | [docs/modules.md](docs/modules.md) — the platform/module contract |
| Asking "why is it like this?" | [docs/decisions.md](docs/decisions.md) — numbered ADRs |

Rendered at **[owasp.github.io/owasp-ctf-in-a-box](https://owasp.github.io/owasp-ctf-in-a-box/)**.

## Contributing and security

Contributions are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) covers the dev
environment, the CI gates and how to propose a module (start with an issue,
not a PR); [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) applies. Before opening
a PR for an issue, read
[Claiming an issue](CONTRIBUTING.md#claiming-an-issue). Questions and chat go to
[the project's channel](https://owasp.slack.com/archives/C0C2RKGSKD5) on the
OWASP Slack ([join](https://owasp.org/slack/invite)). Small,
well-specified work is tagged
[`good first issue`](https://github.com/OWASP/owasp-ctf-in-a-box/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22).
Sign off every commit with `git commit -s`
([Developer Certificate of Origin](https://developercertificate.org/)).

Humans and AI agents alike should read [AGENTS.md](AGENTS.md) before writing
code: it lists the exact commands CI runs and the mistakes this repo has
already made. A change is ready when CI is green and every CodeRabbit review
thread on the latest commit is resolved.

Found a vulnerability in the kit itself? See **[SECURITY.md](SECURITY.md)**.
The targets' vulnerabilities are intentional and out of scope.

## License and credits

Code is **MIT** ([LICENSE](LICENSE)); the documentation — this README and
the Markdown under `docs/` — is **CC BY-SA 4.0** ([docs/LICENSE](docs/LICENSE)),
as the [OWASP Project Policy](https://policy.owasp.org/operational/projects)
requires.

This is an **OWASP Foundation** incubator project —
[owasp.org/projects/ctf-in-a-box](https://owasp.org/projects/ctf-in-a-box).
The rubrics come from the
[OWASP-CTF](https://github.com/OWASP-CTF/dc34-owasp-secure-development-ctf)
event; this kit exists because that event was worth running more than once.
The vulnerable targets are not vendored: events fork them from their own
upstreams, and each keeps its own license —
[Juice Shop](https://github.com/juice-shop/juice-shop),
[WebGoat](https://github.com/WebGoat/WebGoat),
[Security Shepherd](https://github.com/OWASP/SecurityShepherd) and
[VulnerableApp](https://github.com/SasanLabs/VulnerableApp) are OWASP
projects; [DVWA](https://github.com/digininja/DVWA) and
[VAmPI](https://github.com/erev0s/VAmPI) are community projects.

OWASP® is a registered trademark of the OWASP Foundation. OWASP does not
endorse or recommend any product or service, including the targets and
services this kit integrates with.
