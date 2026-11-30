#!/usr/bin/env bash
# Proves what the app reads at BUILD time versus at RUNTIME now that config
# v2 has deleted the event.yaml bake (issue #386 part 4). The app image no
# longer takes an EVENT_CONFIG_B64 build arg at all — everything that used to
# be baked (the admin claim-code hash, the GitHub fork org, the event's name, which
# Secure Development targets run) is now read at request time, from `.env`
# (ADMIN_CLAIM_CODE_HASH, GITHUB_ORG) or from /admin settings in Redis (name, targets).
# So a single image is built ONCE, and every scenario below is a different
# runtime `docker run -e ...` against that same image, not a different build.
#
# The event's name and which Secure Development targets run are runtime
# /admin settings (issue #386) and are not baked at all, so a build with no
# Redis behind it must fail open to their spec defaults — the name, and all
# six targets — rather than render nothing, an error, or a name baked from
# this file.
#
# The six `targets.tsv` targets are NOT gated by anything this script passes:
# which Secure Development targets run is an admin-panel setting read from
# Redis at request time, and with no Redis behind this run every one of them
# renders regardless. This script pins that: DVWA and VAmPI AND WebGoat all
# render even though nothing here names any of them. The reverse — that the
# admin-chosen subset actually narrows what renders — is pinned by the
# /challenges page's own vitest suite, not here.
#
# ChallengeGrid (the /challenges app list) is a Client Component, but its
# server parent reads the live target list from Redis (`getEnabledApps`) and
# passes it down as props, so the route renders dynamically (`ƒ /challenges`
# in the build output, not `○`) and Next.js still emits the rendered app
# names into the server HTML response body on every request — no need to
# fall back to grepping the flight/__NEXT_DATA__ payload separately.
set -euo pipefail
cd "$(dirname "$0")/.."

. scripts/lib/acceptance-lib.sh

cleanup() {
  docker rm -f web-acceptance web-default web-noscorer web-launched aa-redis aa-srh >/dev/null 2>&1 || true
  docker network rm aa-net >/dev/null 2>&1 || true
}
trap cleanup EXIT

# Waits (up to ~60s) for a container to answer GET / and prints the body.
# Every caller captures stdout with $(...), so the FAIL line goes to stderr:
# on stdout it would land in the caller's variable, `set -e` would exit on
# the assignment, and the log would stop with no reason.
wait_for_html() {
  local url=$1 deadline=$((SECONDS + 60))
  until curl -sf "$url" 2>/dev/null; do
    [ "$SECONDS" -ge "$deadline" ] && { echo "FAIL: $url never came up" >&2; return 1; }
    sleep 1
  done
}

# A fixed, obviously-synthetic sha, so the /health assertion below is checking
# that THIS build arg arrived rather than that some sha did. `git rev-parse`
# would pass even if the arg were dropped and the route fell back to a value it
# read some other way.
ACCEPTANCE_REV=abcdef123456
# ONE build, no EVENT_CONFIG_B64 — the app image no longer takes it. Every
# scenario below reuses this same image with different runtime env.
docker build -f apps/web/Dockerfile -t ctf-web:acceptance \
  --build-arg APP_BUILD_REV="$ACCEPTANCE_REV" \
  --build-arg APP_BUILT_AT=2026-01-01T00:00:00Z .
# pins: ctf-web:acceptance is built by this script
docker run -d --name web-acceptance -p 3100:3000 \
  -e BETTER_AUTH_SECRET=acceptance-app-secret-32-characters-min -e BETTER_AUTH_URL=http://localhost:3100 \
  -e SCORE_IMAGE=ghcr.io/example/score:acceptance \
  -e GITHUB_ORG=acceptance-org -e ADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9 ctf-web:acceptance

HOME_HTML=$(wait_for_html http://localhost:3100/)

# The Report-Only CSP is only worth anything if Next stamps the header's nonce
# on its own scripts. That happens in the built server's render, which no
# vitest suite reaches, so it is checked here against the production image.
echo "--- every script on / carries the Report-Only CSP's per-request nonce; the enforced CSP is unchanged"
# A transport error (the container died after wait_for_html) would otherwise
# end the run on this assignment under `set -e` with no reason in the log.
CSP_HEADERS=$(curl -s -D - -o "${TMPDIR:-/tmp}/aa-csp-body.html" http://localhost:3100/) ||
  { echo "FAIL: could not fetch / for the CSP check"; exit 1; }
if ! grep -qi "^content-security-policy: frame-ancestors 'none'" <<< "$CSP_HEADERS"; then
  echo "FAIL: / is missing the enforced 'Content-Security-Policy: frame-ancestors 'none'' header"; exit 1
fi
# `|| true` on each grep that may match nothing: under `pipefail` a no-match
# grep fails the whole substitution and `set -e` exits on the assignment, so
# the FAIL lines below would never print and the log would just stop. `sed -n
# .../p` keeps a Report-Only header without a nonce from passing through whole.
CSP_NONCE=$({ grep -i "^content-security-policy-report-only:" <<< "$CSP_HEADERS" || true; } | sed -nE "s/.*'nonce-([A-Za-z0-9+\/=_-]+)'.*/\1/p" | tr -d '\r')
if [ -z "$CSP_NONCE" ]; then
  echo "FAIL: / has no Content-Security-Policy-Report-Only header with a nonce"; exit 1
fi
CSP_SCRIPTS=$({ grep -o "<script" "${TMPDIR:-/tmp}/aa-csp-body.html" || true; } | wc -l | tr -d ' ')
CSP_STAMPED=$(grep -o "<script[^>]*>" "${TMPDIR:-/tmp}/aa-csp-body.html" | grep -cF "nonce=\"$CSP_NONCE\"" || true)
rm -f "${TMPDIR:-/tmp}/aa-csp-body.html"
if [ "$CSP_SCRIPTS" -eq 0 ] || [ "$CSP_STAMPED" -lt "$CSP_SCRIPTS" ]; then
  echo "FAIL: only $CSP_STAMPED of $CSP_SCRIPTS <script> tags on / carry the header's nonce $CSP_NONCE"; exit 1
fi

# web-acceptance has NO Redis at all. Since #464 the module pages are behind
# the launch lock, which fails CLOSED on an unreadable settings read — so a box
# whose datastore is down must redirect a visitor away from /challenges rather
# than render it. That is the right answer, and asserted here.
echo "--- with Redis unreachable, /challenges redirects to the landing page (launch lock fails closed)"
got="$(curl -s -o /dev/null -w '%{http_code} %{redirect_url}' http://localhost:3100/challenges)" ||
  { echo "FAIL: could not fetch /challenges for the launch-lock check"; exit 1; }
case "$got" in
  30[1278]" http://localhost:3100/") ;;
  *) echo "FAIL: /challenges with Redis down should redirect to /, got: $got"; exit 1 ;;
esac

# The page content checks below need a LAUNCHED event, which needs a settings
# hash to launch: a real redis behind srh, with scoringStartsAt written the
# way /admin's Launch writes it. web-launched is web-acceptance's twin with it.
echo "--- booting redis + srh for the launched containers"
AA_SRH_TOKEN=acceptance-srh-token
docker network create aa-net >/dev/null
docker run -d --name aa-redis --network aa-net --network-alias redis \
  redis:8-alpine@sha256:becdda6c7f4b3fb42e42fd7f120bbf5c54c4caaaf16f26da24e4563d2c1f0576 >/dev/null
docker run -d --name aa-srh --network aa-net --network-alias srh \
  -e SRH_MODE=env -e SRH_TOKEN="$AA_SRH_TOKEN" -e SRH_CONNECTION_STRING=redis://redis:6379 \
  hiett/serverless-redis-http:latest@sha256:5b0bb9239fce53abf87b2018a7a0deb9ec7bd900c5360738fe5fbeeb426f9150 >/dev/null
aa_deadline=$((SECONDS + 30))
until docker exec aa-redis redis-cli ping 2>/dev/null | grep -q PONG; do
  [ "$SECONDS" -ge "$aa_deadline" ] && { echo "FAIL: acceptance redis never answered"; exit 1; }
  sleep 1
done
acc_mark_v2_schema aa-redis
docker exec aa-redis redis-cli HSET ctf:admin:settings scoringStartsAt "2000-01-01T00:00:00Z" >/dev/null
AA_REDIS_ENV="-e UPSTASH_REDIS_REST_URL=http://srh:80 -e UPSTASH_REDIS_REST_TOKEN=$AA_SRH_TOKEN"
# shellcheck disable=SC2086  # AA_REDIS_ENV is two -e flags on purpose
# pins: ctf-web:acceptance is built by this script
docker run -d --name web-launched --network aa-net -p 3103:3000 $AA_REDIS_ENV \
  -e BETTER_AUTH_SECRET=acceptance-app-secret-32-characters-min -e BETTER_AUTH_URL=http://localhost:3103 \
  -e SCORE_IMAGE=ghcr.io/example/score:acceptance \
  -e GITHUB_ORG=acceptance-org -e ADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9 ctf-web:acceptance >/dev/null
CHALLENGES_HTML=$(wait_for_html http://localhost:3103/challenges)

# A bare `grep -q` under `set -e` fails with no message at all; every positive
# assertion goes through this so a red run says what was missing.
# A here-string rather than a pipe: `grep -q` exits on the first match, and
# under `pipefail` a page larger than the pipe buffer would SIGPIPE the writer
# and turn a genuine match into a false failure.
expect_in() { # haystack needle what
  if ! grep -qF -- "$2" <<< "$1"; then echo "FAIL: $3 (missing: $2)"; exit 1; fi
}

echo "--- /admin/claim renders its signed-out state, not the error boundary"
# A static segment beside /admin/[tab]: a routing slip would open the panel's
# Forbidden wall here instead, and a render error would show the boundary.
CLAIM_HTML=$(wait_for_html http://localhost:3103/admin/claim)
expect_in "$CLAIM_HTML" "Sign in first" "/admin/claim did not render its signed-out state"
if grep -qF "Forbidden" <<< "$CLAIM_HTML"; then echo "FAIL: /admin/claim rendered the Forbidden wall"; exit 1; fi

echo "--- identity fails open to the default name (no Redis behind this run)"
# Identity fails OPEN to the spec default when there is no Redis to read
# (issue #386): the title must be the default name, not empty, not an error.
expect_in "$HOME_HTML" "<title>OWASP CTF in a Box</title>" "landing page title is not the default event name without settings"
echo "--- no DC34 branding"
if grep -qi "DEF CON" <<< "$HOME_HTML$CHALLENGES_HTML"; then echo "FAIL: DC34 leaked"; exit 1; fi
echo "--- all six targets render; no admin-chosen subset is stored, so the default applies"
# With no Redis behind this run, the app has no secureDevTargets to read and
# defaults to all six — DVWA and VAmPI AND WebGoat must all render even
# though nothing above named any of them. Which targets actually run is
# chosen in /admin at request time; that subset behaviour is pinned by the
# /challenges page's own vitest suite, not this script.
expect_in "$CHALLENGES_HTML" "DVWA" "target DVWA not rendered"
expect_in "$CHALLENGES_HTML" "VAmPI" "target VAmPI not rendered"
expect_in "$CHALLENGES_HTML" "WebGoat" "target WebGoat not rendered"

echo "--- fork links use GITHUB_ORG, not a hardcoded OWASP-CTF"
expect_in "$CHALLENGES_HTML" "github.com/acceptance-org/DVWA" "fork link does not use GITHUB_ORG"
expect_in "$CHALLENGES_HTML" "github.com/acceptance-org/VAmPI" "fork link does not use GITHUB_ORG"
expect_in "$CHALLENGES_HTML" "github.com/acceptance-org/WebGoat" "fork link does not use GITHUB_ORG"
if grep -q "github.com/OWASP-CTF/" <<< "$CHALLENGES_HTML"; then
  echo "FAIL: custom-org run still links OWASP-CTF forks"; exit 1
fi

echo "--- with a scorer image, secure-development is the only default board"
# "The game" alone is a substring of "The games" and would pass with 0 or
# many boards on the page too — pin the exact singular heading instead.
expect_in "$HOME_HTML" "The game</h2>" "landing page does not present exactly one board"
if grep -qF "No boards are open yet." <<< "$HOME_HTML"; then
  echo "FAIL: landing page shows the no-boards state although a scorer image is set"; exit 1
fi
for route in /quiz /flags /ai; do
  code=$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:3100$route") ||
    { echo "FAIL: could not fetch $route for the content-module check"; exit 1; }
  if [ "$code" != "404" ]; then echo "FAIL: $route returned $code, want 404 — a content module is on by default"; exit 1; fi
done

echo "--- /admin renders its shell, on both URL shapes"
# Issue #312: every /admin URL 500'd in production for a release while this
# script, `next build`, vitest and CI were all green. The route files called
# resolveAdminTab(), which lived in a `"use client"` module — a client
# REFERENCE, not a callable — so the throw happened at REQUEST time, in a
# place no build step and no unit test can reach.
#
# Asserting on rendered COPY, not on a status code: the app streams the shell
# with HTTP 200 and the failure arrives inside the body, so
# `curl -o /dev/null -w %{http_code} /admin` returns 200 on a fully dead panel.
#
# Signed out is the point. requireAdmin refuses, AdminPanel renders its
# "Forbidden / Organizer access only" wall, and seeing that wall proves the
# whole chain ran: the route file executed, the tab helper was callable, and
# the panel rendered. The bug replaced this wall with the error boundary.
#
# Both shapes, because they are different route files with different bugs to
# hit: /admin is page.tsx, /admin/<tab> is [tab]/page.tsx.
for admin_path in /admin /admin/overview; do
  ADMIN_HTML=$(wait_for_html "http://localhost:3100${admin_path}")
  expect_in "$ADMIN_HTML" "Organizer access only" "${admin_path} did not render the admin shell"
  if grep -qF "That didn't load" <<< "$ADMIN_HTML"; then
    echo "FAIL: ${admin_path} rendered the error boundary (see issue #312)"; exit 1
  fi
done

echo "--- /health reports the build stamp the image was built with"
# Built above with --build-arg APP_BUILD_REV/APP_BUILT_AT, so this proves the
# whole chain: compose arg -> Dockerfile ARG -> runtime ENV -> the route. Each
# link is invisible on its own, and a broken one degrades to "unknown" rather
# than erroring — exactly the silent failure /health exists to rule out.
HEALTH_JSON=$(wait_for_html http://localhost:3100/health)
expect_in "$HEALTH_JSON" '"status":"ok"' "/health did not report ok"
expect_in "$HEALTH_JSON" "\"revision\":\"$ACCEPTANCE_REV\"" "/health did not carry APP_BUILD_REV through the build"
expect_in "$HEALTH_JSON" '"version":"' "/health did not report a version"
# The payload is public and unauthenticated: it must stay a build stamp.
for leak in BETTER_AUTH GITHUB_CLIENT SRH_TOKEN REDIS_PASSWORD UPSTASH; do
  if grep -qF -- "$leak" <<< "$HEALTH_JSON"; then
    echo "FAIL: /health leaked $leak"; exit 1
  fi
done

echo "--- /health/deep reports Redis down on a box that has none, and discloses nothing else"
# web-acceptance runs with no srh/redis at all, which makes this the
# anti-vacuous case for free: the deep check has to answer 503 and NAME
# redis. A 200 here would mean the probe is not probing. It must also stay
# under /health's disclosure rule — two words per dependency, no host, no
# error text — so the same leak loop runs against it.
DEEP_BODY=$(mktemp)
DEEP_CODE=$(curl -s -o "$DEEP_BODY" -w '%{http_code}' http://localhost:3100/health/deep) ||
  { echo "FAIL: could not fetch /health/deep"; rm -f "$DEEP_BODY"; exit 1; }
DEEP_JSON=$(cat "$DEEP_BODY"); rm -f "$DEEP_BODY"
if [ "$DEEP_CODE" != "503" ]; then echo "FAIL: /health/deep returned $DEEP_CODE with no Redis, want 503"; exit 1; fi
expect_in "$DEEP_JSON" '"status":"degraded"' "/health/deep did not report degraded without Redis"
expect_in "$DEEP_JSON" '"redis":"down"' "/health/deep did not name redis as the failed dependency"
# #464: with no settings to read, the launch state is unknown, never a guess.
expect_in "$DEEP_JSON" '"launched":null' "/health/deep did not report launched:null on a box that cannot read its settings"
for leak in BETTER_AUTH GITHUB_CLIENT SRH_TOKEN REDIS_PASSWORD UPSTASH http:// ECONNREFUSED; do
  if grep -qF -- "$leak" <<< "$DEEP_JSON"; then
    echo "FAIL: /health/deep leaked $leak"; exit 1
  fi
done

echo "--- without a scorer image, nothing is enabled and the landing page says so"
# pins: ctf-web:acceptance is built by this script
docker run -d --name web-noscorer -p 3102:3000 \
  -e BETTER_AUTH_SECRET=acceptance-app-secret-32-characters-min -e BETTER_AUTH_URL=http://localhost:3102 ctf-web:acceptance
NOSCORER_HTML=$(wait_for_html http://localhost:3102/)
expect_in "$NOSCORER_HTML" "No boards are open yet." "no-scorer build did not render the no-boards state"
expect_in "$NOSCORER_HTML" "An organizer switches them on in the admin panel." "no-boards state lacks the pointer to /admin"
code=$(curl -s -o /dev/null -w '%{http_code}' http://localhost:3102/challenges) ||
  { echo "FAIL: could not fetch /challenges on the no-scorer box"; exit 1; }
if [ "$code" != "404" ]; then echo "FAIL: /challenges returned $code without a scorer image, want 404"; exit 1; fi

echo "--- default run (no GITHUB_ORG) is neutral (no DEF CON, name OWASP CTF in a Box)"
# SAME image as web-acceptance — this is a runtime env difference, not a
# rebuild: config v2 has nothing left for a second build to bake.
# On the launched redis too, so its /challenges renders (see web-launched).
# shellcheck disable=SC2086  # AA_REDIS_ENV is two -e flags on purpose
# pins: ctf-web:acceptance is built by this script
docker run -d --name web-default --network aa-net -p 3101:3000 $AA_REDIS_ENV \
  -e BETTER_AUTH_SECRET=acceptance-app-secret-32-characters-min -e BETTER_AUTH_URL=http://localhost:3101 \
  -e SCORE_IMAGE=ghcr.io/example/score:acceptance ctf-web:acceptance
DEFAULT_HTML=$(wait_for_html http://localhost:3101/)
DEFAULT_CHALLENGES_HTML=$(wait_for_html http://localhost:3101/challenges)
if grep -qi "DEF CON" <<< "$DEFAULT_HTML"; then echo "FAIL: default run carries DC34"; exit 1; fi
# "OWASP CTF in a Box" alone is vacuous: the landing page's evaluator card hardcodes
# that string in prose regardless of the event's runtime identity. Assert the
# actual title tag, like the identity-fails-open check near the top of this
# script does.
expect_in "$DEFAULT_HTML" "<title>OWASP CTF in a Box</title>" "default run does not carry the neutral name in the page title"

echo "--- with no GITHUB_ORG, /challenges renders bare repo names and no fork link"
# forkUrl(org, id) returns null for an empty org (apps.ts) — no OWASP-CTF
# fallback any more, since there is nothing baked to fall back to. The page
# renders the bare repo name instead of a link.
expect_in "$DEFAULT_CHALLENGES_HTML" "DVWA" "default run's /challenges does not render the DVWA repo name"
if grep -q "acceptance-org" <<< "$DEFAULT_CHALLENGES_HTML"; then
  echo "FAIL: default run's /challenges links acceptance-org even though GITHUB_ORG was not set"; exit 1
fi
# "DVWA" above also matches the challenge card's title text, so it passes
# whether or not a fork link rendered. Assert no fork link at all — for ANY
# org, not just acceptance-org, so a leftover/mistaken org value still fails.
if grep -qE 'github\.com/[^"]+/DVWA' <<< "$DEFAULT_CHALLENGES_HTML"; then
  echo "FAIL: default run's /challenges renders a DVWA fork link even though GITHUB_ORG was not set"; exit 1
fi

echo "ACCEPTANCE PASS"
