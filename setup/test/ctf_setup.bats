#!/usr/bin/env bats

# Config v2 (#386): there is no event.yaml. The bootstrap plane is `.env` —
# GITHUB_ORG (the event org), ADMIN_CLAIM_CODE_HASH (the hash of the one-time
# code that claims the first admin seat, ADR 72) and SCORE_IMAGE, whose NON-EMPTINESS is how the box says "this event runs
# Secure Development". Everything else an organizer changes — the module set,
# the SD targets, identity, schedule — is a runtime /admin setting.
setup() {
  cd "$BATS_TEST_TMPDIR"
  _env_fixture
  SCRIPT="$BATS_TEST_DIRNAME/../ctf-setup.sh"
}

# The default bootstrap .env: an event that RUNS Secure Development.
_env_fixture() {
  cat > .env <<'EOF'
GITHUB_ORG=test-event-org
ADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9
SCORE_IMAGE=ghcr.io/fixture/score:latest
EOF
}

# ...and one that does not: SCORE_IMAGE empty, so every fork/scorer step is
# skipped and only the app comes up.
_env_fixture_no_secdev() {
  cat > .env <<'EOF'
GITHUB_ORG=test-event-org
ADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9
SCORE_IMAGE=
EOF
}

# App-only doctor environment with Redis configured, but no org-scoped checks.
_redis_doctor_env() {
  cat > .env <<'EOF'
GITHUB_ORG=
ADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9
SCORE_IMAGE=
REDIS_PASSWORD=test-password
EOF
}

# Mock only Docker commands used by the Redis compatibility doctor check.
# Configure behavior through REDIS_RUNNING, REDIS_MARKER, REDIS_SCAN_KEY,
# REDIS_FAIL_GET, and REDIS_FAIL_SCAN environment variables.
_stub_redis_docker() {
  mkdir -p "$BATS_TEST_TMPDIR/redis-stub"
  cat > "$BATS_TEST_TMPDIR/redis-stub/docker" <<'DOCKER'
#!/usr/bin/env bash
echo "docker $*" >> "$BATS_TEST_TMPDIR/docker.calls"

case "$*" in
  *"ps --services --status running"*)
    [ "${REDIS_FAIL_PS:-0}" = 1 ] && exit 1
    [ "${REDIS_RUNNING:-1}" = 1 ] && printf 'redis\n'
    exit 0
    ;;
  *"GET ctf:meta:schema-version"*)
    [ "${REDIS_FAIL_GET:-0}" = 1 ] && exit 1
    if [ -n "${REDIS_MARKER:-}" ]; then
      printf '%s\n' "$REDIS_MARKER"
    fi
    exit 0
    ;;
  *"--scan --pattern"*)
    [ "${REDIS_FAIL_SCAN:-0}" = 1 ] && exit 1
    if [ -n "${REDIS_SCAN_KEY:-}" ]; then
      printf '%s\n' "$REDIS_SCAN_KEY"
    fi
    exit 0
    ;;
  *)
    exit 1
    ;;
esac
DOCKER
  chmod +x "$BATS_TEST_TMPDIR/redis-stub/docker"
}

@test "org --dry-run plans the full idempotent sequence per target" {
  run env SCORE_IMAGE=ghcr.io/myorg/custom-score:v2 bash "$SCRIPT" org --dry-run
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "gh repo fork digininja/DVWA --org test-event-org --fork-name DVWA"
  echo "$output" | grep -qF "create refs/heads/ctf on test-event-org/DVWA from digininja/DVWA@d45ba3c"
  echo "$output" | grep -qF "branch protection on test-event-org/DVWA:ctf"
  echo "$output" | grep -qF "create an active Actions policy on test-event-org"
  echo "$output" | grep -qF ".github/workflows/ctf-score.yml on ctf"
  echo "$output" | grep -qF "disable every workflow on test-event-org/DVWA"
  echo "$output" | grep -qF "docker push ghcr.io/test-event-org/score:latest"
  echo "$output" | grep -qF "docker image inspect --format '{{.Architecture}}' ghcr.io/myorg/custom-score:v2"
  [ -z "$(echo "$output" | grep -F "OWASP-CTF/")" ]
  [ ! -e dist ]  # dry-run writes nothing
}

@test "org: an empty SCORE_IMAGE means no Secure Development — nothing forked, and it says how to enable it" {
  # Config v2 (#386): SCORE_IMAGE is the switch. Empty is not an error any
  # more (an app-only event has no scorer image), but it must not be silent
  # either — an organizer who MEANT to run Secure Development and forgot the
  # image would otherwise read "nothing to do" as "done".
  _env_fixture_no_secdev
  run bash "$SCRIPT" org --dry-run
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF -- "does not run Secure Development"
  echo "$output" | grep -qF -- "docs/scorer.md"
  # Must plan no mutation at all
  [ -z "$(echo "$output" | grep -F -- "gh repo fork")" ]
  [ -z "$(echo "$output" | grep -F -- "docker pull")" ]
  [[ "$output" != *"ghcr.io/owasp-ctf/score"* ]]
}

@test "org: a quoted-empty SCORE_IMAGE is empty too — compose starts no scorer, so nothing is forked" {
  # `SCORE_IMAGE=""` is empty to docker compose, so the box runs no Secure
  # Development. Read as the two-character string `""`, this script would
  # fork and mirror for an event whose box never starts a scorer.
  cat > .env <<'ENV'
GITHUB_ORG="test-event-org"
ADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9
SCORE_IMAGE=""
ENV
  run bash "$SCRIPT" org --dry-run
  [ "$status" -eq 0 ]
  [ -z "$(echo "$output" | grep -F -- "gh repo fork")" ]
  echo "$output" | grep -qF -- "does not run Secure Development"
}

@test "org: a quoted, exported GITHUB_ORG is read without its quotes" {
  cat > .env <<'ENV'
export GITHUB_ORG="test-event-org"
ADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9
SCORE_IMAGE = ghcr.io/fixture/score:latest
ENV
  run bash "$SCRIPT" org --dry-run
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "gh repo fork digininja/DVWA --org test-event-org --fork-name DVWA"
}

# Fail closed: a SCORE_IMAGE the reader cannot read the way compose does
# stops the command. Read as empty it would skip Secure Development; read as
# the literal text it would provision it. Neither may happen silently.
@test "org: an unterminated SCORE_IMAGE quote stops the command, SD neither on nor off" {
  printf 'GITHUB_ORG=test-event-org\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE="ghcr.io/fixture/score:latest\n' > .env
  run env -u SCORE_IMAGE bash "$SCRIPT" org --dry-run
  [ "$status" -ne 0 ]
  echo "$output" | grep -qF 'SCORE_IMAGE has an unterminated quote'
  [ -z "$(echo "$output" | grep -F -e 'gh repo fork' -e 'does not run Secure Development')" ]
}

@test "org: an interpolated SCORE_IMAGE stops the command, SD neither on nor off" {
  printf 'GITHUB_ORG=test-event-org\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=${SCORER_IMAGE:-}\n' > .env
  run env -u SCORE_IMAGE bash "$SCRIPT" org --dry-run
  [ "$status" -ne 0 ]
  echo "$output" | grep -qF 'SCORE_IMAGE uses interpolation'
  [ -z "$(echo "$output" | grep -F -e 'gh repo fork' -e 'does not run Secure Development')" ]
}

@test "runs_secdev exits non-zero on an unreadable SCORE_IMAGE rather than answering" {
  printf 'SCORE_IMAGE=$SCORER_IMAGE\n' > bad.env
  run bash -c 'CMD=__selftest source "$1"; OUT=bad.env; if runs_secdev; then echo ON; else echo OFF; fi' _ "$SCRIPT"
  [ "$status" -ne 0 ]
  [ -z "$(echo "$output" | grep -x -e ON -e OFF)" ]
}

@test "org: an env file that exists but cannot be read stops the command" {
  printf 'GITHUB_ORG=test-event-org\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=ghcr.io/fixture/score:latest\n' > locked.env
  chmod 000 locked.env
  if [ -r locked.env ]; then
    # root reads through mode 000; a directory is unreadable as an env file
    # for everyone, and must fail the same way.
    rm -f locked.env
    mkdir locked.env
  fi
  run env -u SCORE_IMAGE bash "$SCRIPT" org --dry-run --out locked.env
  chmod 600 locked.env 2>/dev/null || true
  [ "$status" -ne 0 ]
  [ -z "$(echo "$output" | grep -F -e 'gh repo fork' -e 'does not run Secure Development')" ]
}

# The switch is the value the BOX carries, not one an operator exported: an
# exported SCORE_IMAGE overrides only the image to mirror (a one-off retag),
# because docker compose reads the file to decide which services exist at
# all. An env var that could flip the switch would have `org` forking six
# repos for an event whose stack runs no scorer.
@test "org: an exported SCORE_IMAGE does not turn Secure Development on for an env file that says otherwise" {
  _env_fixture_no_secdev
  run env SCORE_IMAGE=ghcr.io/exported/score:v9 bash "$SCRIPT" org --dry-run
  [ "$status" -eq 0 ]
  [ -z "$(echo "$output" | grep -F -- "gh repo fork")" ]
  [ -z "$(echo "$output" | grep -F -- "docker pull")" ]
  echo "$output" | grep -qF -- "does not run Secure Development"
}

# A missing env file is not an app-only event. Reading every key as empty
# made `teardown` print "nothing to tear down" and exit 0 on a box whose six
# forks were all still there — the most expensive possible way to be wrong.
@test "teardown refuses a missing env file instead of reading it as 'no Secure Development'" {
  rm -f .env
  run bash "$SCRIPT" teardown --dry-run
  [ -z "$(printf '%s' "$output" | grep -F 'nothing to tear down')" ]
  echo "$output" | grep -qF -- ".env not found"
  [ "$status" -ne 0 ]
}

@test "doctor refuses a missing env file, naming the file" {
  rm -f .env
  run bash "$SCRIPT" doctor
  [ -z "$(printf '%s' "$output" | grep -F 'no provisioned content')" ]
  echo "$output" | grep -qF -- "not found"
  [ "$status" -ne 0 ]
}

@test "org, render and upgrade refuse a missing env file too" {
  rm -f .env
  for c in org render upgrade; do
    run bash "$SCRIPT" "$c" --dry-run
    echo "$c: $output"
    [ "$status" -ne 0 ]
    echo "$output" | grep -qF -- "not found"
  done
  # `check` and `secrets` must NOT gain the guard: one inspects the local
  # toolchain, the other CREATES the file.
  run bash "$SCRIPT" secrets --out .env.guard.test
  [ "$status" -eq 0 ]
}

# docker compose's .env reader ignores a trailing `# comment`, and organizers
# annotate this file. A value read as "myorg  # the disposable one" would be
# forked into as a repo owner of that name and printed as the org doctor
# inspected.
@test "env_val strips a trailing comment and surrounding whitespace" {
  printf 'GITHUB_ORG=test-event-org   # the disposable one\nADMIN_CLAIM_CODE_HASH= 3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9 \nSCORE_IMAGE=ghcr.io/fixture/score:latest\n' > .env
  run bash "$SCRIPT" org --dry-run
  [ "$status" -eq 0 ]
  [ -z "$(echo "$output" | grep -F 'disposable one')" ]
  echo "$output" | grep -qF -- "gh repo fork digininja/DVWA --org test-event-org --fork-name DVWA"
}

@test "org: a missing GITHUB_ORG fails with a clean message naming the key" {
  printf 'ADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=ghcr.io/fixture/score:latest\n' > .env
  run bash "$SCRIPT" org --dry-run
  [ "$status" -ne 0 ]
  [ -z "$(echo "$output" | grep -F -- "gh repo fork")" ]
  echo "$output" | grep -qF -- "GITHUB_ORG"
}

@test "render writes per-target workflows with all placeholders substituted" {
  run bash "$SCRIPT" render
  [ "$status" -eq 0 ]
  [ -f dist/workflows/dvwa.ctf-score.yml ]
  [ -f dist/workflows/vampi.ctf-score.yml ]
  grep -q "EVENT_ORG: test-event-org" dist/workflows/dvwa.ctf-score.yml
  grep -q "TARGET: dvwa" dist/workflows/dvwa.ctf-score.yml
  grep -q "APP_URL: http://dvwa:80" dist/workflows/dvwa.ctf-score.yml
  grep -q "APP_URL: http://vampi:5000" dist/workflows/vampi.ctf-score.yml
  # No placeholder survives rendering
  [ -z "$(grep -E "<EVENT_ORG>|<TARGET>|<APP_URL>" dist/workflows/dvwa.ctf-score.yml)" ]
  [ -z "$(grep -E "<EVENT_ORG>|<TARGET>|<APP_URL>" dist/workflows/vampi.ctf-score.yml)" ]
  # The rendered workflow keeps the re-run cap (modules.md section 6.3)
  grep -q "concurrency:" dist/workflows/dvwa.ctf-score.yml
  grep -q "group: ctf-score-dvwa-" dist/workflows/dvwa.ctf-score.yml
  grep -q "COOLDOWN_MINUTES" dist/workflows/dvwa.ctf-score.yml
}

@test "org --dry-run honors SCORE_IMAGE env var for the mirror source" {
  run env SCORE_IMAGE=ghcr.io/myorg/custom-score:v2 bash "$SCRIPT" org --dry-run
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF -- "docker pull ghcr.io/myorg/custom-score:v2"
  echo "$output" | grep -qF -- "docker tag ghcr.io/myorg/custom-score:v2 ghcr.io/test-event-org/score:latest"
  [[ "$output" != *"docker pull ghcr.io/owasp-ctf/score:latest"* ]]
}

@test "org --dry-run reads SCORE_IMAGE from .env when env var unset" {
  printf 'GITHUB_ORG=test-event-org\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=ghcr.io/other/score:pinned\n' > .env
  run env -u SCORE_IMAGE bash "$SCRIPT" org --dry-run
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF -- "docker pull ghcr.io/other/score:pinned"
  [[ "$output" == *"docker tag ghcr.io/other/score:pinned ghcr.io/test-event-org/score:latest"* ]]
}

@test "secrets generates all required values" {
  run bash "$SCRIPT" secrets --out .env.test
  [ "$status" -eq 0 ]
  for var in BETTER_AUTH_SECRET SRH_TOKEN SCORER_TOKEN REDIS_PASSWORD; do
    grep -qE "^${var}=.{20,}" .env.test
  done
}

# Config v2 (#386): the generated env file is the WHOLE bootstrap plane now,
# so the bootstrap keys have to be in the template an organizer edits — an
# absent key is one nobody knows to fill in.
@test "secrets emits the bootstrap keys event.yaml used to carry" {
  run bash "$SCRIPT" secrets --out .env.bootstrap.test
  [ "$status" -eq 0 ]
  grep -qx "GITHUB_ORG=" .env.bootstrap.test
  # SCORE_IMAGE is documented but not assigned: the wizard's step 3 asks it,
  # and an assigned empty value would read as an answered "no".
  [ -z "$(grep -E '^[[:space:]]*SCORE_IMAGE[[:space:]]*=' .env.bootstrap.test)" ]
  grep -qF "# SCORE_IMAGE=" .env.bootstrap.test
  grep -qF "/admin/claim" .env.bootstrap.test
  [ -z "$(grep -F ADMIN_LOGINS .env.bootstrap.test)" ]
}

# The admin claim code (ADR 72): the file carries only its hash; the code is
# printed once, here, and nowhere else.
@test "secrets writes a valid claim-code hash and prints the code once" {
  run bash "$SCRIPT" secrets --out .env.claim.test
  [ "$status" -eq 0 ]
  code="$(printf '%s\n' "$output" | grep -oE '([0-9a-f]{4}-){7}[0-9a-f]{4}' | head -1)"
  [ -n "$code" ]
  [ "$(printf '%s\n' "$output" | grep -cF "$code")" -eq 1 ]
  [ -z "$(grep -F "$code" .env.claim.test)" ]
  [ -z "$(grep -F "$(printf '%s' "$code" | tr -d -)" .env.claim.test)" ]
  want="$(bash -c '. "$1"; claim_code_hash "$2"' _ "$BATS_TEST_DIRNAME/../../scripts/lib/claim-code.sh" "$code")"
  [ "$(grep -c '^ADMIN_CLAIM_CODE_HASH=' .env.claim.test)" -eq 1 ]
  grep -qx "ADMIN_CLAIM_CODE_HASH=$want" .env.claim.test
}

@test "secrets --dry-run writes nothing and prints no code" {
  run bash "$SCRIPT" secrets --dry-run --out .env.dry.test
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "DRY-RUN: would write .env.dry.test"
  [ -z "$(printf '%s\n' "$output" | grep -E '([0-9a-f]{4}-){7}[0-9a-f]{4}')" ]
  [ ! -e .env.dry.test ]
}

# --- admin-code: rotate the claim code (ADR 72) ------------------------------

@test "admin-code rotates the hash, leaving exactly one line, and prints the code once" {
  run bash "$SCRIPT" admin-code
  [ "$status" -eq 0 ]
  code="$(printf '%s\n' "$output" | grep -oE '([0-9a-f]{4}-){7}[0-9a-f]{4}' | head -1)"
  [ -n "$code" ]
  [ "$(printf '%s\n' "$output" | grep -cF "$code")" -eq 1 ]
  echo "$output" | grep -qF -- "--force-recreate app"
  echo "$output" | grep -qF "./setup/ctf-setup.sh admin-code"
  new="$(sed -n 's/^ADMIN_CLAIM_CODE_HASH=//p' .env)"
  [ "$new" != "$(printf '%s' "3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9")" ]
  [ "$(grep -c '^ADMIN_CLAIM_CODE_HASH=' .env)" -eq 1 ]
  want="$(bash -c '. "$1"; claim_code_hash "$2"' _ "$BATS_TEST_DIRNAME/../../scripts/lib/claim-code.sh" "$code")"
  [ "$new" = "$want" ]
}

@test "admin-code --dry-run writes nothing and calls no gh or docker" {
  mkdir -p "$BATS_TEST_TMPDIR/calls"
  for c in gh docker; do
    printf '#!/bin/sh\necho "%s $*" >> "%s/tool.calls"\nexit 0\n' "$c" "$BATS_TEST_TMPDIR" > "$BATS_TEST_TMPDIR/calls/$c"
    chmod +x "$BATS_TEST_TMPDIR/calls/$c"
  done
  before="$(cksum < .env)"
  run env PATH="$BATS_TEST_TMPDIR/calls:$PATH" bash "$SCRIPT" admin-code --dry-run
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "DRY-RUN: would write a new ADMIN_CLAIM_CODE_HASH"
  [ -z "$(printf '%s\n' "$output" | grep -E '([0-9a-f]{4}-){7}[0-9a-f]{4}')" ]
  [ ! -s "$BATS_TEST_TMPDIR/tool.calls" ]
  [ "$(cksum < .env)" = "$before" ]
}

# The lock-out recovery path must never print a code it did not store: an
# operator who saves it, recreates the app and is refused has no other clue.
# A read-only directory makes the write fail; the run must fail, print no
# code, leave the old hash, and leave no temp copy of the file behind.
@test "admin-code fails, printing no code, when the env file cannot be rewritten" {
  mkdir ro
  cp .env ro/.env
  chmod 555 ro
  if [ -w ro ]; then chmod 755 ro; skip "running as a user who can write a read-only directory"; fi
  mkdir tmp
  run env TMPDIR="$BATS_TEST_TMPDIR/tmp" bash "$SCRIPT" admin-code --out ro/.env
  chmod 755 ro
  [ "$status" -ne 0 ]
  [ -z "$(printf '%s\n' "$output" | grep -E '([0-9a-f]{4}-){7}[0-9a-f]{4}')" ]
  echo "$output" | grep -qF "could not write"
  [ "$(ls -A ro)" = ".env" ]
  [ -z "$(ls -A tmp)" ]
  grep -qx 'ADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9' ro/.env
}

@test "the wizard's rotation fails the same way, printing no code" {
  mkdir ro
  cp .env ro/.env
  chmod 555 ro
  if [ -w ro ]; then chmod 755 ro; skip "running as a user who can write a read-only directory"; fi
  run bash -c 'printf "y\n" | { CMD=__selftest source "$1"; DRY_RUN=0; OUT=ro/.env; wiz_claim_code ro/.env 0; }' _ "$SCRIPT"
  chmod 755 ro
  [ "$status" -ne 0 ]
  [ -z "$(printf '%s\n' "$output" | grep -E '([0-9a-f]{4}-){7}[0-9a-f]{4}')" ]
  [ "$(ls -A ro)" = ".env" ]
  grep -qx 'ADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9' ro/.env
}

# Compose interpolates the project .env, so a code written to another file
# only reaches the app through --env-file.
@test "admin-code --out names the file compose has to be told about" {
  cp .env staging.env
  run bash "$SCRIPT" admin-code --out staging.env
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF -- "docker compose --env-file staging.env up -d --no-deps --force-recreate app"
}

# Recovery for a non-default env file has to rotate THAT file: a bare
# `admin-code` rotates .env, another deployment's code or none.
@test "admin-code --out keeps the env file, shell-quoted, in the recovery command" {
  cp .env "staging one.env"
  run bash "$SCRIPT" admin-code --out "staging one.env"
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF -- 'Run ./setup/ctf-setup.sh admin-code --out staging\ one.env for a new one'
  echo "$output" | grep -qF -- 'docker compose --env-file staging\ one.env up -d'
}

@test "secrets --out names its file in the recovery command, printed and in the file" {
  run bash "$SCRIPT" secrets --out .env.named.test
  [ "$status" -eq 0 ]
  grep -qF -- './setup/ctf-setup.sh admin-code --out .env.named.test' .env.named.test
  echo "$output" | grep -qF -- 'Run ./setup/ctf-setup.sh admin-code --out .env.named.test for a new one'
}

@test "doctor's claim-hash failure names the --out file in the fix" {
  _stub_prereqs
  printf 'GITHUB_ORG=test-event-org\nSCORE_IMAGE=\n' > other.env
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" doctor --out other.env
  echo "$output" | grep -qF -- 'run ./setup/ctf-setup.sh admin-code --out other.env'
}

# Compose lets the shell environment win over the env file, so a hash still
# exported would keep the old code live after the recreate.
@test "admin-code warns about an exported hash and prints the recreate without it" {
  ADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9 run bash "$SCRIPT" admin-code
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF 'ADMIN_CLAIM_CODE_HASH is exported in this shell'
  echo "$output" | grep -qF -- 'env -u ADMIN_CLAIM_CODE_HASH docker compose up -d --no-deps --force-recreate app'
}

@test "admin-code on the project .env gives the plain recreate command" {
  run env -u ADMIN_CLAIM_CODE_HASH bash "$SCRIPT" admin-code
  [ "$status" -eq 0 ]
  [ -z "$(echo "$output" | grep -F 'is exported in this shell')" ]
  echo "$output" | grep -qxF -- "  env -u ADMIN_CLAIM_CODE_HASH docker compose up -d --no-deps --force-recreate app"
}

@test "admin-code refuses an absent env file" {
  rm -f .env
  run bash "$SCRIPT" admin-code
  [ "$status" -ne 0 ]
  echo "$output" | grep -qF "secrets"
  [ ! -e .env ]
}

# Its own test, not just another entry in the loop above: docker-compose.yml
# uses `${REDIS_PASSWORD:?...}`, so an .env without this value does not start
# a weaker stack — it does not start at all. A generator that silently stopped
# emitting it would strand every new organizer at the bring-up.
@test "secrets generates a Redis password, without which compose refuses to start" {
  run bash "$SCRIPT" secrets --out .env.redispw.test
  [ "$status" -eq 0 ]
  grep -qE "^REDIS_PASSWORD=[0-9a-f]{32,}$" .env.redispw.test
}

@test "teardown --dry-run plans archive of all six target repos" {
  # Config v2 PR2 (#386): no targets list is read from anywhere — every event
  # provisions, and tears down, all six targets.tsv repos. Which ones RUN is
  # an /admin runtime setting.
  run bash "$SCRIPT" teardown --dry-run
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF -- "gh repo archive test-event-org/DVWA --yes"
  echo "$output" | grep -qF -- "gh repo archive test-event-org/VAmPI --yes"
  echo "$output" | grep -qF -- "gh repo archive test-event-org/juice-shop --yes"
  echo "$output" | grep -qF -- "gh repo archive test-event-org/WebGoat --yes"
  echo "$output" | grep -qF -- "gh repo archive test-event-org/VulnerableApp --yes"
  [[ "$output" == *"gh repo archive test-event-org/SecurityShepherd --yes"* ]]
}

@test "teardown fails with missing org (MEDIUM fix #3)" {
  printf 'ADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=ghcr.io/fixture/score:latest\n' > .env
  run bash "$SCRIPT" teardown --dry-run
  [ "$status" -ne 0 ]
  [ -z "$(printf '%s' "$output" | grep -F 'gh repo archive')" ]
  [[ "$output" == *"GITHUB_ORG"* ]]
}

@test "org: an app-only event (no SCORE_IMAGE) provisions nothing and succeeds" {
  _env_fixture_no_secdev
  run bash "$SCRIPT" org --dry-run
  [ "$status" -eq 0 ]
  [ -z "$(printf '%s' "$output" | grep -F 'gh repo fork')" ]
}

@test "render: an app-only event (no SCORE_IMAGE) writes nothing and succeeds" {
  _env_fixture_no_secdev
  run bash "$SCRIPT" render
  [ "$status" -eq 0 ]
  [ ! -d dist ]
}

@test "teardown: an app-only event (no SCORE_IMAGE) archives nothing and succeeds" {
  _env_fixture_no_secdev
  run bash "$SCRIPT" teardown --dry-run
  [ "$status" -eq 0 ]
  [ -z "$(printf '%s' "$output" | grep -F 'gh repo archive')" ]
}

@test "doctor: an app-only event (no SCORE_IMAGE) reports no provisioned content" {
  _env_fixture_no_secdev
  run bash "$SCRIPT" doctor --dry-run
  [ "$status" -eq 0 ]
  printf '%s' "$output" | grep -qi 'no .*content'
}

@test "doctor: empty targets.tsv fails loudly, naming the file (require_targets guard)" {
  # all_targets() exits 0 with empty output when targets.tsv is missing,
  # unreadable or has no non-comment rows — require_targets() is the guard
  # that turns that into a loud failure instead of a silent no-op (a
  # header-only matrix exiting 0). Run against a COPY of the script so
  # SCRIPT_DIR resolves to a directory with a broken targets.tsv, leaving the
  # real setup/targets.tsv untouched. The copy keeps the repo layout around
  # it: the script sources ../scripts/lib/dotenv.sh and claim-code.sh.
  mkdir -p brokentsv/setup brokentsv/scripts/lib
  cp "$SCRIPT" brokentsv/setup/ctf-setup.sh
  cp "$BATS_TEST_DIRNAME/../../scripts/lib/dotenv.sh" "$BATS_TEST_DIRNAME/../../scripts/lib/claim-code.sh" brokentsv/scripts/lib/
  : > brokentsv/setup/targets.tsv
  run bash brokentsv/setup/ctf-setup.sh doctor --dry-run
  printf '%s' "$output" | grep -qF 'targets.tsv'
  printf '%s' "$output" | grep -qF 'no targets to provision'
  [ "$status" -ne 0 ]
}

# --- doctor: check (a) the admin claim-code hash (ADR 72) -------------------

@test "doctor check (a): passes on a valid hash, never printing it" {
  _env_fixture_no_secdev
  run bash "$SCRIPT" doctor --dry-run
  [ "$status" -eq 0 ]
  printf '%s' "$output" | grep -qF -- "✅ ADMIN_CLAIM_CODE_HASH: set"
  printf '%s' "$output" | grep -qF -- "/admin/claim"
  [ -z "$(printf '%s' "$output" | grep -F 3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9)" ]
}

@test "doctor check (a): fails naming admin-code when the hash is absent" {
  printf 'GITHUB_ORG=test-event-org\nSCORE_IMAGE=\n' > .env
  run bash "$SCRIPT" doctor --dry-run
  printf '%s' "$output" | grep -qF -- "❌ ADMIN_CLAIM_CODE_HASH is not set"
  printf '%s' "$output" | grep -qF -- "ctf-setup.sh admin-code"
  [ "$status" -ne 0 ]
}

@test "doctor check (a): a pasted code is named as the code, not its hash, and not printed" {
  printf 'GITHUB_ORG=test-event-org\nADMIN_CLAIM_CODE_HASH=0123-4567-89ab-cdef-0123-4567-89ab-cdef\nSCORE_IMAGE=\n' > .env
  run bash "$SCRIPT" doctor --dry-run
  printf '%s' "$output" | grep -qF -- "looks like the code itself, not its hash"
  [ -z "$(printf '%s' "$output" | grep -F 0123-4567)" ]
  [ "$status" -ne 0 ]
}

@test "doctor check (a): a value that is neither a code nor a hash fails" {
  printf 'GITHUB_ORG=test-event-org\nADMIN_CLAIM_CODE_HASH=nonsense\nSCORE_IMAGE=\n' > .env
  run bash "$SCRIPT" doctor --dry-run
  printf '%s' "$output" | grep -qF -- "not a 64-hex SHA-256"
  [ -z "$(printf '%s' "$output" | grep -F nonsense)" ]
  [ "$status" -ne 0 ]
}

@test "doctor check (a): a leftover ADMIN_LOGINS line warns, without failing or printing it" {
  _env_fixture_no_secdev
  printf 'ADMIN_LOGINS=old-organizer\n' >> .env
  run bash "$SCRIPT" doctor --dry-run
  printf '%s' "$output" | grep -qF -- "⚠️  ADMIN_LOGINS is ignored"
  [ -z "$(printf '%s' "$output" | grep -F old-organizer)" ]
  [ "$status" -eq 0 ]
}

@test "a .env that still carries ADMIN_LOGINS passes the env-file check" {
  _env_fixture
  printf 'ADMIN_LOGINS=old-organizer\n' >> .env
  run bash "$SCRIPT" org --dry-run
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "gh repo fork digininja/DVWA"
}

# --- doctor: check (b) GITHUB_ORG (issue #382) -------------------------------

@test "doctor check (b): fails when GITHUB_ORG is empty and Secure Development is on" {
  printf 'GITHUB_ORG=\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=ghcr.io/fixture/score:latest\n' > .env
  run bash "$SCRIPT" doctor --dry-run
  printf '%s' "$output" | grep -qF -- "❌ GITHUB_ORG is empty"
  printf '%s' "$output" | grep -qF -- "Secure Development is on"
  [ "$status" -ne 0 ]
}

@test "doctor check (b): only warns when GITHUB_ORG is empty and Secure Development is off" {
  printf 'GITHUB_ORG=\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=\n' > .env
  run bash "$SCRIPT" doctor --dry-run
  [ "$status" -eq 0 ]
  printf '%s' "$output" | grep -qF -- "⚠️  GITHUB_ORG is empty"
  [ -z "$(printf '%s' "$output" | grep -F -- '❌ GITHUB_ORG')" ]
}

@test "doctor check (b): passes when GITHUB_ORG is set" {
  run bash "$SCRIPT" doctor --dry-run
  printf '%s' "$output" | grep -qF -- "✅ GITHUB_ORG: test-event-org"
}

# --- doctor: check (c) sync GitHub App installed on the org (issue #382) ----
#
# `gh api "orgs/$org/installations" --jq '.installations[].app_id'` is the
# read this check makes (R4). ANY gh error — non-zero exit OR a successful
# call with empty output — reports "not verified" and fails closed; it must
# never read as "installed". Runs only when Secure Development is on
# (runs_secdev): an app-only event has no sync poller/pusher needing a token.

# Same shape as write_gh_grant_stub above: a canned gh answering exactly the
# endpoint this check reads and refusing everything else, so a stray call
# elsewhere in doctor surfaces as a loud failure instead of a silent pass.
write_gh_installations_stub() {  # $1 = newline-separated "app_id app_slug" rows (may be empty)
  mkdir -p stubs
  cat > stubs/gh <<EOF
#!/usr/bin/env bash
case "\$*" in
  *"orgs/test-event-org/installations"*"--jq"*)
    printf '%s\n' "$1"
    ;;
  *"packages/container/score"*) echo private ;;
  *) exit 1 ;;
esac
EOF
  chmod +x stubs/gh
}

@test "doctor check (c): passes when GITHUB_APP_ID is among the org's installations" {
  printf 'GITHUB_ORG=test-event-org\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=ghcr.io/fixture/score:latest\nGITHUB_APP_ID=42\n' > .env
  write_gh_installations_stub "$(printf '99 other-app\n42 ctf-sync')"
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor
  printf '%s' "$output" | grep -qF -- "✅ sync App (GITHUB_APP_ID=42) installed on test-event-org"
}

@test "doctor check (c): fails and prints the generic install URL when the App is not installed" {
  printf 'GITHUB_ORG=test-event-org\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=ghcr.io/fixture/score:latest\nGITHUB_APP_ID=42\n' > .env
  write_gh_installations_stub "$(printf '99 other-app\n7 another-app')"
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor
  printf '%s' "$output" | grep -qF -- "❌ sync App (GITHUB_APP_ID=42) not installed on test-event-org"
  printf '%s' "$output" | grep -qF -- "https://github.com/organizations/test-event-org/settings/installations"
  [ "$status" -ne 0 ]
}

@test "doctor check (c): a gh error reports not verified, never installed" {
  printf 'GITHUB_ORG=test-event-org\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=ghcr.io/fixture/score:latest\nGITHUB_APP_ID=42\n' > .env
  mkdir -p stubs
  cat > stubs/gh <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *"packages/container/score"*) echo private ;;
  *) exit 1 ;;
esac
EOF
  chmod +x stubs/gh
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor
  printf '%s' "$output" | grep -qF -- "not verified"
  printf '%s' "$output" | grep -qF -- "admin:org scope"
  [ -z "$(printf '%s' "$output" | grep -F -- '✅ sync App')" ]
  [ -z "$(printf '%s' "$output" | grep -F -- 'installed on')" ]
  [ "$status" -ne 0 ]
}

@test "doctor check (c): an empty-but-successful installations list is also not verified, not 'not installed'" {
  # A real empty org (zero installations of anything) is indistinguishable
  # here from a scope error that silently produced no output — R4 says treat
  # both as unverified rather than confidently asserting "not installed".
  printf 'GITHUB_ORG=test-event-org\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=ghcr.io/fixture/score:latest\nGITHUB_APP_ID=42\n' > .env
  write_gh_installations_stub ""
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor
  printf '%s' "$output" | grep -qF -- "not verified"
  [ -z "$(printf '%s' "$output" | grep -F -- 'not installed on')" ]
  [ "$status" -ne 0 ]
}

@test "doctor check (c): fails closed on an empty GITHUB_APP_ID, naming the key, with no gh call" {
  printf 'GITHUB_ORG=test-event-org\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=ghcr.io/fixture/score:latest\nGITHUB_APP_ID=\n' > .env
  mkdir -p stubs
  # Any call at all is a failure of this test's premise.
  printf '#!/usr/bin/env bash\necho "gh $*" >> "%s/gh.calls"\nexit 1\n' "$BATS_TEST_TMPDIR" > stubs/gh
  chmod +x stubs/gh
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor
  printf '%s' "$output" | grep -qF -- "❌ GITHUB_APP_ID is empty"
  [ -z "$(grep -F 'installations' "$BATS_TEST_TMPDIR/gh.calls" 2>/dev/null || true)" ]
  [ "$status" -ne 0 ]
}

@test "doctor check (c): skipped entirely for an app-only event (no Secure Development)" {
  _env_fixture_no_secdev
  run bash "$SCRIPT" doctor --dry-run
  [ "$status" -eq 0 ]
  [ -z "$(printf '%s' "$output" | grep -F -- 'sync App')" ]
  [ -z "$(printf '%s' "$output" | grep -F -- 'GITHUB_APP_ID')" ]
}

@test "doctor check (c) under --dry-run makes no installations call and narrates instead" {
  printf 'GITHUB_ORG=test-event-org\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=ghcr.io/fixture/score:latest\nGITHUB_APP_ID=42\n' > .env
  mkdir -p "$BATS_TEST_TMPDIR/stubbin"
  printf '#!/usr/bin/env bash\necho "gh $*" >> "%s/gh.calls"\nexit 1\n' "$BATS_TEST_TMPDIR" > "$BATS_TEST_TMPDIR/stubbin/gh"
  chmod +x "$BATS_TEST_TMPDIR/stubbin/gh"
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor --dry-run
  printf '%s' "$output" | grep -qF -- "DRY-RUN: would check whether the sync App (GITHUB_APP_ID=42) is installed on test-event-org"
  [ -z "$(grep -F 'installations' "$BATS_TEST_TMPDIR/gh.calls" 2>/dev/null || true)" ]
}

# --- doctor: the v0.7 migration notices are gone (#503) ----------------------
#
# v0.6 shipped three one-release notices for keys and secrets that push
# ingest (#377) and the password gate (#464) left behind: a stale
# SCORE_INGEST line, CHALLENGES_GATE_* keys, and the LEADERBOARD_URL /
# LEADERBOARD_TOKEN org secrets. v0.7 removed them: those keys are now just
# unknown `.env` lines, which doctor does not read, and it makes no call to
# the org's Actions secrets.

@test "doctor says nothing about leftover SCORE_INGEST or CHALLENGES_GATE_* keys (#503)" {
  printf 'GITHUB_ORG=test-event-org\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=\nSCORE_INGEST=push\nCHALLENGES_GATE_ENABLED=true\nCHALLENGES_GATE_PASSWORD=open-sesame\nREDIS_PASSWORD=test-password\n' > .env
  _stub_redis_docker
  mkdir -p stubs
  printf '#!/usr/bin/env bash\nexit 1\n' > stubs/gh
  chmod +x stubs/gh
  run env REDIS_MARKER=2 PATH="$BATS_TEST_TMPDIR/redis-stub:$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor
  if [ "$status" -ne 0 ]; then
    echo "doctor failed on an .env with only unknown extra keys (status $status)" >&2
    return 1
  fi
  [ -z "$(printf '%s' "$output" | grep -E -- 'SCORE_INGEST|CHALLENGES_GATE|open-sesame')" ]
}

@test "doctor no longer reads the org's Actions secrets (#503)" {
  printf 'GITHUB_ORG=test-event-org\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=ghcr.io/fixture/score:latest\nGITHUB_APP_ID=42\nREDIS_PASSWORD=test-password\n' > .env
  _stub_redis_docker
  mkdir -p stubs
  cat > stubs/gh <<EOF
#!/usr/bin/env bash
echo "gh \$*" >> "$BATS_TEST_TMPDIR/gh.calls"
case "\$*" in
  *"packages/container/score"*) echo private ;;
  *) exit 1 ;;
esac
EOF
  chmod +x stubs/gh
  run env REDIS_MARKER=2 PATH="$BATS_TEST_TMPDIR/redis-stub:$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor
  # The stub was reached at all, so an absent secrets call is not vacuous.
  if ! grep -qF 'packages/container/score' "$BATS_TEST_TMPDIR/gh.calls"; then
    echo 'doctor never reached the org-level checks; the assertion below would be vacuous' >&2
    return 1
  fi
  if [ -n "$(printf '%s' "$output" | grep -F -- 'push-mode')" ]; then
    echo 'doctor still prints a push-mode secrets notice' >&2
    return 1
  fi
  [ -z "$(grep -F 'actions/secrets' "$BATS_TEST_TMPDIR/gh.calls")" ]
}

# #464: doctor reads the box's launch state from /health/deep (public). A
# stubbed curl stands in for the box; gh fails so nothing org-scoped runs.
doctor_with_box() {
  printf 'GITHUB_ORG=\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=\nEVENT_URL=https://box.example\nREDIS_PASSWORD=test-password\n' > .env
  _stub_redis_docker
  mkdir -p stubs
  printf '#!/usr/bin/env bash\nexit 1\n' > stubs/gh
  printf '#!/usr/bin/env bash\n%s\n' "$1" > stubs/curl
  chmod +x stubs/gh stubs/curl
  run env REDIS_MARKER=2 PATH="$BATS_TEST_TMPDIR/redis-stub:$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor
}

@test "doctor warns when the box reports it is not launched (#464)" {
  doctor_with_box 'printf "%s" "{\"status\":\"ok\",\"redis\":\"ok\",\"launched\":false}"'
  printf '%s' "$output" | grep -qF -- 'not launched'
  printf '%s' "$output" | grep -qF -- 'press Launch in /admin'
  [ "$status" -eq 0 ]
}

@test "doctor says nothing about the launch once the box reports launched" {
  doctor_with_box 'printf "%s" "{\"status\":\"ok\",\"redis\":\"ok\",\"launched\":true}"'
  [ "$status" -eq 0 ]
  [ -z "$(printf '%s' "$output" | grep -F -- 'not launched')" ]
}

@test "doctor names an unreachable box once, neutrally, and does not fail" {
  doctor_with_box 'exit 7'
  printf '%s' "$output" | grep -qF -- "could not read the launch state"
  [ "$status" -eq 0 ]
}

@test "doctor still reads the launch state from a degraded (503) box" {
  # curl -f would treat the 503 as "unreachable"; the body still says launched:false.
  # The stub behaves like real curl on a 503: exit 22 ONLY when asked to fail
  # on HTTP errors (-f / -fsS), otherwise print the body and exit 0.
  doctor_with_box 'for a in "$@"; do case "$a" in -f|-f?*) exit 22 ;; esac; done; printf "%s" "{\"status\":\"degraded\",\"redis\":\"ok\",\"scorer\":\"down\",\"launched\":false}"'
  printf '%s' "$output" | grep -qF -- 'not launched'
  [ "$status" -eq 0 ]
}

@test "doctor tolerates a space after the colon in the JSON" {
  doctor_with_box 'printf "%s" "{\"status\": \"ok\", \"launched\": false}"'
  printf '%s' "$output" | grep -qF -- 'not launched'
  [ "$status" -eq 0 ]
}

@test "doctor says it could not read the launch state when the box reports null" {
  doctor_with_box 'printf "%s" "{\"status\":\"ok\",\"redis\":\"ok\",\"launched\":null}"'
  printf '%s' "$output" | grep -qF -- "could not read the launch state"
  [ "$status" -eq 0 ]
}

@test "doctor --dry-run narrates the launch-state read and makes no box call" {
  printf 'GITHUB_ORG=\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=\nEVENT_URL=https://box.example\n' > .env
  mkdir -p stubs
  printf '#!/usr/bin/env bash\nexit 1\n' > stubs/gh
  printf '#!/usr/bin/env bash\necho CURL-CALLED\n' > stubs/curl
  chmod +x stubs/gh stubs/curl
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor --dry-run
  printf '%s' "$output" | grep -qF -- 'DRY-RUN: would read the launch state from https://box.example/health/deep'
  [ -z "$(printf '%s' "$output" | grep -F -- 'CURL-CALLED')" ]
}

@test "doctor makes no box call without an EVENT_URL" {
  printf 'GITHUB_ORG=\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=\n' > .env
  mkdir -p stubs
  printf '#!/usr/bin/env bash\nexit 1\n' > stubs/gh
  printf '#!/usr/bin/env bash\necho CURL-CALLED\n' > stubs/curl
  chmod +x stubs/gh stubs/curl
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor
  [ -z "$(printf '%s' "$output" | grep -F -- 'CURL-CALLED')" ]
}

@test "check succeeds with no .env at all (regression fix)" {
  # `check` inspects the local toolchain only — it must not demand any config
  # file to tell an organizer whether gh/docker/openssl are usable.
  rm -f .env
  mkdir -p stubs
  cat > stubs/gh <<'EOF'
#!/bin/bash
if [[ "$1" == "auth" && "$2" == "status" ]]; then
  echo "logged in"
  exit 0
fi
exit 1
EOF
  cat > stubs/docker <<'EOF'
#!/bin/bash
if [[ "$1" == "compose" && "$2" == "version" ]]; then
  echo "Docker Compose version v2.0"
  exit 0
fi
exit 1
EOF
  cat > stubs/openssl <<'EOF'
#!/bin/bash
exit 0
EOF
  chmod +x stubs/gh stubs/docker stubs/openssl

  # Run check with stubs in PATH (no .env in the directory)
  PATH="$(pwd)/stubs:$PATH" run bash "$SCRIPT" check
  [ "$status" -eq 0 ]
  # Must NOT fail looking for a config file
  [ -z "$(echo "$output" | grep -F -- "not found")" ]
  [[ "$output" == *"OK: prerequisites present"* ]]
}

@test "targets.tsv drives prov_field/prov_repo_name" {
  run bash -c 'source "'"$SCRIPT"'" __selftest 2>/dev/null; prov_field juice-shop 2'
  [ "$status" -eq 0 ]
  [ "$output" = "juice-shop/juice-shop" ]
}

@test "prov_repo_name returns fork name; unknown target fails" {
  run bash -c 'CMD=__selftest source "'"$SCRIPT"'"; prov_repo_name vulnerableapp'
  [ "$status" -eq 0 ]; [ "$output" = "VulnerableApp" ]
  run bash -c 'CMD=__selftest source "'"$SCRIPT"'"; prov_field nope 2'
  [ "$status" -ne 0 ]; [[ "$output" == *"unknown target: nope"* ]]
}

@test "secrets succeeds on a bare box with no config of any kind (regression fix)" {
  rm -f .env
  run bash "$SCRIPT" secrets --out .env.secrets.test
  [ "$status" -eq 0 ]
  # Verify file was created with required variables
  for var in BETTER_AUTH_SECRET SRH_TOKEN SCORER_TOKEN REDIS_PASSWORD; do
    grep -qE "^${var}=.{20,}" .env.secrets.test
  done
}

@test "static artifacts exist with the right shape" {
  [ -f "$BATS_TEST_DIRNAME/../PULL_REQUEST_TEMPLATE.md" ]
  grep -q "SCORED, not merged" "$BATS_TEST_DIRNAME/../PULL_REQUEST_TEMPLATE.md"
  [ -f "$BATS_TEST_DIRNAME/../vulnerableapp.Dockerfile" ]
  grep -q "EXPOSE 9090" "$BATS_TEST_DIRNAME/../vulnerableapp.Dockerfile"
}

make_gh_stub() {  # $1 = "found" | "missing"
  mkdir -p stubs
  cat > stubs/gh <<EOF
#!/usr/bin/env bash
# canned gh for tests. "$1"=found makes api reads succeed.
if [ "\$1" = api ]; then [ "$1" = found ] && exit 0 || exit 1; fi
# 'gh repo fork ...' and others: succeed.
exit 0
EOF
  chmod +x stubs/gh
}

@test "org --dry-run forks from upstream (not OWASP-CTF)" {
  run env SCORE_IMAGE=ghcr.io/myorg/s:v1 bash "$SCRIPT" org --dry-run
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "gh repo fork digininja/DVWA --org test-event-org --fork-name DVWA"
  echo "$output" | grep -qF "gh repo fork erev0s/VAmPI --org test-event-org --fork-name VAmPI"
  ! echo "$output" | grep -qF "OWASP-CTF/"
}

@test "ctf-branch + drop-old plan lines render" {
  # Exercise plan_step directly via a sourced self-test.
  run bash -c 'DRY_RUN=1; CMD=__selftest source "'"$SCRIPT"'"; plan_step ctf-branch dvwa test-event-org; plan_step drop-old dvwa test-event-org'
  echo "$output" | grep -qF "create refs/heads/ctf on test-event-org/DVWA from digininja/DVWA@d45ba3c"
  echo "$output" | grep -qF "delete master/main on test-event-org/DVWA"
}

@test "protect plan + check use the ctf branch protection endpoint" {
  run bash -c 'DRY_RUN=1; CMD=__selftest source "'"$SCRIPT"'"; plan_step protect webgoat test-event-org'
  [[ "$output" == *"branch protection on test-event-org/WebGoat:ctf"* ]]
}

@test "workflow + disable-inherited plan lines render" {
  run bash -c 'DRY_RUN=1; CMD=__selftest source "'"$SCRIPT"'"; plan_step workflow dvwa test-event-org; plan_step disable-inherited dvwa test-event-org'
  echo "$output" | grep -qF ".github/workflows/ctf-score.yml on ctf"
  echo "$output" | grep -qF "disable every workflow"
}

@test "check_step disable-inherited fails closed when gh api errors" {
  mkdir -p stubs
  cat > stubs/gh <<'EOF2'
#!/usr/bin/env bash
[ "$1" = api ] && exit 1
exit 0
EOF2
  chmod +x stubs/gh
  # Exercise the real call context (`if check_step …`), where set -e is
  # suppressed and the `|| return 1` in check_step is what forces
  # "not satisfied" — a bare top-level call would abort the subprocess on the
  # stub's failure and pass vacuously regardless of the fix.
  PATH="$(pwd)/stubs:$PATH" run bash -c 'CMD=__selftest source "'"$SCRIPT"'"; if check_step disable-inherited dvwa test-event-org; then echo SATISFIED; else echo NOTSATISFIED; fi'
  [ "$status" -eq 0 ]
  echo "$output" | grep -qx NOTSATISFIED
}

@test "check_step drop-old fails closed when every gh api call errors" {
  mkdir -p stubs
  cat > stubs/gh <<'EOF2'
#!/usr/bin/env bash
[ "$1" = api ] && exit 1
exit 0
EOF2
  chmod +x stubs/gh
  # Same rationale as the disable-inherited test above: exercise via `if
  # check_step …` so the `|| return 1` (not set -e) decides the outcome.
  PATH="$(pwd)/stubs:$PATH" run bash -c 'CMD=__selftest source "'"$SCRIPT"'"; if check_step drop-old dvwa test-event-org; then echo SATISFIED; else echo NOTSATISFIED; fi'
  [ "$status" -eq 0 ]
  echo "$output" | grep -qx NOTSATISFIED
}

# drop-old asks for each branch BY NAME. This stub answers those two reads
# from $MAIN and $MASTER (present | 404 | 500) and serves the paginated branch
# LIST as GitHub's first page would on a fork with more than 30 branches: one
# without `main` on it. A check that still read the list would call such a
# fork done.
_drop_old_gh_stub() {
  mkdir -p stubs
  cat > stubs/gh <<'EOF2'
#!/usr/bin/env bash
[ "$1" = api ] || exit 0
case "$2" in
  */branches/main) state="$MAIN" ;;
  */branches/master) state="$MASTER" ;;
  */branches) printf 'ctf\nfeature-01\nfeature-02\n'; exit 0 ;;
  *) exit 1 ;;
esac
case "$state" in
  present) echo "${2##*/}"; exit 0 ;;
  renamed) echo ctf; exit 0 ;;
  404) echo '{"message":"Branch not found","status":"404"}'; echo "gh: Branch not found (HTTP 404)" >&2; exit 1 ;;
  *) echo "gh: Server Error (HTTP 500)" >&2; exit 1 ;;
esac
EOF2
  chmod +x stubs/gh
}

_drop_old_verdict() {
  PATH="$(pwd)/stubs:$PATH" MAIN="$1" MASTER="$2" run bash -c 'CMD=__selftest source "'"$SCRIPT"'"; if check_step drop-old dvwa test-event-org; then echo SATISFIED; else echo NOTSATISFIED; fi'
}

@test "check_step drop-old: a main past the first page of the branch list is still found" {
  _drop_old_gh_stub
  _drop_old_verdict present 404
  [ "$status" -eq 0 ]
  echo "$output" | grep -qx NOTSATISFIED
}

@test "check_step drop-old: a present master is not satisfied" {
  _drop_old_gh_stub
  _drop_old_verdict 404 present
  [ "$status" -eq 0 ]
  echo "$output" | grep -qx NOTSATISFIED
}

@test "check_step drop-old: both branches answering 404 is satisfied" {
  _drop_old_gh_stub
  _drop_old_verdict 404 404
  [ "$status" -eq 0 ]
  echo "$output" | grep -qx SATISFIED
}

@test "check_step drop-old: a 500 on either branch fails closed" {
  _drop_old_gh_stub
  _drop_old_verdict 404 500
  [ "$output" = NOTSATISFIED ] || { echo "master 500 read as: $output"; return 1; }
  _drop_old_verdict 500 404
  [ "$output" = NOTSATISFIED ]
}

@test "check_step drop-old: a reply naming a different branch (a rename redirect) is absent" {
  _drop_old_gh_stub
  _drop_old_verdict renamed 404
  [ "$status" -eq 0 ]
  echo "$output" | grep -qx SATISFIED
}

@test "doctor table: fork column flips missing->done via stubbed gh" {
  # doctor renders a matrix (row per target, column per step). The fork cell is
  # the first status column, so awk column 2 of the target's row is its fork
  # state. missing gh => ❌ + nonzero exit; found gh => ✅.
  make_gh_stub missing
  PATH="$(pwd)/stubs:$PATH" run bash "$SCRIPT" doctor
  [ "$status" -ne 0 ]
  [ "$(echo "$output" | awk '/^dvwa/{print $2}')" = "❌" ]
  make_gh_stub found
  PATH="$(pwd)/stubs:$PATH" run bash "$SCRIPT" doctor
  [ "$(echo "$output" | awk '/^dvwa/{print $2}')" = "✅" ]
}

@test "pr-template plan + check use the ctf branch contents endpoint" {
  run bash -c 'DRY_RUN=1; CMD=__selftest source "'"$SCRIPT"'"; plan_step pr-template dvwa test-event-org'
  echo "$output" | grep -q "PUT setup/PULL_REQUEST_TEMPLATE.md to test-event-org/DVWA:.github/PULL_REQUEST_TEMPLATE.md on ctf"
}

@test "vapp-dockerfile only plans for vulnerableapp" {
  run bash -c 'DRY_RUN=1; CMD=__selftest source "'"$SCRIPT"'"; plan_step vapp-dockerfile dvwa test-event-org; echo "---"; plan_step vapp-dockerfile vulnerableapp test-event-org'
  echo "$output" | grep -qF -- "---"
  before="${output%%---*}"
  # vulnerableapp must actually get the PUT line (rules out a stub that never emits).
  echo "$output" | grep -q "PUT setup/vulnerableapp.Dockerfile to test-event-org/VulnerableApp:Dockerfile"
  # dvwa: nothing before the separator — this is the decisive, gating check.
  [ -z "$(echo "$before" | grep -o Dockerfile)" ]
}

@test "check_step vapp-dockerfile is satisfied (n/a) for non-vulnerableapp targets" {
  run bash -c 'CMD=__selftest source "'"$SCRIPT"'"; check_step vapp-dockerfile dvwa test-event-org'
  [ "$status" -eq 0 ]
}

@test "app-manifest --dry-run targets the event org's App-creation URL" {
  run bash "$SCRIPT" app-manifest --dry-run
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF -- "organizations/test-event-org/settings/apps/new"
  # redirect_url is REQUIRED by the create-from-manifest flow
  echo "$output" | grep -qF -- "redirect_url="
  # dry-run must not open a browser or write an HTML form
  [ -z "$(echo "$output" | grep -F "STUB-OPEN")" ]
}

@test "app-config writes the App id + base64 key into .env" {
  printf 'GITHUB_APP_ID=\nGITHUB_APP_PRIVATE_KEY=\nGITHUB_APP_INSTALLATION_ID=\nEVENT_URL=x\n' > .env
  openssl genrsa -out app.pem 2048 2>/dev/null
  run bash "$SCRIPT" app-config --app-id 4242 --pem app.pem --installation-id 7
  [ "$status" -eq 0 ]
  grep -q '^GITHUB_APP_ID=4242$' .env
  grep -q '^GITHUB_APP_INSTALLATION_ID=7$' .env
  # base64 key landed and is non-empty, single-line
  key="$(grep '^GITHUB_APP_PRIVATE_KEY=' .env | cut -d= -f2-)"
  [ -n "$key" ]
  [ "$(grep -c '^GITHUB_APP_ID=' .env)" -eq 1 ]  # no duplicate key line
}

@test "app-config rejects a file that is not a PEM private key" {
  printf 'GITHUB_APP_ID=\nGITHUB_APP_PRIVATE_KEY=\n' > .env
  echo "not a key" > bad.txt
  run bash "$SCRIPT" app-config --app-id 1 --pem bad.txt
  [ "$status" -ne 0 ]
  [[ "$output" == *"not a PEM private key"* ]]
}

@test "app-config requires --app-id and --pem" {
  printf 'GITHUB_APP_ID=\n' > .env
  run bash "$SCRIPT" app-config --pem /dev/null
  [ "$status" -ne 0 ]
  [[ "$output" == *"--app-id is required"* ]]
}

@test "oauth-app --dry-run prints the org OAuth-app URL + callback" {
  run bash "$SCRIPT" oauth-app --dry-run
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF -- "organizations/test-event-org/settings/applications/new"
  [[ "$output" == *"/api/auth/callback/github"* ]]
}

@test "oauth-config writes client id + secret (secret from stdin, not argv)" {
  printf 'GITHUB_CLIENT_ID=\nGITHUB_CLIENT_SECRET=\nEVENT_URL=http://localhost\n' > .env
  run bash -c 'echo "sup3rs3cret" | bash "'"$SCRIPT"'" oauth-config --client-id Iv1.test'
  [ "$status" -eq 0 ]
  grep -q '^GITHUB_CLIENT_ID=Iv1.test$' .env
  grep -q '^GITHUB_CLIENT_SECRET=sup3rs3cret$' .env
  [ "$(grep -c '^GITHUB_CLIENT_SECRET=' .env)" -eq 1 ]
}

@test "oauth-config requires --client-id" {
  printf 'GITHUB_CLIENT_ID=\n' > .env
  run bash "$SCRIPT" oauth-config
  [ "$status" -ne 0 ]
  [[ "$output" == *"--client-id is required"* ]]
}

# Stub gh/docker/openssl on PATH so the wizard's prerequisite step (cmd_check)
# passes deterministically — CI runners have no `gh auth`, which would otherwise
# make the wizard bail at step 1 before reaching the step under test.
_stub_prereqs() {
  mkdir -p "$BATS_TEST_TMPDIR/stubbin"
  for c in gh docker openssl; do
    printf '#!/bin/sh\nexit 0\n' > "$BATS_TEST_TMPDIR/stubbin/$c"
    chmod +x "$BATS_TEST_TMPDIR/stubbin/$c"
  done
}

# NOT --dry-run: the point is that a bare `ctf-setup.sh` dispatches to the
# wizard rather than printing usage. Every tool is stubbed and CTF_NO_BROWSER
# is set, because this is the one test that walks the REAL wizard — unstubbed,
# it reached GitHub over the network and offered to bring the stack up.
@test "bare invocation runs the wizard (the default), not a usage error" {
  _stub_prereqs
  run bash -c 'env CTF_NO_BROWSER=1 PATH="$1:$PATH" bash "$2" </dev/null' _ "$BATS_TEST_TMPDIR/stubbin" "$SCRIPT"
  echo "$output" | grep -q "OWASP CTF in a Box setup wizard"
  [ -z "$(echo "$output" | grep -F 'usage: ctf-setup.sh')" ]
}

@test "wizard asks the event basics inline when a bootstrap key is missing, rather than halting" {
  _stub_prereqs
  rm -f .env
  # Nothing to resume from -> the wizard must PROMPT inline (not tell the
  # operator to go edit a file and come back). Under --dry-run every answer
  # is its default — what this pins is that the questions are ASKED, in this
  # file, and that the event's identity/modules/schedule and admin names are
  # not among them (config v2 #386: those are runtime /admin settings; admins
  # claim a code, ADR 72).
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  echo "$output" | grep -q "Answer a few questions to write"
  echo "$output" | grep -q "GitHub org (disposable per-event org)"
  [ -z "$(echo "$output" | grep -F 'Admin GitHub login')" ]
  [ -z "$(echo "$output" | grep -F 'Event name')" ]
  [ -z "$(echo "$output" | grep -F 'Event start')" ]
  echo "$output" | grep -qF "/admin"
}

# M10 / the app-only event: GITHUB_ORG is required only when Secure
# Development runs (spec section 1), so an event that runs none has no org —
# and must not be re-asked the whole of step 3 on every single re-run.
@test "wizard: an app-only .env with no org is complete, not re-asked" {
  _stub_prereqs
  printf 'ADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=\n' > .env
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  [ "$status" -eq 0 ]
  [ -z "$(echo "$output" | grep -F 'Answer a few questions to write')" ]
  echo "$output" | grep -qF "✅ .env (org: <none>)"
  echo "$output" | grep -qF "✅ admin claim code: set"
  # …and it says where the off switch is, since a resumed run does not re-ask.
  echo "$output" | grep -qF "Secure Development: off — set SCORE_IMAGE in .env"
}

# A real first run, NOT --dry-run: --dry-run writes no .env, so it never sees
# what `secrets` writes. Nothing in that file may read as an organizer's "no
# Secure Development" and skip step 3 — which would skip the scorer image and
# org provisioning with it. openssl is real here: `secrets` needs it for the
# secrets and the claim code.
@test "wizard: a first run asks the event basics after secrets wrote the file" {
  _stub_prereqs
  rm -f "$BATS_TEST_TMPDIR/stubbin/openssl" .env
  run bash -c 'printf "https://ctf.example.org\nmy-event-org\ny\n" | env CTF_NO_BROWSER=1 TMPDIR="$3" PATH="$1:$PATH" bash "$2" wizard' _ "$BATS_TEST_TMPDIR/stubbin" "$SCRIPT" "$BATS_TEST_TMPDIR"
  echo "$output" | grep -qF 'Answer a few questions to write'
  echo "$output" | grep -qF 'Run Secure Development'
  grep -qx 'GITHUB_ORG=my-event-org' .env
  grep -qx 'SCORE_IMAGE=ghcr.io/my-event-org/score:latest' .env
}

# Docker refuses a repository name with capitals, so the default image the
# wizard writes uses the org lowercased, while GITHUB_ORG keeps the spelling
# the organizer typed (#877).
@test "wizard: a mixed-case org writes a lowercase default SCORE_IMAGE and keeps GITHUB_ORG as typed" {
  _stub_prereqs
  rm -f "$BATS_TEST_TMPDIR/stubbin/openssl" .env
  run bash -c 'printf "https://ctf.example.org\nMy-CTF-Org\ny\n" | env CTF_NO_BROWSER=1 TMPDIR="$3" PATH="$1:$PATH" bash "$2" wizard' _ "$BATS_TEST_TMPDIR/stubbin" "$SCRIPT" "$BATS_TEST_TMPDIR"
  grep -qx 'GITHUB_ORG=My-CTF-Org' .env
  grep -qx 'SCORE_IMAGE=ghcr.io/my-ctf-org/score:latest' .env
}

# A first run stopped at step 2's EVENT_URL prompt leaves exactly what
# `secrets` wrote. The next run must still treat the Secure Development
# question as never asked, not resume past it as "no".
@test "wizard: a first run interrupted after secrets still asks the event basics next time" {
  _stub_prereqs
  rm -f "$BATS_TEST_TMPDIR/stubbin/openssl" .env
  mkdir -p "$BATS_TEST_TMPDIR/tmp"
  run bash "$SCRIPT" secrets
  [ "$status" -eq 0 ]
  run bash -c 'printf "my-event-org\ny\n" | env CTF_NO_BROWSER=1 TMPDIR="$3" PATH="$1:$PATH" bash "$2" wizard' _ "$BATS_TEST_TMPDIR/stubbin" "$SCRIPT" "$BATS_TEST_TMPDIR/tmp"
  echo "$output" | grep -qF 'Run Secure Development'
  grep -qx 'GITHUB_ORG=my-event-org' .env
  grep -qx 'SCORE_IMAGE=ghcr.io/my-event-org/score:latest' .env
}

# `SCORE_IMAGE=` (present, empty) is an answered question — "no Secure
# Development". NO SUCH LINE is a file that was never asked, and resuming
# past it would leave an organizer with no way to turn Secure Development on
# from the wizard at all.
@test "wizard: an .env with no SCORE_IMAGE line at all is re-asked, not resumed past" {
  _stub_prereqs
  printf 'ADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nGITHUB_ORG=test-event-org\n' > .env
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  echo "$output" | grep -qF 'Answer a few questions to write'
  echo "$output" | grep -qF 'Run Secure Development'
}

@test "wizard: a resumed Secure Development run says the switch is on, and with what" {
  _stub_prereqs
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "Secure Development: on (SCORE_IMAGE=ghcr.io/fixture/score:latest)"
}

# C1: an app-only event used to DEAD-END here. Step 7 asked GitHub about an
# org that does not exist (GITHUB_ORG is empty), printed "create it, then
# re-run" and exited 0 — so steps 8 (bring-up) and 9 never ran, and the
# organizer was sent to create an org their event has no use for. NOT
# --dry-run, because the exit was in the real path's org probe.
@test "wizard: an app-only event skips the org step and still reaches the bring-up" {
  _stub_prereqs
  # gh is logged in (so step 1 passes) but reports every API call as a
  # failure — the "org does not exist" shape that produced the dead-end.
  printf '#!/bin/sh\n[ "$1" = auth ] && exit 0\nexit 1\n' > "$BATS_TEST_TMPDIR/stubbin/gh"
  chmod +x "$BATS_TEST_TMPDIR/stubbin/gh"
  printf 'GITHUB_ORG=\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=\n' > .env
  run env CTF_NO_BROWSER=1 PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard </dev/null
  [ "$status" -eq 0 ]
  [ -z "$(echo "$output" | grep -F "Still can't see org")" ]
  echo "$output" | grep -qF "7/9  Event org"
  echo "$output" | grep -qF "does not run Secure Development (no org to fork into)"
  echo "$output" | grep -qF "9/9  Verify"
  echo "$output" | grep -qF "8/9  Bring the containers up"
}

@test "wizard: without SCORE_IMAGE step 6 skips GitHub sign-in and never prompts" {
  _stub_prereqs
  printf '#!/bin/sh\n[ "$1" = auth ] && exit 0\nexit 1\n' > "$BATS_TEST_TMPDIR/stubbin/gh"
  chmod +x "$BATS_TEST_TMPDIR/stubbin/gh"
  printf 'GITHUB_ORG=\nGITHUB_CLIENT_ID=\nGITHUB_CLIENT_SECRET=\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=\n' > .env
  run env CTF_NO_BROWSER=1 PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard </dev/null
  [ "$status" -eq 0 ]
  [ -z "$(echo "$output" | grep -F "OAuth Client ID")" ]
  echo "$output" | grep -qF "GitHub sign-in is optional without Secure Development — skipped"
}

@test "wizard --dry-run: without SCORE_IMAGE step 6 prints the same skip" {
  _stub_prereqs
  printf 'GITHUB_CLIENT_ID=\nGITHUB_CLIENT_SECRET=\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=\n' > .env
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  [ "$status" -eq 0 ]
  [ -z "$(echo "$output" | grep -F "would open the OAuth-app page")" ]
  echo "$output" | grep -qF "GitHub sign-in is optional without Secure Development — skipped"
}

@test "wizard --dry-run: with SCORE_IMAGE step 6 still requires the GitHub keys" {
  _stub_prereqs
  printf 'GITHUB_ORG=fixture\nGITHUB_CLIENT_ID=\nGITHUB_CLIENT_SECRET=\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=ghcr.io/fixture/score:latest\n' > .env
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  [ "$status" -eq 0 ]
  [ -z "$(echo "$output" | grep -F "sign-in is optional")" ]
  echo "$output" | grep -qF "would open the OAuth-app page, then prompt Client ID"
}

@test "secrets template carries the GitHub OAuth keys and no other provider's" {
  run bash "$SCRIPT" secrets --out .env.providers.test
  [ "$status" -eq 0 ]
  grep -q '^GITHUB_CLIENT_ID=$' .env.providers.test
  grep -q '^GITHUB_CLIENT_SECRET=$' .env.providers.test
  grep -qF 'Callback URL: <EVENT_URL>/api/auth/callback/github' .env.providers.test
  [ -z "$(grep -E '^[A-Z]+_CLIENT_(ID|SECRET)=' .env.providers.test | grep -v '^GITHUB_')" ]
}

# A fresh box has no claim code yet: the rehearsal names the write it would
# make, and makes none.
@test "wizard --dry-run on a fresh box narrates the claim code and writes nothing" {
  _stub_prereqs
  rm -f .env
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  echo "$output" | grep -qF "DRY-RUN: would write a new ADMIN_CLAIM_CODE_HASH"
  [ -z "$(printf '%s\n' "$output" | grep -E '([0-9a-f]{4}-){7}[0-9a-f]{4}')" ]
  [ ! -f .env ]
}

@test "wizard --dry-run walks every step to bring-up without blocking" {
  _stub_prereqs
  # A complete bootstrap .env: every step must narrate and flow through to
  # step 8 instead of exiting early to make the operator edit a file and
  # re-run.
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  [ "$status" -eq 0 ]
  echo "$output" | grep -q "2/9  Secrets"
  echo "$output" | grep -q "3/9  Event basics"
  echo "$output" | grep -q "8/9  Bring the containers up"
}

@test "wizard pauses for the UI-only steps and verifies with doctor LAST" {
  _stub_prereqs
  # Issue #370. The order is the point: provisioning (7), then the pause for
  # the fork-detach / package-grant steps, then bring-up (8), and doctor as
  # the closing step (9) — never before the organizer could have done the UI
  # steps it checks. Asserted by line position in the dry-run narration, which
  # names each of the three in turn.
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  [ "$status" -eq 0 ]
  pause_at="$(echo "$output" | grep -n 'would pause for the UI-only steps' | head -1 | cut -d: -f1)"
  up_at="$(echo "$output" | grep -n '8/9  Bring the containers up' | head -1 | cut -d: -f1)"
  doctor_at="$(echo "$output" | grep -n "would verify the org with 'ctf-setup.sh doctor'" | head -1 | cut -d: -f1)"
  [ -n "$pause_at" ] && [ -n "$up_at" ] && [ -n "$doctor_at" ]
  [ "$pause_at" -lt "$up_at" ]
  echo "$output" | grep -q '9/9  Verify'
  [ "$up_at" -lt "$doctor_at" ]
}

@test "wizard: an app-only event has no UI-only steps to pause for" {
  _stub_prereqs
  _env_fixture_no_secdev
  # No forks, no package — a pause here would be asking the organizer to
  # confirm work that does not exist. The 9/9 banner still closes the run,
  # but it says there is nothing to verify rather than that it would run
  # doctor (review finding on #376: the dry-run path must not claim a
  # verification the real path would skip).
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  [ "$status" -eq 0 ]
  echo "$output" | grep -q '9/9  Verify'
  echo "$output" | grep -qF 'nothing provisioned to verify'
  [ -z "$(echo "$output" | grep -F 'would pause for the UI-only steps')" ]
  [ -z "$(echo "$output" | grep -F 'would verify the org')" ]
}

@test "wizard prints app-only compose profiles when SCORE_IMAGE is empty" {
  _stub_prereqs
  _env_fixture_no_secdev
  # An app-only event has no scorer image to pull and nothing to poll, so the
  # bring-up it prints must NOT ask for the score-ingest profiles — those
  # carry secure-development's sync + scorer (docker-compose.yml, ADR 26).
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  [ "$status" -eq 0 ]
  [ -z "$(echo "$output" | grep -F -- '--profile secdev')" ]
  [ -z "$(echo "$output" | grep -F -- '--profile push')" ]
  echo "$output" | grep -qF 'docker compose --profile app up -d --build'
}

@test "wizard prints the secdev profiles for a Secure Development event" {
  _stub_prereqs
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF 'docker compose --profile secdev --profile app up -d --build'
}

# Compose interpolates the project .env unless it is told otherwise, so an
# event set up in another file has to be named at the bring-up too: without it
# the containers start on .env's settings, or not at all when there is none.
@test "wizard --out brings the containers up on the file it set up" {
  _stub_prereqs
  # One <> per argument, so a file name split at its space does not match.
  printf '#!/bin/sh\n{ printf docker; printf " <%%s>" "$@"; echo; } >> "$BATS_TEST_TMPDIR/docker.calls"\n' > "$BATS_TEST_TMPDIR/stubbin/docker"
  _env_fixture_no_secdev
  mv .env "staging one.env"
  printf 'EVENT_URL=https://staging.example.org\n' >> "staging one.env"
  # stdin at EOF takes every default, and "bring them up now?" defaults to yes.
  run env CTF_NO_BROWSER=1 PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --out "staging one.env" < /dev/null
  [ "$status" -eq 0 ]
  grep -qxF 'docker <compose> <--env-file> <staging one.env> <--profile> <app> <up> <-d> <--build>' "$BATS_TEST_TMPDIR/docker.calls"
  # What it prints can be pasted back, so the name is shell-quoted.
  echo "$output" | grep -qF 'docker compose --env-file staging\ one.env --profile app up -d --build'
}

@test "wizard on the default .env brings the containers up without --env-file" {
  _stub_prereqs
  printf '#!/bin/sh\necho "docker $*" >> "$BATS_TEST_TMPDIR/docker.calls"\n' > "$BATS_TEST_TMPDIR/stubbin/docker"
  _env_fixture_no_secdev
  printf 'EVENT_URL=https://ctf.example.org\n' >> .env
  run env CTF_NO_BROWSER=1 PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard < /dev/null
  [ "$status" -eq 0 ]
  grep -qxF 'docker compose --profile app up -d --build' "$BATS_TEST_TMPDIR/docker.calls"
}

@test "a stale SCORE_INGEST=push in .env no longer changes the bring-up" {
  _stub_prereqs
  # Before #377 removed push, step 8 read this value and brought up
  # `--profile push` (the scorer with no poller). The profile is gone, so the
  # only line-up left is the poll one, and a `.env` carried over from a push
  # event gets it — silently, because step 8 is not where an organizer is told
  # about a key: `doctor` names it, once.
  _env_fixture
  printf 'SCORE_INGEST=push\n' >> .env
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  [ "$status" -eq 0 ]
  [ -z "$(echo "$output" | grep -F -- '--profile push')" ]
  echo "$output" | grep -qF 'docker compose --profile secdev --profile app up -d --build'
}

# --------------------------------------------------------------------------
# Config v2 (#386): the wizard no longer asks which modules to enable — a
# module is switched on at runtime in /admin, and the only setup-time fact
# left about Secure Development is whether its containers run at all, which
# is SCORE_IMAGE being set.
# --------------------------------------------------------------------------

@test "wizard asks whether to run Secure Development, not which modules" {
  _stub_prereqs
  rm -f .env
  printf 'ADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=ghcr.io/fixture/score:latest\n' > .env
  # The org is missing, so step 3 asks. Under --dry-run the Secure
  # Development question takes its DEFAULT — Y, because this .env carries a
  # SCORE_IMAGE — and the refusal that follows (Secure Development with no
  # org to fork into) is the observable proof of it: with the answer forced
  # to "no", as ask_yn does for every other dry-run prompt, there would be
  # nothing to refuse and the run would exit 0.
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  [ -z "$(echo "$output" | grep -F 'Modules to start with')" ]
  [ -z "$(echo "$output" | grep -F 'Targets — subset of')" ]
  echo "$output" | grep -qF 'Run Secure Development'
  echo "$output" | grep -qF 'GITHUB_ORG cannot be empty'
  [ "$status" -ne 0 ]
}

# I3: `ask_yn` hard-answers "no" under --dry-run so a rehearsal cannot
# mutate anything, which made the whole rehearsal describe an event with
# Secure Development OFF for a box whose env file has SCORE_IMAGE set — the
# opposite of what the real run does.
@test "wizard --dry-run narrates the Secure Development steps for an .env that has SCORE_IMAGE" {
  _stub_prereqs
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  [ "$status" -eq 0 ]
  [ -z "$(echo "$output" | grep -F 'does not run Secure Development')" ]
  echo "$output" | grep -qF '4/9  Scorer image'
  echo "$output" | grep -qF '5/9  Sync GitHub App'
  echo "$output" | grep -qF '7/9  Event org (test-event-org)'
  echo "$output" | grep -qF 'docker compose --profile secdev --profile app up -d --build'
}

@test "wizard: an app-only event is never asked for score ingest" {
  _stub_prereqs
  # Nothing to ingest, so the prompt never appears and the template value in
  # .env is left alone — writing one would suggest a switch that does
  # nothing for this event.
  printf 'ADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=\n' > .env
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  [ "$status" -eq 0 ]
  [ -z "$(echo "$output" | grep -F 'SCORE_INGEST=')" ]
  [ -z "$(echo "$output" | grep -F 'Score ingest')" ]
}

@test "valid_ingest is gone with the transport it validated" {
  # It existed to keep a typo out of caddy/Caddyfile.${SCORE_INGEST} (#374).
  # Compose mounts a constant Caddyfile.poll now, so there is no interpolated
  # path to protect and no second mode to tell a typo apart from (#377).
  run bash -c 'CMD=__selftest source "$1"; declare -F valid_ingest' _ "$SCRIPT"
  [ "$status" -ne 0 ]
}

@test "wizard: the closing summary names every target Secure Development provisions" {
  # Generated from targets.tsv, not a second hand-maintained list: a target
  # added to the TSV and not to the summary is one no organizer is told about.
  _stub_prereqs
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  [ "$status" -eq 0 ]
  local t fails=""
  for t in $(grep -v '^[[:space:]]*#' "$BATS_TEST_DIRNAME/../targets.tsv" | cut -f1); do
    if [ -z "$(echo "$output" | grep -F 'provisions all six from targets.tsv' | grep -F "$t")" ]; then fails="$fails $t"; fi
  done
  echo "missing from the summary:$fails"
  [ -z "$fails" ]
}

@test "wizard: an .env with no SCORE_IMAGE skips the scorer image and poll App steps" {
  _stub_prereqs
  _env_fixture_no_secdev
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  [ "$status" -eq 0 ]
  [ -z "$(echo "$output" | grep -F 'build the scorer image')" ]
  [ -z "$(echo "$output" | grep -F 'App-creation form')" ]
  echo "$output" | grep -qF 'does not run Secure Development'
}

@test "wizard: a complete .env is not re-asked, and the summary lists the keys it holds" {
  _stub_prereqs
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  [ "$status" -eq 0 ]
  [ -z "$(echo "$output" | grep -F 'Answer a few questions to write')" ]
  echo "$output" | grep -qF "✅ .env (org: test-event-org"
  echo "$output" | grep -qF "GITHUB_ORG"
  echo "$output" | grep -qF "ADMIN_CLAIM_CODE_HASH"
  [ -z "$(echo "$output" | grep -F ADMIN_LOGINS)" ]
}

# The closing screen names the KEYS the bootstrap file carries so an organizer
# can check it by hand — never their values, because the same file holds
# BETTER_AUTH_SECRET, SRH_TOKEN, SCORER_TOKEN and REDIS_PASSWORD, and a wizard
# that echoed them would put every secret in a scrollback and a CI log.
@test "wizard's closing summary never echoes a secret from .env" {
  _stub_prereqs
  _env_fixture
  printf 'BETTER_AUTH_SECRET=s3cret-auth-value\nREDIS_PASSWORD=s3cret-redis-value\n' >> .env
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "GITHUB_ORG"
  [ -z "$(echo "$output" | grep -F 's3cret-auth-value')" ]
  [ -z "$(echo "$output" | grep -F 's3cret-redis-value')" ]
}

@test "wizard --dry-run does not build or push the scorer image" {
  _stub_prereqs
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  [ "$status" -eq 0 ]
  # The narration line itself, not just the word "build" — that also matches
  # the `--build` in the compose command this run always prints, so a step 4
  # that said nothing at all would have passed.
  echo "$output" | grep -qF 'DRY-RUN: would check whether ghcr.io/fixture/score:latest is built locally and offer to build it (linux/amd64)'
  # And nothing was actually built or pushed: no docker call was even made
  # (the dedicated zero-calls test pins that), so neither line can appear.
  [ -z "$(echo "$output" | grep -F 'Successfully built')" ]
  [ -z "$(echo "$output" | grep -F 'docker push')" ]
}

# --------------------------------------------------------------------------
# Step 3 (`wiz_event_basics`) is the whole of what the wizard writes now:
# GITHUB_ORG and SCORE_IMAGE (plus EVENT_URL). Driven directly with piped
# answers — the alternative is walking the full nine steps through the
# GitHub-App and OAuth prompts to reach one write.
# --------------------------------------------------------------------------

# Answers, in prompt order: org, run-Secure-Development?, URL.
# `gh` is stubbed to FAIL, so a step that reached for it would show.
_basics() {
  mkdir -p "$BATS_TEST_TMPDIR/nogh"
  printf '#!/bin/sh\nexit 1\n' > "$BATS_TEST_TMPDIR/nogh/gh"
  chmod +x "$BATS_TEST_TMPDIR/nogh/gh"
  printf '%s\n' "$@" | env PATH="$BATS_TEST_TMPDIR/nogh:$PATH" \
    bash -c 'CMD=__selftest source "$1"; DRY_RUN=0; OUT=.env; wiz_event_basics .env' _ "$SCRIPT"
}

# The same step, rehearsed: every answer is its default and nothing is
# written. The wizard's own --dry-run cannot reach past this step's refusals
# on a half-filled file, so the narration is pinned here.
_basics_dry() {
  env PATH="$BATS_TEST_TMPDIR/nogh:$PATH" \
    bash -c 'CMD=__selftest source "$1"; DRY_RUN=1; OUT=.env; wiz_event_basics .env' _ "$SCRIPT"
}

# Issue #372. The wizard asked "Score ingest (poll | push)" and wrote the
# answer to the event config file only; .env kept the template
# SCORE_INGEST=poll, and step 8 read .env to pick profiles — so "push"
# produced a push label on a poll deployment with no warning. #374 sent the
# answer to .env, which is now the ONLY copy of the switch there is, and
# step 8 still reads it to choose the compose profile.
#
# Issue #377 then removed the QUESTION (step 1) and the KEY itself (step 2):
# poll is the only score transport, compose mounts a constant Caddyfile.poll,
# and nothing reads SCORE_INGEST. What is left to pin is that the wizard
# writes no such key, and does not touch a line an old `.env` still carries.
@test "wiz_event_basics writes no SCORE_INGEST at all any more" {
  : > .env
  run _basics my-event-org y ''
  [ "$status" -eq 0 ]
  # The prompt went with #377 step 1; the KEY goes with step 2. This fails
  # against both the pre-#377 script (which asked) and the step-1 one (which
  # wrote poll without asking).
  [ -z "$(echo "$output" | grep -F 'Score ingest')" ]
  grep -qx 'GITHUB_ORG=my-event-org' .env
  [ -z "$(grep -F 'SCORE_INGEST' .env)" ]
}

@test "wiz_event_basics leaves a leftover SCORE_INGEST line exactly as it found it" {
  # Nothing reads the key any more, so rewriting it would be a write with no
  # effect on a file the organizer owns — and deleting a line the wizard did
  # not put there is not the wizard's call. `doctor` is where it is named.
  printf 'SCORE_INGEST=push\n' > .env
  run _basics my-event-org y ''
  [ "$status" -eq 0 ]
  grep -qx 'SCORE_INGEST=push' .env
  [ -z "$(grep -F 'SCORE_INGEST=poll' .env)" ]
}

@test "wiz_event_basics never writes SCORE_INGEST for an app-only event" {
  # Nothing ingests scores, so a value here would suggest a switch that does
  # nothing.
  : > .env
  run _basics my-event-org n ''
  [ "$status" -eq 0 ]
  [ -z "$(grep -F 'SCORE_INGEST' .env)" ]
}

@test "wiz_event_basics --dry-run narrates every write and performs none" {
  _env_fixture
  printf 'EVENT_URL=https://ctf.example.org\n' >> .env
  run _basics_dry
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF 'DRY-RUN: would write GITHUB_ORG and SCORE_IMAGE to .env'
  [ -z "$(echo "$output" | grep -F 'SCORE_INGEST')" ]
  # EVENT_URL is written by the same step when the answer is non-empty, so it
  # is narrated by it too — a rehearsal that lists two of three writes is a
  # rehearsal that hides one.
  echo "$output" | grep -qF 'would set EVENT_URL=https://ctf.example.org in .env'
  # The rehearsal must not have touched the file it narrated.
  [ -z "$(grep -F 'SCORE_INGEST' .env)" ]
}

# The same value asked twice in one run reads as a bug in the wizard: step 2
# collects EVENT_URL the moment it creates the file, so step 3 must not ask
# again. (A resumed run, where step 2 only ticks "present", still asks — that
# is the file that exists without the key.)
@test "wiz_event_basics skips the EVENT_URL question when step 2 already asked" {
  : > .env
  mkdir -p "$BATS_TEST_TMPDIR/nogh"
  printf '#!/bin/sh\nexit 1\n' > "$BATS_TEST_TMPDIR/nogh/gh"
  chmod +x "$BATS_TEST_TMPDIR/nogh/gh"
  # $2=1 is what cmd_wizard passes after its own EVENT_URL prompt.
  run env PATH="$BATS_TEST_TMPDIR/nogh:$PATH" bash -c \
    'printf "my-event-org\nn\n" | { CMD=__selftest source "$1"; DRY_RUN=0; OUT=.env; wiz_event_basics .env 1; }' _ "$SCRIPT"
  [ "$status" -eq 0 ]
  [ -z "$(echo "$output" | grep -F 'Event URL contestants reach')" ]
  grep -qx 'GITHUB_ORG=my-event-org' .env
}

# Step 3's claim code (ADR 72): generated when the file has none, kept on
# Enter when it has one, rotated only on an explicit yes.
_claim() {
  printf '%s\n' "$@" | bash -c 'CMD=__selftest source "$1"; DRY_RUN=0; OUT=.env; wiz_claim_code .env 0' _ "$SCRIPT"
}

@test "wiz_claim_code generates a code when the file has no hash" {
  printf 'GITHUB_ORG=x\n' > .env
  run _claim
  [ "$status" -eq 0 ]
  code="$(printf '%s\n' "$output" | grep -oE '([0-9a-f]{4}-){7}[0-9a-f]{4}' | head -1)"
  [ -n "$code" ]
  [ -z "$(grep -F "$code" .env)" ]
  grep -qE '^ADMIN_CLAIM_CODE_HASH=[0-9a-f]{64}$' .env
}

@test "wiz_claim_code keeps an existing hash on Enter, printing no code" {
  run _claim ''
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "Issue a new admin claim code?"
  [ -z "$(printf '%s\n' "$output" | grep -E '([0-9a-f]{4}-){7}[0-9a-f]{4}')" ]
  grep -qx 'ADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9' .env
}

@test "wiz_claim_code rotates on y" {
  run _claim y
  [ "$status" -eq 0 ]
  printf '%s\n' "$output" | grep -qE '([0-9a-f]{4}-){7}[0-9a-f]{4}'
  [ "$(grep -c '^ADMIN_CLAIM_CODE_HASH=' .env)" -eq 1 ]
  [ -z "$(grep -F 3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9 .env)" ]
}

@test "wiz_claim_code replaces a pasted code with a real hash, without echoing it" {
  printf 'ADMIN_CLAIM_CODE_HASH=0123-4567-89ab-cdef-0123-4567-89ab-cdef\n' > .env
  run _claim
  [ "$status" -eq 0 ]
  [ -z "$(printf '%s\n' "$output" | grep -F 0123-4567-89ab-cdef)" ]
  grep -qE '^ADMIN_CLAIM_CODE_HASH=[0-9a-f]{64}$' .env
}

@test "wiz_claim_code does not offer a rotation right after secrets made the code" {
  run bash -c 'CMD=__selftest source "$1"; DRY_RUN=0; OUT=.env; wiz_claim_code .env 1 < /dev/null' _ "$SCRIPT"
  [ "$status" -eq 0 ]
  [ -z "$(echo "$output" | grep -F 'Issue a new admin claim code?')" ]
}

@test "wiz_event_basics writes the three bootstrap keys and nothing else new" {
  : > .env
  run _basics my-event-org y https://ctf.example.org
  [ "$status" -eq 0 ]
  grep -qx 'GITHUB_ORG=my-event-org' .env
  [ -z "$(grep -F ADMIN_LOGINS .env)" ]
  grep -qx 'EVENT_URL=https://ctf.example.org' .env
  # "Run Secure Development? y" with no value yet defaults to the image
  # reference the provisioner already mirrors into the event org.
  grep -qx 'SCORE_IMAGE=ghcr.io/my-event-org/score:latest' .env
}

@test "wiz_event_basics leaves SCORE_IMAGE empty when Secure Development is declined" {
  # Empty is the answer the rest of the kit reads as "this event runs no
  # Secure Development" — so declining must write the key, empty, not skip it.
  : > .env
  run _basics my-event-org n ''
  [ "$status" -eq 0 ]
  grep -qx 'SCORE_IMAGE=' .env
}

@test "wiz_event_basics defaults to the values an existing .env already carries" {
  # Re-running the wizard is the documented recovery path, so every answer
  # must default to what is already there — an Enter-through must not switch
  # the org, rotate the claim code or turn Secure Development off.
  _env_fixture
  printf 'EVENT_URL=https://ctf.example.org\n' >> .env
  run _basics '' '' ''
  [ "$status" -eq 0 ]
  grep -qx 'GITHUB_ORG=test-event-org' .env
  grep -qx 'ADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9' .env
  grep -qx 'EVENT_URL=https://ctf.example.org' .env
  grep -qx 'SCORE_IMAGE=ghcr.io/fixture/score:latest' .env
}

@test "wiz_event_basics refuses Secure Development with no org to fork into" {
  # SCORE_IMAGE non-empty means the scorer + sync containers run and every
  # target is forked into GITHUB_ORG. Writing that pair with an empty org
  # would defer the failure to `org` (and, for sync, to a crash loop).
  : > .env
  run _basics '' y ''
  echo "$output" | grep -qF "GITHUB_ORG"
  [ "$status" -ne 0 ]
}

@test "wizard builds the scorer image for linux/amd64 (runners are amd64)" {
  # The build MUST pin --platform linux/amd64 or an arm64 image (Apple Silicon
  # default) fails the fork's scoring Action with 'no matching manifest'.
  run grep -F 'docker build --platform linux/amd64 -t "$img"' "$SCRIPT"
  [ "$status" -eq 0 ]
}

@test "mirror_image refuses a non-amd64 image with a rebuild hint Fly can deploy" {
  # The hint must build a plain image: without --provenance=false
  # --sbom=false, buildx pushes an OCI index carrying an attestation, and
  # Fly's registry refuses it when deploy/fly/deploy.sh mirrors the scorer.
  mkdir -p "$BATS_TEST_TMPDIR/stubs"
  cat > "$BATS_TEST_TMPDIR/stubs/docker" <<'EOF2'
#!/usr/bin/env bash
# pull succeeds; image inspect reports an arm64 image; nothing else is reached
case "$1 $2" in
  "image inspect") echo arm64 ;;
esac
exit 0
EOF2
  chmod +x "$BATS_TEST_TMPDIR/stubs/docker"
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" bash -c 'CMD=__selftest source "'"$SCRIPT"'"; DRY_RUN=0; mirror_image test-event-org ghcr.io/fixture/score:latest'
  [ "$status" -ne 0 ]
  echo "$output" | grep -qF "is arm64, not amd64"
  echo "$output" | grep -qF "docker buildx build --platform linux/amd64 --provenance=false --sbom=false --build-arg SCORER_BUILD_REV=\$(scripts/scorer-build-rev.sh) -t ghcr.io/test-event-org/score:latest --push scorer/"
}

@test "mirror_image tags and pushes a mixed-case org's image under the lowercase name" {
  mkdir -p "$BATS_TEST_TMPDIR/stubs"
  cat > "$BATS_TEST_TMPDIR/stubs/docker" <<'EOF2'
#!/usr/bin/env bash
echo "docker $*" >> "$DOCKER_LOG"
case "$1 $2" in
  "image inspect") echo amd64 ;;
esac
exit 0
EOF2
  chmod +x "$BATS_TEST_TMPDIR/stubs/docker"
  run env DOCKER_LOG="$BATS_TEST_TMPDIR/docker.log" PATH="$BATS_TEST_TMPDIR/stubs:$PATH" bash -c 'CMD=__selftest source "'"$SCRIPT"'"; DRY_RUN=0; mirror_image My-CTF-Org ghcr.io/fixture/score:latest'
  [ "$status" -eq 0 ]
  grep -qxF "docker tag ghcr.io/fixture/score:latest ghcr.io/my-ctf-org/score:latest" "$BATS_TEST_TMPDIR/docker.log"
  grep -qxF "docker push ghcr.io/my-ctf-org/score:latest" "$BATS_TEST_TMPDIR/docker.log"
  [ -z "$(grep -F 'My-CTF-Org' "$BATS_TEST_TMPDIR/docker.log")" ]
}

@test "render_workflow writes a mixed-case org lowercased, so the fork's docker pull is a valid reference" {
  run bash -c 'CMD=__selftest source "'"$SCRIPT"'"; render_workflow My-CTF-Org dvwa https://ctf.example.org ""'
  [ "$status" -eq 0 ]
  echo "$output" | grep -qE '^ +EVENT_ORG: my-ctf-org$'
  [ -z "$(echo "$output" | grep -F 'My-CTF-Org')" ]
}

@test "org --dry-run with a mixed-case org plans lowercase image tags and makes no docker call" {
  sed -i.bak 's/^GITHUB_ORG=.*/GITHUB_ORG=My-CTF-Org/' .env
  mkdir -p "$BATS_TEST_TMPDIR/stubs"
  for c in docker gh; do
    printf '#!/bin/sh\necho "%s $*" >> "%s"\nexit 1\n' "$c" "$BATS_TEST_TMPDIR/calls.log" > "$BATS_TEST_TMPDIR/stubs/$c"
    chmod +x "$BATS_TEST_TMPDIR/stubs/$c"
  done
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" bash "$SCRIPT" org --dry-run
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "docker tag ghcr.io/fixture/score:latest ghcr.io/my-ctf-org/score:latest"
  echo "$output" | grep -qF "docker push ghcr.io/my-ctf-org/score:latest"
  [ -z "$(echo "$output" | grep -F 'ghcr.io/My-CTF-Org')" ]
  [ ! -e "$BATS_TEST_TMPDIR/calls.log" ]
}

@test "expand_tilde resolves a leading ~ but leaves absolute paths alone" {
  run bash -c 'CMD=__selftest source "'"$SCRIPT"'"; expand_tilde "~/Downloads/k.pem"'
  [ "$output" = "$HOME/Downloads/k.pem" ]
  run bash -c 'CMD=__selftest source "'"$SCRIPT"'"; expand_tilde "~"'
  [ "$output" = "$HOME" ]
  run bash -c 'CMD=__selftest source "'"$SCRIPT"'"; expand_tilde "/abs/k.pem"'
  [ "$output" = "/abs/k.pem" ]
}

@test "ask_yn honours the default on an empty reply (Y=yes, N=no)" {
  # Output carries the prompt prefix, so match the decision token as a word.
  run bash -c 'CMD=__selftest source "'"$SCRIPT"'"; DRY_RUN=0; printf "\n" | { if ask_yn q Y; then echo DECIDE-YES; else echo DECIDE-NO; fi; }'
  echo "$output" | grep -qw DECIDE-YES
  run bash -c 'CMD=__selftest source "'"$SCRIPT"'"; DRY_RUN=0; printf "\n" | { if ask_yn q; then echo DECIDE-YES; else echo DECIDE-NO; fi; }'
  echo "$output" | grep -qw DECIDE-NO
}

@test "fork_detached / package_private confirm the UI-only steps by API" {
  mkdir -p "$BATS_TEST_TMPDIR/stubs"
  # Stub gh so `.fork` and `.visibility` are read from the flag we pass in.
  cat > "$BATS_TEST_TMPDIR/stubs/gh" <<'EOF2'
#!/usr/bin/env bash
# emit $FORK for a repos/... query, $VIS for a packages/... query
for a in "$@"; do case "$a" in repos/*) echo "${FORK:-}"; exit 0;; orgs/*packages*) echo "${VIS:-}"; exit 0;; esac; done
exit 0
EOF2
  chmod +x "$BATS_TEST_TMPDIR/stubs/gh"
  run env FORK=false PATH="$BATS_TEST_TMPDIR/stubs:$PATH" bash -c 'CMD=__selftest source "'"$SCRIPT"'"; if fork_detached o/r; then echo DETACHED; else echo STILLFORK; fi'
  echo "$output" | grep -qw DETACHED
  run env FORK=true PATH="$BATS_TEST_TMPDIR/stubs:$PATH" bash -c 'CMD=__selftest source "'"$SCRIPT"'"; if fork_detached o/r; then echo DETACHED; else echo STILLFORK; fi'
  echo "$output" | grep -qw STILLFORK
  run env VIS=private PATH="$BATS_TEST_TMPDIR/stubs:$PATH" bash -c 'CMD=__selftest source "'"$SCRIPT"'"; if package_private o; then echo PRIV; else echo NOTPRIV; fi'
  echo "$output" | grep -qw PRIV
  run env VIS=public PATH="$BATS_TEST_TMPDIR/stubs:$PATH" bash -c 'CMD=__selftest source "'"$SCRIPT"'"; if package_private o; then echo PRIV; else echo NOTPRIV; fi'
  echo "$output" | grep -qw NOTPRIV
}

@test "wait_workflows_settled aborts fast (no sleep-loop) when the workflows API errors" {
  # Must NOT sleep-loop on a failing API (that is what keeps the fail-closed
  # disable-inherited check fast); it returns 0 and lets the caller decide.
  # A single sleep cycle is 5s, so anything under that proves it did not loop.
  mkdir -p "$BATS_TEST_TMPDIR/stubs"
  printf '#!/usr/bin/env bash\n[ "$1" = api ] && exit 1\nexit 0\n' > "$BATS_TEST_TMPDIR/stubs/gh"
  chmod +x "$BATS_TEST_TMPDIR/stubs/gh"
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" bash -c 'CMD=__selftest source "'"$SCRIPT"'"; SECONDS=0; wait_workflows_settled o/r; echo "ELAPSED:$SECONDS"'
  local secs; secs="$(echo "$output" | sed -n 's/^ELAPSED://p')"
  [ "${secs:-99}" -lt 5 ]
}

# Regression: `app-manifest` and `oauth-app` open GitHub pages in a browser.
# The --dry-run guards at each call site cover the documented rehearsal path,
# but a REAL invocation from any automated context — a test harness, CI, an
# agent driving the script against a fixture config — used to open actual tabs
# on whoever's machine ran it. That happened, against this very fixture org.
#
# Stub every external tool (including the openers) so nothing can escape the
# test, then assert the no-TTY branch was taken: bats runs with no controlling
# terminal, so `open` must never be reached.
@test "oauth-app does not launch a browser when no terminal is attached" {
  mkdir -p stubs
  printf '#!/bin/sh\necho "STUB-OPEN $*"\n' > stubs/open
  printf '#!/bin/sh\necho "STUB-XDG $*"\n' > stubs/xdg-open
  printf '#!/bin/sh\nexit 0\n' > stubs/gh
  chmod +x stubs/open stubs/xdg-open stubs/gh
  PATH="$(pwd)/stubs:$PATH" run bash "$SCRIPT" oauth-app </dev/null
  [ -z "$(printf '%s' "$output" | grep -F 'STUB-OPEN')" ]
  printf '%s' "$output" | grep -qF 'open this manually:'
}

@test "CTF_NO_BROWSER suppresses the launch outright" {
  mkdir -p stubs
  printf '#!/bin/sh\necho "STUB-OPEN $*"\n' > stubs/open
  printf '#!/bin/sh\nexit 0\n' > stubs/gh
  chmod +x stubs/open stubs/gh
  PATH="$(pwd)/stubs:$PATH" CTF_NO_BROWSER=1 run bash "$SCRIPT" oauth-app
  printf '%s' "$output" | grep -qF 'open this manually:'
}

# An OAuth App has no manifest and no create API, so this printed block IS the
# interface: whatever it says is what the organizer types into GitHub. That
# makes it a brand surface with no compile-time check behind it, and it drifted
# once already — it kept the pre-September-2026 name through the rename that
# moved everything around it, because nothing here was watching. The --dry-run
# path returns before the block, so this has to run `oauth-app` for real with
# the browser suppressed. Assertion last, so a miss fails the test.
@test "oauth-app dictates the current brand as the OAuth App name" {
  mkdir -p stubs
  printf '#!/bin/sh\necho "STUB-OPEN $*"\n' > stubs/open
  printf '#!/bin/sh\nexit 0\n' > stubs/gh
  chmod +x stubs/open stubs/gh
  PATH="$(pwd)/stubs:$PATH" CTF_NO_BROWSER=1 run bash "$SCRIPT" oauth-app
  [ "$status" -eq 0 ]
  printf '%s' "$output" | grep -qF 'Application name:            OWASP CTF in a Box (test-event-org)'
}

# --- doctor: per-fork package Read grant, verified by observation -----------
#
# The grant has no API to read back, but it has an observable consequence: the
# fork's own scoring workflow either pulled the scorer image or was refused.
# These stub `gh` to replay that history. Assertions target the grant block
# only — the provisioning matrix above it has its own tests.

# Writes a `gh` stub that answers the two endpoints `pull_grant_status` reads
# and shrugs at everything else. $1 = the run-step conclusion to report for
# DVWA; VAmPI is always left with no runs at all, so every case below also
# pins the "never ran" arm alongside the one it is really about.
write_gh_grant_stub() {
  mkdir -p stubs
  cat > stubs/gh <<EOF
#!/usr/bin/env bash
case "\$*" in
  *"DVWA/actions/workflows/ctf-score.yml/runs"*) echo 101 ;;
  *"VAmPI/actions/workflows/ctf-score.yml/runs"*) ;;
  *"DVWA/actions/runs/101/jobs"*) echo "$1" ;;
  *"packages/container/score"*) echo private ;;
  *) exit 1 ;;
esac
EOF
  chmod +x stubs/gh
}

@test "doctor reports a package grant as granted when a run pulled the image" {
  write_gh_grant_stub success
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor
  echo "$output" | grep -qF -- "per-fork package Read grant"
  printf '%s' "$output" | grep -qE '^  dvwa +✅ granted'
}

# The failure this whole feature exists for: without it, a missing grant
# surfaces as "Scoring did not complete" on a contestant's PR.
@test "doctor reports a package grant as MISSING when a run was refused the image" {
  write_gh_grant_stub failure
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor
  printf '%s' "$output" | grep -qE '^  dvwa +❌ MISSING'
  [ "$status" -ne 0 ]
}

# Fails closed: a fork with no scoring run yet has NOT been verified, and must
# never be reported as granted. VAmPI is in this state in every case above too.
@test "doctor reports an unrun fork as unverified, never as granted" {
  write_gh_grant_stub success
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor
  printf '%s' "$output" | grep -qE '^  vampi +⚠️  unverified'
  [ -z "$(printf '%s' "$output" | grep -E '^  vampi +✅')" ]
}

# A step that was skipped or cancelled proves nothing about the grant, so it
# must read as unverified rather than as either verdict.
@test "doctor treats a skipped pull step as unverified, not as a verdict" {
  write_gh_grant_stub skipped
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor
  printf '%s' "$output" | grep -qE '^  dvwa +⚠️  unverified'
}

# An unreachable API is not evidence of a grant. This is the same fail-closed
# rule every check_step follows — and, like a check_step, it fails the exit
# (#536 review): "GitHub did not answer" is not the advisory "no run yet".
@test "doctor reports an unreadable grant as a failure when the runs API itself fails" {
  mkdir -p stubs
  cat > stubs/gh <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *"packages/container/score"*) echo private ;;
  *) exit 1 ;;
esac
EOF
  chmod +x stubs/gh
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor
  printf '%s' "$output" | grep -qE '^  dvwa +❌ unreadable'
  [ -z "$(printf '%s' "$output" | grep -F '✅ granted')" ]
  [ "$status" -ne 0 ]
}

# The doctor check and the workflow are coupled by one string: doctor reads
# back the grant by looking for a step named "Pull scorer image" in each
# fork's scoring runs. Renaming the step in the template would silently turn
# every fork's status to "unverified" — a check that quietly stops checking,
# which is worse than no check. Pin the name from both sides.
@test "the rendered workflow's pull step is named exactly what doctor looks for" {
  run bash "$SCRIPT" render
  [ "$status" -eq 0 ]
  grep -qF -e '- name: Pull scorer image' dist/workflows/dvwa.ctf-score.yml
  grep -qF 'name == "Pull scorer image"' "$BATS_TEST_DIRNAME/../ctf-setup.sh"
}

# The whole point of the separate step: a missing grant must fail in a step
# named for it, not implicitly inside `docker run` where it reads as a
# scoring failure on the contestant's patch.
@test "the rendered workflow pulls the scorer image before running it" {
  run bash "$SCRIPT" render
  [ "$status" -eq 0 ]
  pull_line="$(grep -n 'docker pull' dist/workflows/dvwa.ctf-score.yml | head -1 | cut -d: -f1)"
  run_line="$(grep -n 'name: Run scorer' dist/workflows/dvwa.ctf-score.yml | head -1 | cut -d: -f1)"
  [ -n "$pull_line" ]
  [ "$pull_line" -lt "$run_line" ]
}

# --- scoring-workflow versioning (issue #43) --------------------------------
#
# The stamp is what makes a fix to ctf-score.yml reachable on an event that is
# already provisioned. Before it, `org` skipped the workflow step as soon as
# the file existed — at any version — so a security fix could only be
# delivered by hand, one fork at a time.

# The template's current version, read from the template rather than pinned
# here. These tests are about the version MECHANISM — a fork matching the
# template reads current, one behind reads stale — not about which number the
# template happens to be on. Hardcoding it turned every security bump of the
# workflow into a test edit.
template_version() {
  sed -n 's/^# ctf-workflow-version: *\([0-9][0-9]*\).*/\1/p' \
    "$BATS_TEST_DIRNAME/../../scorer/consumer-workflow.example.yml" | head -1
}

@test "the template carries a version stamp and rendering preserves it" {
  grep -qE '^# ctf-workflow-version: [0-9]+$' "$BATS_TEST_DIRNAME/../../scorer/consumer-workflow.example.yml"
  run bash "$SCRIPT" render
  [ "$status" -eq 0 ]
  grep -qE '^# ctf-workflow-version: [0-9]+$' dist/workflows/dvwa.ctf-score.yml
}

@test "upgrade --dry-run plans only the workflow step, never forks or the mirror" {
  v="$(template_version)"
  run bash "$SCRIPT" upgrade --dry-run
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF -- "render ctf-score.yml v$v (TARGET=dvwa)"
  echo "$output" | grep -qF -- "render ctf-score.yml v$v (TARGET=vampi)"
  # The whole reason this is its own subcommand rather than "re-run org".
  [ -z "$(printf '%s' "$output" | grep -F 'gh repo fork')" ]
  [ -z "$(printf '%s' "$output" | grep -F 'docker push')" ]
  [ -z "$(printf '%s' "$output" | grep -F 'branch protection')" ]
}

@test "upgrade on an app-only event (no SCORE_IMAGE) is a no-op, not an error" {
  _env_fixture_no_secdev
  run bash "$SCRIPT" upgrade --dry-run
  [ "$status" -eq 0 ]
  [ -z "$(printf '%s' "$output" | grep -F 'render ctf-score.yml')" ]
  [[ "$output" == *"does not run Secure Development"* ]]
}

# Writes a `gh` stub serving a committed ctf-score.yml whose version marker is
# $1 (or, for the literal string "none", no file at all).
write_gh_workflow_stub() {
  mkdir -p stubs
  cat > stubs/gh <<EOF
#!/usr/bin/env bash
case "\$*" in
  *"contents/.github/workflows/ctf-score.yml"*)
    [ "$1" = none ] && exit 1
    echo "# CTF scoring workflow"
    [ "$1" = unstamped ] || echo "# ctf-workflow-version: $1"
    echo "name: CTF Patch Score"
    ;;
  *"packages/container/score"*) echo private ;;
  *) exit 1 ;;
esac
EOF
  chmod +x stubs/gh
}

@test "doctor reports a fork on the template's version as current" {
  v="$(template_version)"
  write_gh_workflow_stub "$v"
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor
  echo "$output" | grep -qF -- "scoring workflow version (template is v$v)"
  printf '%s' "$output" | grep -qE "^  dvwa +✅ v$v"
}

# The state this whole feature exists for: a live event still running an old
# workflow, with no way to find out.
@test "doctor reports an older fork as stale and names the fix" {
  write_gh_workflow_stub 0
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor
  printf '%s' "$output" | grep -qE '^  dvwa +❌ pre-versioning'
  echo "$output" | grep -qF -- "ctf-setup.sh upgrade"
  [ "$status" -ne 0 ]
}

# Every fork provisioned before this change is in exactly this state: the file
# is there and correct-looking, with no marker at all.
@test "doctor treats a workflow with no marker as stale, not as current" {
  write_gh_workflow_stub unstamped
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor
  printf '%s' "$output" | grep -qE '^  dvwa +❌ pre-versioning'
  [ -z "$(printf '%s' "$output" | grep -F '✅ v')" ]
}

@test "doctor distinguishes an absent workflow from a stale one" {
  write_gh_workflow_stub none
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor
  printf '%s' "$output" | grep -qE '^  dvwa +❌ absent'
  [[ "$output" == *"ctf-setup.sh org"* ]]
}

# A fork ahead of this checkout means the kit is behind, not the fork. Never
# clobber it backwards — that would silently REVERT a fix on a live event.
@test "doctor flags a fork ahead of the template without calling it stale" {
  write_gh_workflow_stub 99
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor
  printf '%s' "$output" | grep -qE '^  dvwa +⚠️  v99'
  echo "$output" | grep -qF -- "AHEAD"
  [ -z "$(printf '%s' "$output" | grep -F 'stale')" ]
}

# Fails closed: an unreadable reply must never read as "up to date", or a
# security fix silently skips that fork.
@test "doctor treats an unreadable workflow read as absent, never as current" {
  mkdir -p stubs
  printf '#!/usr/bin/env bash\nexit 1\n' > stubs/gh
  chmod +x stubs/gh
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor
  printf '%s' "$output" | grep -qE '^  dvwa +❌ absent'
  [ -z "$(printf '%s' "$output" | grep -F '✅ v')" ]
}

# EVENT_URL lives in .env, not in any event file (ADR 43) — a box, an AWS
# stack and a fly.io machine serve one event on three hostnames. ctf-setup
# renders it into every fork's score-comment footer, so an organizer who left
# it unset would otherwise lose that link on every scored PR with nothing to
# explain it.

@test "render warns when EVENT_URL is missing rather than dropping the link silently" {
  run bash "$SCRIPT" render
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF 'EVENT_URL is not set'
}

@test "render puts the leaderboard link in the workflow when EVENT_URL is set" {
  # The counterpart: the warning above must not be the only outcome, or it
  # would pass just as well against a reader that never works.
  printf 'EVENT_URL=https://ctf.example.org\n' >> .env
  run bash "$SCRIPT" render
  [ "$status" -eq 0 ]
  [ -z "$(echo "$output" | grep -F 'EVENT_URL is not set')" ]
  grep -qF 'https://ctf.example.org/leaderboard' dist/workflows/dvwa.ctf-score.yml
}

# The re-run cooldown became an admin setting (issue #46, ADR 46). The Action
# runs inside a contestant's fork and cannot read the event's Redis, so it
# fetches the live value over plain HTTPS and falls back to the baked one.
# These pin the fallback chain: a scoring run must never fail because a config
# lookup did.

@test "the workflow fetches the live cooldown from the event" {
  grep -qF '/api/public/scoring' "$BATS_TEST_DIRNAME/../../scorer/consumer-workflow.example.yml"
}

@test "the workflow still carries a baked cooldown to fall back to" {
  grep -qE '^      COOLDOWN_MINUTES: "[0-9]+"$' "$BATS_TEST_DIRNAME/../../scorer/consumer-workflow.example.yml"
}

@test "the cooldown fetch is wrapped so a failure cannot fail the run" {
  # try/catch AND a timeout: an event that is down or slow must not hold a
  # scoring run open or abort it.
  wf="$BATS_TEST_DIRNAME/../../scorer/consumer-workflow.example.yml"
  grep -qF 'AbortSignal.timeout' "$wf"
  grep -qF 'using the baked default' "$wf"
}

@test "the cooldown fetch derives its host from LEADERBOARD_LINK, not a new placeholder" {
  # One rendered value cannot drift from itself; a second placeholder could be
  # rendered inconsistently with the first.
  grep -qF "process.env.LEADERBOARD_LINK || ''" "$BATS_TEST_DIRNAME/../../scorer/consumer-workflow.example.yml"
}

@test "a non-numeric or negative reply is ignored in favour of the default" {
  grep -qF 'Number.isFinite(live) && live >= 0' "$BATS_TEST_DIRNAME/../../scorer/consumer-workflow.example.yml"
}

@test "the workflow version was bumped for the live-cooldown change" {
  # `ctf-setup upgrade` re-renders a fork only when the stamp is newer than
  # what the fork carries. Changing the template without bumping it means
  # existing forks silently keep the old workflow — here, keeping a cooldown
  # the organizer can no longer change.
  v="$(sed -n 's/^# ctf-workflow-version: *\([0-9][0-9]*\).*/\1/p' \
      "$BATS_TEST_DIRNAME/../../scorer/consumer-workflow.example.yml" | head -1)"
  [ "$v" -ge 3 ]
}

@test "the workflow version was bumped for the lowercase GHCR owner" {
  # A fork already on stamp 3 rendered EVENT_ORG as typed, so an org with
  # capitals pulls an image name Docker refuses. Only a newer stamp makes
  # `ctf-setup upgrade` re-render it with the lowercased owner.
  v="$(template_version)"
  [ "$v" -ge 4 ]
}

@test "the workflow version was bumped for the cooldown that ignores unscored runs" {
  # A fork still on stamp 4 starts the cooldown after a cancelled or failed
  # run, so a second push during scoring goes unscored.
  v="$(template_version)"
  [ "$v" -ge 5 ]
}

# `allow-unsafe-pr-checkout` is load-bearing (ADR 43). actions/checkout refuses
# a fork-PR checkout under `pull_request_target` without it, and that is step 3
# of the scoring job — so removing this flag does not harden the workflow, it
# stops EVERY scoring run on EVERY deployment of the kit, before the scorer
# image is even pulled. The flag's name invites exactly that mistake, and
# nothing pinned it until now.

@test "the fork workflow keeps its allow-unsafe-pr-checkout opt-in" {
  grep -qF 'allow-unsafe-pr-checkout: true' "$BATS_TEST_DIRNAME/../../scorer/consumer-workflow.example.yml"
}

@test "the fork workflow still checks out the PR HEAD, not the base" {
  # The opt-in only matters because this checks out contestant code. If the ref
  # ever became the base, the flag would be pointless AND the scorer would be
  # judging the wrong tree — a silent always-passing scorer.
  grep -qF 'ref: ${{ github.event.pull_request.head.sha }}' \
    "$BATS_TEST_DIRNAME/../../scorer/consumer-workflow.example.yml"
}

@test "the fork workflow keeps the job token out of the checked-out tree" {
  # persist-credentials: false is half the reason the pull_request_target
  # analysis in ADR 43 holds. Dropping it leaves a writable token in a tree
  # built from contestant-supplied source.
  grep -qF 'persist-credentials: false' "$BATS_TEST_DIRNAME/../../scorer/consumer-workflow.example.yml"
}

# AGENTS.md: `--dry-run` must make zero gh/docker calls. The wizard's org step
# and its closing doctor sweep used to call `gh api` regardless — invisible in
# the suite because `gh` is stubbed to `exit 0`. This stub records every call.
@test "wizard --dry-run issues no gh or docker calls at all" {
  _stub_prereqs
  for c in gh docker; do
    printf '#!/bin/sh\necho "%s $*" >> "%s/tool.calls"\nexit 0\n' "$c" "$BATS_TEST_TMPDIR" > "$BATS_TEST_TMPDIR/stubbin/$c"
    chmod +x "$BATS_TEST_TMPDIR/stubbin/$c"
  done
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  [ "$status" -eq 0 ]
  echo "$output" | grep -q "7/9  Event org"
  # Not even `gh auth status` or `docker compose version`: dry-run narrates
  # the prerequisite step instead of probing. This boundary is one-sided by
  # nature — dry-run writes no store and renders no page, so there is no
  # "output side" to pair this command-issuance check with.
  [ ! -s "$BATS_TEST_TMPDIR/tool.calls" ]
}

# The other half of the same boundary: an INCOMPLETE env file, so step 3 asks
# its questions and would generate a claim code — narrated, never run.
@test "wizard --dry-run issues no gh or docker calls with an incomplete env file either" {
  _stub_prereqs
  for c in gh docker; do
    printf '#!/bin/sh\necho "%s $*" >> "%s/tool.calls"\nexit 0\n' "$c" "$BATS_TEST_TMPDIR" > "$BATS_TEST_TMPDIR/stubbin/$c"
    chmod +x "$BATS_TEST_TMPDIR/stubbin/$c"
  done
  printf 'SCORE_INGEST=poll\n' > .env
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" bash "$SCRIPT" wizard --dry-run
  echo "$output" | grep -qF "DRY-RUN: would write a new ADMIN_CLAIM_CODE_HASH"
  [ ! -s "$BATS_TEST_TMPDIR/tool.calls" ]
}

@test "org --dry-run --out reads the bootstrap keys from the named env file, not .env" {
  # The whole bootstrap plane moves with --out, not just the secrets: an
  # organizer keeping .env.fly beside .env must be able to provision from
  # either without editing files between runs.
  printf 'GITHUB_ORG=other-event-org\nSCORE_IMAGE=ghcr.io/other/score:pinned\n' > custom.env
  # `env -u`: an inherited SCORE_IMAGE would win before the file is read and
  # let this pass without exercising the --out lookup.
  run env -u SCORE_IMAGE bash "$SCRIPT" org --dry-run --out custom.env
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "gh repo fork digininja/DVWA --org other-event-org"
  echo "$output" | grep -qF "docker pull ghcr.io/other/score:pinned"
}

@test "a value-taking flag with no value fails with the script's own message" {
  run bash "$SCRIPT" org --dry-run --out
  [ "$status" -eq 2 ]
  echo "$output" | grep -qF -- "--out requires a value"
}

# The generated env file holds BETTER_AUTH_SECRET, SRH_TOKEN, SCORER_TOKEN and
# REDIS_PASSWORD. Under the usual 022 umask a plain redirect creates it 0644,
# readable by every local user; it must be owner-only regardless of umask.
@test "secrets writes the env file owner-only regardless of the caller's umask" {
  rm -f .env
  run bash -c 'umask 022; bash "$0" secrets --out .env.perms.test' "$SCRIPT"
  [ "$status" -eq 0 ]
  [ -f .env.perms.test ]
  [ "$(ls -l .env.perms.test | cut -c1-10)" = "-rw-------" ]
}

# `-f` follows symlinks, so a dangling symlink at the output path passes the
# "already exists" check and a plain redirect then writes the generated
# secrets to wherever the link points. Creation must be exclusive.
@test "secrets refuses a symlinked output path and writes nothing through it" {
  rm -f .env
  mkdir -p "$BATS_TEST_TMPDIR/elsewhere"   # the target is creatable; only the link is dangling
  ln -s "$BATS_TEST_TMPDIR/elsewhere/target.env" .env.link
  run bash "$SCRIPT" secrets --out .env.link
  [ "$status" -ne 0 ]
  [ ! -e "$BATS_TEST_TMPDIR/elsewhere/target.env" ]
}

# --------------------------------------------------------------------------
# The optional fly.io deploy step (issue #371). Driven directly, like
# `wiz_event_basics` above: reaching it through the whole wizard means
# answering the GitHub-App and OAuth prompts first, and what matters here is
# the step's own behaviour. Its CALL SITE — last, after 9/9, and neither
# blocking nor calling anything under --dry-run — is pinned by the two
# walk-through tests at the end of this section.
# --------------------------------------------------------------------------

# flyctl and deploy.sh, stubbed and LOGGED. `fly` records every call and exits
# ${1:-0} (1 is the signed-out shape, which is what `fly auth whoami` returns
# with no session). CTF_FLY_DEPLOY points the step at a stand-in for
# deploy/fly/deploy.sh that mimics `init` by creating the --env-file it is
# told to write: the real script requires a Fly session and renders
# compose.fly.yml into the repo, neither of which belongs in a unit test.
_fly_stubs() {
  mkdir -p "$BATS_TEST_TMPDIR/flybin"
  cat > "$BATS_TEST_TMPDIR/flybin/fly" <<EOF
#!/bin/sh
printf '%s\n' "\$*" >> "$BATS_TEST_TMPDIR/fly.calls"
exit ${1:-0}
EOF
  chmod +x "$BATS_TEST_TMPDIR/flybin/fly"
  cat > "$BATS_TEST_TMPDIR/deploy-stub" <<EOF
#!/bin/sh
printf '%s\n' "\$*" >> "$BATS_TEST_TMPDIR/deploy.calls"
mode=deploy
envf=""
while [ \$# -gt 0 ]; do
  case "\$1" in
    init) mode=init ;;
    --env-file) envf="\$2"; shift ;;
  esac
  shift
done
if [ "\$mode" = init ] && [ -n "\$envf" ]; then
  printf 'SCORE_IMAGE=ghcr.io/fixture/score:latest\nEVENT_URL=https://owasp-ctf.fly.dev\n' > "\$envf"
  chmod 600 "\$envf"
fi
exit \${DEPLOY_STUB_EXIT:-0}
EOF
  chmod +x "$BATS_TEST_TMPDIR/deploy-stub"
}

# The step, with answers piped in prompt order: the offer, then (on yes) the
# public hostname and the confirmation before the real deploy.
_fly_step() {
  printf '%s\n' "$@" | env PATH="$BATS_TEST_TMPDIR/flybin:$PATH" \
    CTF_FLY_DEPLOY="$BATS_TEST_TMPDIR/deploy-stub" \
    bash -c 'CMD=__selftest source "$1"; DRY_RUN=0; OUT=.env; wiz_fly_deploy .env' _ "$SCRIPT"
}

# The same step on a box with NO flyctl. The PATH is standard directories
# only, so a real flyctl on the developer's machine cannot answer for the
# stub — the whole point of the case is that `command -v fly` finds nothing.
_fly_step_no_flyctl() {
  printf '%s\n' "$@" | env PATH="/usr/bin:/bin" \
    CTF_FLY_DEPLOY="$BATS_TEST_TMPDIR/deploy-stub" \
    bash -c 'CMD=__selftest source "$1"; DRY_RUN=0; OUT=.env; wiz_fly_deploy .env' _ "$SCRIPT"
}

@test "the fly.io step is offered, and the default answer declines it" {
  _fly_stubs
  # Enter — the default is NO, so a run that only wants the local box ends
  # exactly as it did before this step existed: no .env.fly, no deploy.
  run _fly_step ''
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF 'Optional  Deploy to fly.io'
  echo "$output" | grep -qF 'Deploy to fly.io now? [y/N]'
  echo "$output" | grep -qF 'Skipped — nothing above is affected.'
  [ ! -f .env.fly ]
  [ ! -f "$BATS_TEST_TMPDIR/deploy.calls" ]
}

@test "the fly.io step writes the public hostname into .env.fly, never into .env" {
  _fly_stubs
  # .env is the COMPOSE box's file, and it carries the box's own EVENT_URL:
  # one event served from a box and from Fly has two hostnames (ADR 43), so a
  # step that wrote the Fly one here would break the box's own sign-in.
  printf 'EVENT_URL=http://localhost:3000\n' >> .env
  run _fly_step y ctf.example.org n
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF 'EVENT_URL=https://ctf.example.org in'
  grep -qx 'EVENT_URL=http://localhost:3000' .env
  # …and the Fly file keeps mode 600: it is a copy of every secret the event
  # has, and rewriting a key through mktemp+mv drops the mode `init` set.
  [ "$(ls -l .env.fly | cut -c1-10)" = "-rw-------" ]
  grep -qx 'EVENT_URL=https://ctf.example.org' .env.fly
}

@test "the fly.io step prints the OAuth callback the new hostname needs, naming the box's too" {
  _fly_stubs
  printf 'EVENT_URL=http://localhost:3000\n' >> .env
  run _fly_step y ctf.example.org n
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF 'https://ctf.example.org/api/auth/callback/github'
  # The wizard's own OAuth step (6/9) registered the callback for .env's URL,
  # which is not this one — an organizer who is not told that discovers it as
  # a redirect_uri mismatch on a deployment that otherwise looks fine.
  echo "$output" | grep -qF "http://localhost:3000, the compose box's URL"
  echo "$output" | grep -qF 'redirect_uri mismatch'
}

@test "the fly.io step previews the deploy and asks before running the real one" {
  _fly_stubs
  run _fly_step y owasp-ctf.fly.dev n
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF 'Deploy that to fly.io now'
  echo "$output" | grep -qF 'Not deployed.'
  grep -qF -- '--dry-run' "$BATS_TEST_TMPDIR/deploy.calls"
  # The real deploy is that same command WITHOUT --dry-run. Declining must
  # leave the log with nothing in it but the init and the preview.
  [ -z "$(grep -v -- '--dry-run' "$BATS_TEST_TMPDIR/deploy.calls" | grep -v '^init ')" ]
}

@test "the fly.io step runs the deploy once it is confirmed" {
  _fly_stubs
  run _fly_step y owasp-ctf.fly.dev y
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF 'deployed'
  [ -n "$(grep -v -- '--dry-run' "$BATS_TEST_TMPDIR/deploy.calls" | grep -v '^init ')" ]
}

@test "a custom-domain hostname ends on the fly certs add hand-off" {
  _fly_stubs
  run _fly_step y ctf.example.org n
  [ "$status" -eq 0 ]
  # The app name comes from deploy/fly/fly.toml — the machine, its
  # certificates and its IPs are all named after it.
  echo "$output" | grep -qF 'fly certs add ctf.example.org --app owasp-ctf'
}

@test "a *.fly.dev hostname needs no certificate, and is not offered one" {
  _fly_stubs
  run _fly_step y owasp-ctf.fly.dev n
  [ "$status" -eq 0 ]
  # Fly issues the certificate for its own hostnames; the hand-off here would
  # send an organizer off to do nothing. The unreachable-box note stays: Fly's
  # IP allocation has failed mid-deploy before.
  echo "$output" | grep -qF 'fly ips list --app owasp-ctf'
  [ -z "$(echo "$output" | grep -F 'certs add')" ]
}

@test "a URL pasted instead of a hostname is reduced to the host" {
  _fly_stubs
  run _fly_step y 'https://ctf.example.org/' n
  [ "$status" -eq 0 ]
  grep -qx 'EVENT_URL=https://ctf.example.org' .env.fly
}

@test "a hostname that is not one leaves EVENT_URL as init wrote it" {
  _fly_stubs
  run _fly_step y 'not a hostname' n
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF 'is not a hostname'
  grep -qx 'EVENT_URL=https://owasp-ctf.fly.dev' .env.fly
  # No deploy on a guess.
  [ -z "$(grep -v '^init ' "$BATS_TEST_TMPDIR/deploy.calls")" ]
}

@test "a hostname with an empty or hyphen-edged label is refused too" {
  # Each of these passes the eye and the old check — LDH characters only, no
  # leading or trailing dot, at least one dot — and none of them can resolve.
  # They would have reached .env.fly as EVENT_URL, and Fly would have served
  # them as BETTER_AUTH_URL and as the OAuth callback host.
  local bad fails=""
  for bad in 'foo..example.org' '-foo.example.org' 'foo-.example.org' \
             'foo.-example.org' 'foo.example.org-'; do
    _fly_stubs
    run _fly_step y "$bad" n
    if [ -z "$(echo "$output" | grep -F 'is not a hostname')" ]; then
      fails="$fails $bad"
    fi
    if [ -n "$(grep -F "EVENT_URL=https://$bad" .env.fly)" ]; then
      fails="$fails $bad(written)"
    fi
    rm -f .env.fly "$BATS_TEST_TMPDIR/deploy.calls"
  done
  # Names the offenders rather than failing on an opaque status, and is the
  # test's LAST statement so a bad result actually fails it (AGENTS.md).
  [ -z "$fails" ] || { echo "accepted:$fails"; false; }
}

@test "a missing flyctl skips the fly.io step with the install instruction" {
  _fly_stubs
  run _fly_step_no_flyctl y
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF 'no flyctl on PATH'
  echo "$output" | grep -qF 'https://fly.io/docs/flyctl/install/'
  [ ! -f .env.fly ]
  [ ! -f "$BATS_TEST_TMPDIR/deploy.calls" ]
}

@test "an unauthenticated flyctl skips the fly.io step with the login instruction" {
  _fly_stubs 1
  run _fly_step y
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF 'flyctl is not signed in'
  echo "$output" | grep -qF 'fly auth login'
  [ ! -f .env.fly ]
  [ ! -f "$BATS_TEST_TMPDIR/deploy.calls" ]
}

@test "the fly.io step proceeds for an .env that still carries SCORE_INGEST=push" {
  _fly_stubs
  # It used to refuse: Fly had no route for a fork's Action to POST /score
  # (#373), so a push event could not deploy there. With push removed (#377)
  # the key is inert, every Fly deploy is a poll deploy, and a stale line is
  # no longer a reason to stop.
  printf 'SCORE_INGEST=push\n' >> .env
  run _fly_step y owasp-ctf.fly.dev y
  [ "$status" -eq 0 ]
  [ -z "$(echo "$output" | grep -F 'poll-only')" ]
  [ -f .env.fly ]
  # A real deploy call: a logged line that is neither the `init` nor a
  # `--dry-run` rehearsal, the same shape the confirmed-deploy test pins.
  [ -n "$(grep -v -- '--dry-run' "$BATS_TEST_TMPDIR/deploy.calls" | grep -v '^init ')" ]
}

@test "the fly.io step is not offered for an app-only event" {
  _fly_stubs
  # The Fly machine runs all five containers, scorer included, so deploy.sh
  # requires SCORE_IMAGE — an app-only event has nothing to hand it.
  _env_fixture_no_secdev
  run _fly_step y owasp-ctf.fly.dev y
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF 'SCORE_IMAGE'
  echo "$output" | grep -qF 'app-only'
  [ ! -f .env.fly ]
  [ ! -f "$BATS_TEST_TMPDIR/deploy.calls" ]
}

@test "a failed deploy.sh init is non-fatal and says what to re-run" {
  _fly_stubs
  # The nine steps' .env work is already done, so a Fly deploy that falls
  # over must not take the run down with it.
  run env DEPLOY_STUB_EXIT=1 PATH="$BATS_TEST_TMPDIR/flybin:$PATH" \
    CTF_FLY_DEPLOY="$BATS_TEST_TMPDIR/deploy-stub" \
    bash -c 'printf "y\n" | { CMD=__selftest source "$1"; DRY_RUN=0; OUT=.env; wiz_fly_deploy .env; }' _ "$SCRIPT"
  echo "$output" | grep -qF "'deploy.sh init' failed"
  echo "$output" | grep -qF 'init --from'
  [ "$status" -eq 0 ]
}

@test "wizard --dry-run narrates the optional fly.io step and calls nothing at all" {
  _stub_prereqs
  _fly_stubs
  run env PATH="$BATS_TEST_TMPDIR/flybin:$BATS_TEST_TMPDIR/stubbin:$PATH" \
    CTF_FLY_DEPLOY="$BATS_TEST_TMPDIR/deploy-stub" bash "$SCRIPT" wizard --dry-run
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF 'Optional  Deploy to fly.io'
  echo "$output" | grep -qF "DRY-RUN: would ask 'Deploy to fly.io now?'"
  echo "$output" | grep -qF 'EVENT_URL in .env.fly (never in .env)'
  [ ! -f .env.fly ]
  # Not even the "is flyctl usable" probe: --dry-run narrates this step
  # without calling flyctl, docker or gh at all (AGENTS.md).
  [ ! -f "$BATS_TEST_TMPDIR/deploy.calls" ]
  [ ! -f "$BATS_TEST_TMPDIR/fly.calls" ]
}

@test "the fly.io offer comes LAST, after the 9/9 verify step" {
  _stub_prereqs
  _fly_stubs
  # It is a second deployment of an event the nine steps have already
  # configured, not a tenth thing to do before the box works — so the nine
  # keep their numbering and this follows them.
  run env PATH="$BATS_TEST_TMPDIR/flybin:$BATS_TEST_TMPDIR/stubbin:$PATH" \
    CTF_FLY_DEPLOY="$BATS_TEST_TMPDIR/deploy-stub" bash "$SCRIPT" wizard --dry-run
  [ "$status" -eq 0 ]
  verify_at="$(echo "$output" | grep -n '9/9  Verify' | head -1 | cut -d: -f1)"
  fly_at="$(echo "$output" | grep -n 'Optional  Deploy to fly.io' | head -1 | cut -d: -f1)"
  [ -n "$verify_at" ] && [ -n "$fly_at" ]
  [ "$verify_at" -lt "$fly_at" ]
}

# --- #465: forks private until launch; `ctf-setup.sh launch` -----------------
#
# A stateful gh stub: fork visibility lives in state/vis_<repo> (default
# public), an attached fork is marked by state/attached_<repo>, every call is
# logged to state/gh.log. The box is a stubbed curl answering /health/deep
# from state/launched (true|false; absent = unreachable).
vis_env() {
  printf 'GITHUB_ORG=test-event-org\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=ghcr.io/fixture/score:latest\nEVENT_URL=https://box.example\n' > .env
  mkdir -p stubs state
  cat > stubs/gh <<'GH'
#!/usr/bin/env bash
S="$BATS_TEST_TMPDIR/state"
echo "$*" >> "$S/gh.log"
[ -f "$S/gh-broken" ] && exit 1
repo="$(printf '%s' "$*" | sed -n 's|.*repos/test-event-org/\([^ /?]*\).*|\1|p')"
case "$*" in
  *"-X PATCH"*visibility=*) [ -f "$S/patch-fails" ] && exit 1; cat "$S/launched" 2>/dev/null >> "$S/patch_saw_launched" || echo none >> "$S/patch_saw_launched"; printf '%s' "$*" | sed 's/.*visibility=//' > "$S/vis_$repo"; exit 0 ;;
  *"-X PUT"*"branches/ctf/protection"*) [ -f "$S/protect-fails" ] && { echo '{"message":"Validation Failed"}' >&2; exit 1; }; echo applied > "$S/prot_$repo"; exit 0 ;;
  *"branches/ctf/protection"*)
    [ -f "$S/prot_$repo" ] || exit 1
    # Replay a recorded protection payload through the script's own --jq
    # filter (gh's --jq is jq): the verified object shape by default, the
    # force-push-enabled shape under prot-bad_<repo>. A canned `true`/`false`
    # verdict would miss the payload shape the filter actually has to read.
    filter=""; prev=""
    for a in "$@"; do [ "$prev" = "--jq" ] && filter="$a"; prev="$a"; done
    if [ -f "$S/prot-bad_$repo" ]; then
      printf '%s' '{"required_pull_request_reviews":{"required_approving_review_count":1},"allow_force_pushes":{"enabled":true},"allow_deletions":{"enabled":false}}' | jq -r "$filter"
    else
      printf '%s' '{"required_pull_request_reviews":{"required_approving_review_count":1},"allow_force_pushes":{"enabled":false},"allow_deletions":{"enabled":false}}' | jq -r "$filter"
    fi
    exit 0 ;;
  *packages/container/score*) cat "$S/package" 2>/dev/null || echo private ;;
  *actions/workflows/ctf-score.yml/runs*) if [ -f "$S/refused_$repo" ]; then echo 101; elif [ -f "$S/runs-broken_$repo" ]; then exit 1; fi ;;
  *actions/runs/101/jobs*) echo failure ;;
  *".forks_count"*) cat "$S/forks_$repo" 2>/dev/null || echo 0 ;;
  *".fork"*) if [ -f "$S/attached_$repo" ]; then echo true; else echo false; fi ;;
  *".visibility"*) cat "$S/vis_$repo" 2>/dev/null || echo public ;;
  *) exit 1 ;;
esac
GH
  cat > stubs/curl <<'CURL'
#!/usr/bin/env bash
S="$BATS_TEST_TMPDIR/state"
echo "curl $*" >> "$S/curl.log"
# state/launch_on_call_N: report launched from the Nth call on (a Launch press mid-wait).
n="$(wc -l < "$S/curl.log" | tr -d ' ')"
for f in "$S"/launch_on_call_*; do
  [ -e "$f" ] || continue
  if [ "$n" -ge "${f##*_}" ]; then echo true > "$S/launched"; fi
done
[ -f "$S/launched" ] || exit 7
printf '{"status":"ok","launched":%s}' "$(cat "$S/launched")"
CURL
  cat > stubs/docker <<'DOCKER'
#!/usr/bin/env bash
echo "docker $*" >> "$BATS_TEST_TMPDIR/state/docker.log"
exit 1
DOCKER
  chmod +x stubs/gh stubs/curl stubs/docker
}
run_vis() {
  run env BATS_TEST_TMPDIR="$BATS_TEST_TMPDIR" PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 \
    LAUNCH_POLL_SECS=0 LAUNCH_WAIT_SECS=0 bash "$SCRIPT" "$@" < /dev/null
}
patched() {
  if [ -f state/gh.log ]; then grep -c -- "-X PATCH" state/gh.log || true; else echo 0; fi
}

@test "private sets each detached fork private before launch, and names an attached one it skipped" {
  vis_env
  echo false > state/launched
  touch state/attached_WebGoat
  run_vis private
  [ "$(cat state/vis_DVWA)" = private ]
  [ ! -f state/vis_WebGoat ]
  printf '%s' "$output" | grep -qF -- 'WebGoat is still in its fork network'
  [ "$status" -eq 0 ]
}

@test "private makes no call for a fork that is already private" {
  vis_env
  echo false > state/launched
  for r in juice-shop WebGoat DVWA VAmPI SecurityShepherd VulnerableApp; do echo private > "state/vis_$r"; done
  run_vis private
  [ "$status" -eq 0 ]
  [ "$(patched)" -eq 0 ]
}

@test "private never hides the forks of a launched event" {
  vis_env
  echo true > state/launched
  run_vis private
  printf '%s' "$output" | grep -qF -- 'the event is launched — its forks stay public'
  [ "$(patched)" -eq 0 ]
}

@test "private changes nothing when it cannot confirm the event is not launched" {
  vis_env
  run_vis private
  printf '%s' "$output" | grep -qF -- 'could not confirm'
  [ "$(patched)" -eq 0 ]
}

@test "org --dry-run plans the private step and makes no calls" {
  vis_env
  run_vis org --dry-run
  printf '%s' "$output" | grep -qF -- 'DRY-RUN: gh api -X PATCH repos/test-event-org/DVWA -f visibility=private'
  [ ! -f state/gh.log ]
  [ ! -f state/curl.log ]
  [ ! -f state/docker.log ]
}

@test "launch refuses before any change while a fork is attached" {
  vis_env
  echo false > state/launched
  touch state/attached_DVWA
  run_vis launch
  printf '%s' "$output" | grep -qF -- 'DVWA'
  [ "$(patched)" -eq 0 ]
  [ ! -f state/curl.log ]
  [ "$status" -ne 0 ]
}

@test "launch refuses when the scorer package is not private" {
  vis_env
  echo public > state/package
  run_vis launch
  printf '%s' "$output" | grep -qF -- 'scorer package'
  [ "$(patched)" -eq 0 ]
  [ "$status" -ne 0 ]
}

@test "launch fails closed when gh cannot answer" {
  vis_env
  touch state/gh-broken
  run_vis launch
  [ "$(patched)" -eq 0 ]
  [ "$status" -ne 0 ]
}

@test "launch flips every fork public, waits for Launch, and reports it" {
  need_jq
  vis_env
  echo true > state/launched
  for r in juice-shop WebGoat DVWA VAmPI SecurityShepherd VulnerableApp; do echo private > "state/vis_$r"; done
  run_vis launch
  [ "$(cat state/vis_DVWA)" = public ]
  [ "$(cat state/vis_VulnerableApp)" = public ]
  printf '%s' "$output" | grep -qF -- 'https://box.example'
  printf '%s' "$output" | grep -qF -- 'launched'
  [ "$status" -eq 0 ]
}

@test "a re-run of launch is a no-op" {
  need_jq
  vis_env
  echo true > state/launched
  run_vis launch
  [ "$status" -eq 0 ]
  [ "$(patched)" -eq 0 ]
}

@test "launch reports the exact state when a flip fails partway, and a re-run completes it" {
  need_jq
  vis_env
  echo true > state/launched
  for r in juice-shop WebGoat DVWA VAmPI SecurityShepherd VulnerableApp; do echo private > "state/vis_$r"; done
  touch state/patch-fails
  run_vis launch
  printf '%s' "$output" | grep -qF -- 're-run'
  [ "$status" -ne 0 ]
  rm state/patch-fails
  run_vis launch
  [ "$(cat state/vis_VulnerableApp)" = public ]
  [ "$status" -eq 0 ]
}

@test "launch waits for the Launch press and says so when it does not come" {
  vis_env
  echo false > state/launched
  run_vis launch
  printf '%s' "$output" | grep -qF -- 'press Launch in /admin'
  [ "$status" -ne 0 ]
}

@test "launch --dry-run narrates every action and makes zero gh, docker or box calls" {
  vis_env
  run_vis launch --dry-run
  printf '%s' "$output" | grep -qF -- 'DRY-RUN: gh api -X PATCH repos/test-event-org/DVWA -f visibility=public'
  printf '%s' "$output" | grep -qF -- 'DRY-RUN: would wait for'
  # #601: the launch-time protection application is narrated too, with no call.
  printf '%s' "$output" | grep -qF -- 'DRY-RUN: PUT branch protection on test-event-org/DVWA:ctf once public'
  [ ! -f state/gh.log ]
  [ ! -f state/curl.log ]
  [ ! -f state/docker.log ]
}

@test "launch on an event without Secure Development points at the Launch button" {
  vis_env
  printf 'GITHUB_ORG=\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=\nEVENT_URL=https://box.example\n' > .env
  run_vis launch
  printf '%s' "$output" | grep -qF -- 'press Launch in /admin'
  [ ! -f state/gh.log ]
  [ "$status" -eq 0 ]
}

@test "doctor warns about a public fork before launch" {
  vis_env
  echo false > state/launched
  run_vis doctor
  printf '%s' "$output" | grep -qF -- 'DVWA is public before launch'
}

@test "doctor warns about a private fork after launch" {
  vis_env
  echo true > state/launched
  echo private > state/vis_DVWA
  run_vis doctor
  printf '%s' "$output" | grep -qF -- 'DVWA is still private after launch'
}

@test "private exits non-zero when GitHub cannot answer the detach check" {
  vis_env
  echo false > state/launched
  touch state/gh-broken
  run_vis private
  [ "$(patched)" -eq 0 ]
  [ "$status" -ne 0 ]
}

@test "private never hides a fork that contestants have already forked" {
  vis_env
  echo false > state/launched
  echo 3 > state/forks_DVWA
  run_vis private
  printf '%s' "$output" | grep -qF -- 'DVWA already has 3 forks'
  [ ! -f state/vis_DVWA ]
}

@test "launch refuses a fork that was refused the scorer image, before any change" {
  vis_env
  echo true > state/launched
  touch state/refused_DVWA
  run_vis launch
  printf '%s' "$output" | grep -qF -- 'DVWA was refused the scorer image'
  [ "$(patched)" -eq 0 ]
  [ "$status" -ne 0 ]
}

@test "launch refuses a non-integer wait setting before any fork is touched" {
  vis_env
  echo true > state/launched
  for r in juice-shop WebGoat DVWA VAmPI SecurityShepherd VulnerableApp; do echo private > "state/vis_$r"; done
  run env BATS_TEST_TMPDIR="$BATS_TEST_TMPDIR" PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 \
    LAUNCH_WAIT_SECS=30m bash "$SCRIPT" launch < /dev/null
  printf '%s' "$output" | grep -qF -- 'LAUNCH_WAIT_SECS'
  [ "$(patched)" -eq 0 ]
  [ "$status" -ne 0 ]
}

@test "launch sees a Launch press that lands while it waits" {
  vis_env
  echo false > state/launched
  touch state/launch_on_call_3
  run env BATS_TEST_TMPDIR="$BATS_TEST_TMPDIR" PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 \
    LAUNCH_WAIT_SECS=5 LAUNCH_POLL_SECS=1 bash "$SCRIPT" launch < /dev/null
  printf '%s' "$output" | grep -qF -- 'launched ✓'
  [ "$status" -eq 0 ]
}

@test "launch with a zero poll interval still ends its wait" {
  vis_env
  echo false > state/launched
  run env BATS_TEST_TMPDIR="$BATS_TEST_TMPDIR" PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 \
    LAUNCH_WAIT_SECS=2 LAUNCH_POLL_SECS=0 bash "$SCRIPT" launch < /dev/null
  printf '%s' "$output" | grep -qF -- 'not launched yet'
  [ "$status" -ne 0 ]
}

@test "a flip that fails partway names the forks it already made public" {
  vis_env
  echo true > state/launched
  for r in juice-shop WebGoat DVWA VAmPI SecurityShepherd VulnerableApp; do echo private > "state/vis_$r"; done
  # Fail only the third fork (VulnerableApp, in targets.tsv order).
  sed -i.bak 's|\[ -f "\$S/patch-fails" \] \&\& exit 1;|[ "$repo" = VulnerableApp ] \&\& exit 1;|' stubs/gh
  run_vis launch
  printf '%s' "$output" | grep -qF -- 'Made public so far: juice-shop WebGoat. The box was not touched.'
  [ "$status" -ne 0 ]
}

@test "doctor names a fork whose visibility it could not read" {
  vis_env
  echo false > state/launched
  sed -i.bak 's|  \*".visibility"\*) cat|  *".visibility"*) [ "$repo" = DVWA ] \&\& exit 1; cat|' stubs/gh
  run_vis doctor
  printf '%s' "$output" | grep -qF -- "could not read DVWA's visibility"
}

# Review (#477): the forks are the event's content — the ctf branch, the
# workflow, the PR template — so opening them before the box is launched
# hands everyone a head start for as long as the organizer takes to press
# Launch. launch waits for the press first, and opens them after.
@test "launch keeps every fork private until the box reports launched" {
  vis_env
  echo false > state/launched
  for r in juice-shop WebGoat DVWA VAmPI SecurityShepherd VulnerableApp; do echo private > "state/vis_$r"; done
  run_vis launch
  [ "$(patched)" -eq 0 ]
  [ "$(cat state/vis_DVWA)" = private ]
  printf '%s' "$output" | grep -qF -- 'every fork is still private'
  [ "$status" -ne 0 ]
}

@test "launch opens the forks only once it has seen the Launch press" {
  vis_env
  echo false > state/launched
  for r in juice-shop WebGoat DVWA VAmPI SecurityShepherd VulnerableApp; do echo private > "state/vis_$r"; done
  touch state/launch_on_call_3
  run env BATS_TEST_TMPDIR="$BATS_TEST_TMPDIR" PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 \
    LAUNCH_WAIT_SECS=5 LAUNCH_POLL_SECS=1 bash "$SCRIPT" launch < /dev/null
  [ "$status" -eq 0 ]
  [ "$(cat state/vis_VulnerableApp)" = public ]
  # Every flip happened while the box already reported launched.
  [ "$(sort -u state/patch_saw_launched)" = true ]
}

@test "launch refuses without an EVENT_URL, before any change" {
  vis_env
  sed -i.bak '/^EVENT_URL=/d' .env
  for r in juice-shop WebGoat DVWA VAmPI SecurityShepherd VulnerableApp; do echo private > "state/vis_$r"; done
  run_vis launch
  printf '%s' "$output" | grep -qF -- 'EVENT_URL'
  [ "$(patched)" -eq 0 ]
  [ "$status" -ne 0 ]
}

@test "launch fails closed when GitHub cannot answer the scorer-image check" {
  vis_env
  echo true > state/launched
  touch state/runs-broken_DVWA
  run_vis launch
  printf '%s' "$output" | grep -qF -- "could not read DVWA's scoring runs"
  [ "$(patched)" -eq 0 ]
  [ "$status" -ne 0 ]
}


# --- #496: setup hygiene before launch day ------------------------------------

# S11: the newest run's jobs could not be read, and an OLDER run had pulled
# the image. The newer run may have been a refusal (a re-mirrored package
# drops its grants), so the older success proves nothing now: fail closed.
@test "doctor does not call a grant verified when a newer run could not be read (#496 S11)" {
  mkdir -p stubs
  cat > stubs/gh <<'EOF2'
#!/usr/bin/env bash
case "$*" in
  *"DVWA/actions/workflows/ctf-score.yml/runs"*) printf '102\n101\n' ;;
  *"DVWA/actions/runs/102/jobs"*) exit 1 ;;
  *"DVWA/actions/runs/101/jobs"*) echo success ;;
  *"packages/container/score"*) echo private ;;
  *) exit 1 ;;
esac
EOF2
  chmod +x stubs/gh
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor
  printf '%s' "$output" | grep -qE '^  dvwa +❌ unreadable'
  [ -z "$(printf '%s' "$output" | grep -E '^  dvwa +✅ granted')" ]
}

# M18: a public fork that contestants already forked is one `private` skips on
# purpose, so doctor must not send the organizer to run it.
@test "doctor does not advise 'private' for a public fork contestants already forked (#496 M18)" {
  vis_env
  echo false > state/launched
  echo 1 > state/forks_DVWA
  run_vis doctor
  printf '%s' "$output" | grep -qF -- 'DVWA is public before launch and already has 1 fork'
  [ -z "$(printf '%s' "$output" | grep -F -- "DVWA is public before launch — contestants can see its ctf branch; detach it and run 'ctf-setup.sh private'")" ]
}

@test "private names one fork in the singular (#496 M18)" {
  vis_env
  echo false > state/launched
  echo 1 > state/forks_DVWA
  run_vis private
  printf '%s' "$output" | grep -qF -- 'DVWA already has 1 fork —'
}

# M20: AGENTS.md — `--dry-run` makes zero gh calls. doctor's org, matrix,
# visibility, package and grant reads all ran under it.
@test "doctor --dry-run makes no gh call at all (#496 M20)" {
  printf 'GITHUB_ORG=test-event-org\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=ghcr.io/fixture/score:latest\nGITHUB_APP_ID=42\nEVENT_URL=https://box.example\n' > .env
  mkdir -p "$BATS_TEST_TMPDIR/stubbin"
  printf '#!/usr/bin/env bash\necho "gh $*" >> "%s/gh.calls"\nexit 1\n' "$BATS_TEST_TMPDIR" > "$BATS_TEST_TMPDIR/stubbin/gh"
  chmod +x "$BATS_TEST_TMPDIR/stubbin/gh"
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor --dry-run
  printf '%s' "$output" | grep -qF -- "DRY-RUN: would check"
  [ ! -s "$BATS_TEST_TMPDIR/gh.calls" ]
}

@test "doctor accepts Redis schema version 2 without scanning fingerprints" {
  _redis_doctor_env
  _stub_redis_docker

  run env PATH="$BATS_TEST_TMPDIR/redis-stub:$PATH" \
    REDIS_MARKER=2 NO_COLOR=1 bash "$SCRIPT" doctor

  [ "$status" -eq 0 ]
  printf '%s' "$output" | grep -qF 'Redis schema: version 2'
  grep -qF 'GET ctf:meta:schema-version' "$BATS_TEST_TMPDIR/docker.calls"
  ! grep -qF -- '--scan --pattern' "$BATS_TEST_TMPDIR/docker.calls"
}

@test "doctor refuses an unsupported Redis schema version" {
  _redis_doctor_env
  _stub_redis_docker

  run env PATH="$BATS_TEST_TMPDIR/redis-stub:$PATH" \
    REDIS_MARKER=1 NO_COLOR=1 bash "$SCRIPT" doctor

  [ "$status" -ne 0 ]
  printf '%s' "$output" | grep -qF 'unsupported version 1'
  ! grep -qF -- '--scan --pattern' "$BATS_TEST_TMPDIR/docker.calls"
}

@test "doctor refuses Redis containing recognizable legacy v1 event data" {
  _redis_doctor_env
  _stub_redis_docker

  run env PATH="$BATS_TEST_TMPDIR/redis-stub:$PATH" \
    REDIS_SCAN_KEY=ctf:user:legacy-player NO_COLOR=1 \
    bash "$SCRIPT" doctor

  [ "$status" -ne 0 ]
  printf '%s' "$output" | grep -qF 'recognizable legacy v1 event data'
  grep -qF -- '--scan --pattern ctf:solves:*' "$BATS_TEST_TMPDIR/docker.calls"
}

@test "doctor accepts unmarked Redis with no recognizable legacy data" {
  _redis_doctor_env
  _stub_redis_docker

  run env PATH="$BATS_TEST_TMPDIR/redis-stub:$PATH" NO_COLOR=1 \
    bash "$SCRIPT" doctor

  [ "$status" -eq 0 ]
  printf '%s' "$output" | grep -qF 'no recognizable v1 event data'
  [ "$(grep -cF -- '--scan --pattern' "$BATS_TEST_TMPDIR/docker.calls")" -eq 23 ]
  ! grep -qF 'SET ctf:meta:schema-version' "$BATS_TEST_TMPDIR/docker.calls"
}

@test "doctor fails closed when Redis schema marker cannot be read" {
  _redis_doctor_env
  _stub_redis_docker

  run env PATH="$BATS_TEST_TMPDIR/redis-stub:$PATH" \
    REDIS_FAIL_GET=1 NO_COLOR=1 bash "$SCRIPT" doctor

  [ "$status" -ne 0 ]
  printf '%s' "$output" | grep -qF 'could not read the schema marker'
  ! grep -qF -- '--scan --pattern' "$BATS_TEST_TMPDIR/docker.calls"
}

@test "doctor fails closed when a Redis fingerprint scan fails" {
  _redis_doctor_env
  _stub_redis_docker

  run env PATH="$BATS_TEST_TMPDIR/redis-stub:$PATH" \
    REDIS_FAIL_SCAN=1 NO_COLOR=1 bash "$SCRIPT" doctor

  [ "$status" -ne 0 ]
  printf '%s' "$output" | grep -qF 'fingerprint scan failed'
  grep -qF -- '--scan --pattern ctf:solves:*' "$BATS_TEST_TMPDIR/docker.calls"
}

@test "doctor refuses Redis compatibility check without a Redis password" {
  _redis_doctor_env
  awk '!/^REDIS_PASSWORD=/' .env > .env.tmp && mv .env.tmp .env
  _stub_redis_docker

  run env PATH="$BATS_TEST_TMPDIR/redis-stub:$PATH" NO_COLOR=1 \
    bash "$SCRIPT" doctor

  [ "$status" -ne 0 ]
  printf '%s' "$output" | grep -qF 'cannot inspect Redis without REDIS_PASSWORD'
  grep -qF "ps --services --status running" "$BATS_TEST_TMPDIR/docker.calls"
  ! grep -qF "GET ctf:meta:schema-version" "$BATS_TEST_TMPDIR/docker.calls"
}

@test "doctor skips Redis compatibility check without local Compose Redis" {
  _redis_doctor_env
  _stub_redis_docker

  run env PATH="$BATS_TEST_TMPDIR/redis-stub:$PATH" \
    REDIS_RUNNING=0 NO_COLOR=1 bash "$SCRIPT" doctor

  [ "$status" -eq 0 ]
  printf '%s' "$output" | grep -qF 'Redis compatibility not checked: no local Compose Redis; the app, scorer and sync refuse v1 data at startup'
  grep -qF "ps --services --status running" "$BATS_TEST_TMPDIR/docker.calls"
  ! grep -qF "GET ctf:meta:schema-version" "$BATS_TEST_TMPDIR/docker.calls"
  ! grep -qF -- "--scan --pattern" "$BATS_TEST_TMPDIR/docker.calls"
}

@test "doctor fails closed when Compose service discovery fails" {
  _redis_doctor_env
  _stub_redis_docker

  run env PATH="$BATS_TEST_TMPDIR/redis-stub:$PATH" \
    REDIS_FAIL_PS=1 NO_COLOR=1 bash "$SCRIPT" doctor

  [ "$status" -ne 0 ]
  printf '%s' "$output" | grep -qF 'could not determine whether the local Compose Redis service is running'
  ! grep -qF "GET ctf:meta:schema-version" "$BATS_TEST_TMPDIR/docker.calls"
}

@test "doctor fails closed when the Redis fingerprint fixture is missing" {
  _redis_doctor_env
  _stub_redis_docker

  local fixture="$BATS_TEST_DIRNAME/../../test/fixtures/v1-fingerprints.json"
  local backup="$BATS_TEST_TMPDIR/v1-fingerprints.json"

  mv "$fixture" "$backup"

  run env PATH="$BATS_TEST_TMPDIR/redis-stub:$PATH" NO_COLOR=1 \
    bash "$SCRIPT" doctor

  mv "$backup" "$fixture"

  [ "$status" -ne 0 ]
  printf '%s' "$output" | grep -qF 'could not load the v1 fingerprint fixture'
  grep -qF "GET ctf:meta:schema-version" "$BATS_TEST_TMPDIR/docker.calls"
  ! grep -qF -- "--scan --pattern" "$BATS_TEST_TMPDIR/docker.calls"
}
@test "doctor --dry-run does not invoke Docker for Redis compatibility" {
  printf 'GITHUB_ORG=test-event-org\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=ghcr.io/fixture/score:latest\nREDIS_PASSWORD=test-password\nGITHUB_APP_ID=42\nEVENT_URL=https://box.example\n' > .env
  mkdir -p "$BATS_TEST_TMPDIR/stubbin"
  printf '#!/usr/bin/env bash\necho "docker $*" >> "%s/docker.calls"\nexit 1\n' "$BATS_TEST_TMPDIR" > "$BATS_TEST_TMPDIR/stubbin/docker"
  chmod +x "$BATS_TEST_TMPDIR/stubbin/docker"

  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" NO_COLOR=1 bash "$SCRIPT" doctor --dry-run

  [ "$status" -eq 0 ]
  printf '%s' "$output" | grep -qF 'DRY-RUN: would inspect Redis schema compatibility'
  [ ! -s "$BATS_TEST_TMPDIR/docker.calls" ]
}

# CLI review of #536: an unreadable fork count must not become advice. It is
# neither "no forks" (run private) nor "has forks" (leave it) — say it is unread.
@test "doctor gives no 'private' advice when a public fork's fork count cannot be read (#496 M18)" {
  vis_env
  echo false > state/launched
  echo garbage > state/forks_DVWA
  run_vis doctor
  printf '%s' "$output" | grep -qF -- "could not read DVWA's fork count"
  [ -z "$(printf '%s' "$output" | grep -F -- "DVWA is public before launch — contestants can see its ctf branch; detach it and run")" ]
}

# #536 review: a GITHUB_APP_ID that is not a number is a configuration error,
# found before any call — dry-run or not.
@test "doctor refuses a GITHUB_APP_ID that is not a positive number (#496)" {
  for bad in abc 0 -3 "4 2"; do
    printf 'GITHUB_ORG=test-event-org\nADMIN_CLAIM_CODE_HASH=3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9\nSCORE_IMAGE=ghcr.io/fixture/score:latest\nGITHUB_APP_ID=%s\n' "$bad" > .env
    run env NO_COLOR=1 bash "$SCRIPT" doctor --dry-run
    printf '%s' "$output" | grep -qF -- "GITHUB_APP_ID must be a positive number" || { echo "not refused: '$bad'"; return 1; }
    [ "$status" -ne 0 ] || { echo "exit 0 for '$bad'"; return 1; }
  done
  [ -z "$(printf '%s' "$output" | grep -F 'would check whether the sync App')" ]
}

# --- #504 M16: cmd_doctor / cmd_wizard are drivers over per-check helpers ---

# Body line count of `name()`: from its `name() {` definition line to the
# closing `}` at column 0 (no function in this file is nested in another).
# Prints empty when the definition is not found, so a caller can say so.
_fn_body_lines() {
  awk -v fn="$1" '
    $0 == fn "() {" { found = 1; inside = 1; n = 0; next }
    inside && $0 == "}" { print n; exit }
    inside { n++ }
    END { if (!found) print "" }
  ' "$SCRIPT"
}

@test "cmd_doctor is a short driver over doctor_check_* helpers (#504 M16)" {
  local lines helpers calls
  lines="$(_fn_body_lines cmd_doctor)"
  if [ -z "$lines" ]; then
    echo "cmd_doctor() { definition (or its closing }) not found in $SCRIPT"
    return 1
  fi
  if [ "$lines" -ge 150 ]; then
    echo "cmd_doctor is $lines lines — want < 150; extract each check into its own doctor_check_* helper"
    return 1
  fi
  helpers="$(awk '/^doctor_check_[a-z_]*\(\) \{/ { n++ } END { print n + 0 }' "$SCRIPT")"
  if [ "$helpers" -lt 6 ]; then
    echo "only $helpers doctor_check_* helpers are defined in $SCRIPT — want >= 6"
    return 1
  fi
  calls="$(awk '/^cmd_doctor\(\) \{/,/^}/ { if (index($0, "doctor_check_")) n++ } END { print n + 0 }' "$SCRIPT")"
  [ "$calls" -ge 6 ] || { echo "cmd_doctor calls doctor_check_* only $calls time(s) — want >= 6"; return 1; }
}

@test "cmd_wizard is a short driver over wiz_* step helpers (#504 M16)" {
  local lines helpers calls
  lines="$(_fn_body_lines cmd_wizard)"
  if [ -z "$lines" ]; then
    echo "cmd_wizard() { definition (or its closing }) not found in $SCRIPT"
    return 1
  fi
  if [ "$lines" -ge 150 ]; then
    echo "cmd_wizard is $lines lines — want < 150; extract each step into its own wiz_* helper"
    return 1
  fi
  helpers="$(awk '/^wiz_[a-z_]*\(\) \{/ { n++ } END { print n + 0 }' "$SCRIPT")"
  if [ "$helpers" -lt 10 ]; then
    echo "only $helpers wiz_* helpers are defined in $SCRIPT — want >= 10"
    return 1
  fi
  # Distinct wiz_* calls in the driver, minus the primitives every step body
  # (not the driver) uses: wiz_step, wiz_banner, wiz_ask.
  calls="$(sed -n '/^cmd_wizard() {/,/^}/p' "$SCRIPT" | awk '{
      s = $0
      while (match(s, /wiz_[a-z_]+/)) {
        t = substr(s, RSTART, RLENGTH)
        if (t != "wiz_step" && t != "wiz_banner" && t != "wiz_ask") seen[t] = 1
        s = substr(s, RSTART + RLENGTH)
      }
    } END { n = 0; for (k in seen) n++; print n }')"
  [ "$calls" -ge 8 ] || { echo "cmd_wizard calls only $calls distinct wiz_* step helpers — want >= 8"; return 1; }
}

# --- #601: ctf protection deferred on a free-plan private repo ----------------
#
# GitHub's free plan refuses branch protection on private repositories, which
# is exactly the state every fork is in between `org` and `launch` (#465).
# `org` must record that specific refusal as PENDING until launch — continue
# every remaining step and repo, never report it completed — while any OTHER
# protection error still fails, including the same refusal on a fork that is
# not confirmed private. `launch` applies the same protection as each fork
# goes public and verifies it (1 approving review, force-push and deletion
# disabled) before reporting success; `doctor` shows it pending only while
# the box reports not-launched, and fails on a miss otherwise.

# The --jq filter check_step protect passes is gh's own jq, so a test that
# wants to exercise it needs a real jq. A machine without one sees a visible
# skip rather than a silently weakened gate; CI's shell job installs jq and
# sets CTF_SETUP_REQUIRE_JQ=1, which turns that skip into a failure.
need_jq() {
  command -v jq >/dev/null && return 0
  if [ "${CTF_SETUP_REQUIRE_JQ:-}" = "1" ]; then
    echo "FAIL: jq is not installed, and CTF_SETUP_REQUIRE_JQ=1 forbids skipping the protection --jq filter tests" >&2
    return 1
  fi
  skip "jq not installed — the protection --jq filter tests need a real jq (CI sets CTF_SETUP_REQUIRE_JQ=1, where this is a failure)"
}

# A recorded GitHub protection payload in the shape the API actually returns
# (allow_force_pushes/allow_deletions are objects with .enabled, never
# booleans) — the three verdicts a payload can carry for `check_step protect`.
PROT_OK_PAYLOAD='{"required_pull_request_reviews":{"required_approving_review_count":1},"allow_force_pushes":{"enabled":false},"allow_deletions":{"enabled":false}}'
PROT_FORCEPUSH_PAYLOAD='{"required_pull_request_reviews":{"required_approving_review_count":1},"allow_force_pushes":{"enabled":true},"allow_deletions":{"enabled":false}}'
PROT_MISSING_PAYLOAD='{"url":"https://api.github.com/repos/o/r/branches/ctf/protection"}'

# A full-`org` gh stub: every call succeeds with empty output, EXCEPT the
# branch-protection PUT, which replays GitHub's answer in gh's own stderr
# shape — HTTP 403 + the complete free-plan refusal message by default — and
# fails; and the visibility read, which answers $2 (private by default), the
# confirmation apply_protect requires before it may defer. docker reports
# amd64 and succeeds, so the mirror and privatize steps complete and the run
# reaches the pending summary.
org_protect_stub() {  # $1 = PUT stderr (optional), $2 = fork visibility (optional; "" = unreadable)
  mkdir -p stubs
  local refusal="${1:-gh: HTTP 403: Upgrade to GitHub Pro or make this repository public to enable this feature. (https://api.github.com/repos/test-event-org/DVWA/branches/ctf/protection)}"
  # ${2-private}, not ${2:-private}: an EXPLICITLY empty second argument is
  # the "GitHub did not answer" case the fail-closed test needs.
  local vis="${2-private}"
  cat > stubs/gh <<EOF
#!/usr/bin/env bash
case "\$*" in
  *"-X PUT"*"branches/ctf/protection"*)
    printf '%s\n' "$refusal" >&2
    exit 1 ;;
  *".visibility"*) echo "$vis" ;;
  *) exit 0 ;;
esac
EOF
  cat > stubs/docker <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *"image inspect"*) echo amd64 ;;
  *) exit 0 ;;
esac
EOF
  chmod +x stubs/gh stubs/docker
}

@test "org defers ctf protection on the free-plan refusal, continues, and reports it pending (#601)" {
  org_protect_stub
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" org
  [ "$status" -eq 0 ]
  # Deferred per target, and every target's fork named in the pending summary.
  [ "$(printf '%s' "$output" | grep -cF '⏳ protect (')" -eq 6 ]
  for r in DVWA VAmPI juice-shop WebGoat VulnerableApp SecurityShepherd; do
    printf '%s' "$output" | grep -qF -- "test-event-org/$r:ctf" \
      || { echo "missing from the pending summary: $r"; return 1; }
  done
  printf '%s' "$output" | grep -qF -- 'branch protection PENDING until launch'
  # Never reported as completed.
  [ -z "$(printf '%s' "$output" | grep -F '✓ protect')" ]
  # …and it did not stop the run: later steps, later repos, the image mirror
  # and the privatize sweep all ran.
  printf '%s' "$output" | grep -qF -- 'workflow (vampi)'
  printf '%s' "$output" | grep -qF -- '== mirroring scorer image'
  printf '%s' "$output" | grep -qF -- '== keep forks private until launch'
}

@test "org fails normally on a protection error that is not the plan refusal (#601)" {
  org_protect_stub "gh: HTTP 422: Validation Failed (https://api.github.com/repos/test-event-org/DVWA/branches/ctf/protection)"
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" org
  [ "$status" -ne 0 ]
  printf '%s' "$output" | grep -qF -- 'Validation Failed'
  # Not a deferral, and nothing past the failure ran.
  [ -z "$(printf '%s' "$output" | grep -F 'PENDING until launch')" ]
  [ -z "$(printf '%s' "$output" | grep -F '== mirroring scorer image')" ]
}

@test "org defers only the COMPLETE refusal on HTTP 403 — a partial phrase or a bare 403 fails (#601)" {
  # The complete observed message, without the 403 that names this endpoint's
  # refusal kind: not the deferral.
  org_protect_stub "gh: HTTP 422: Upgrade to GitHub Pro or make this repository public to enable this feature. (https://api.github.com/repos/test-event-org/DVWA/branches/ctf/protection)"
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" org
  [ "$status" -ne 0 ]
  # A 403 that does not carry the complete refusal: also not the deferral.
  org_protect_stub "gh: HTTP 403: Resource not accessible by integration (https://api.github.com/repos/test-event-org/DVWA/branches/ctf/protection)"
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" org
  [ "$status" -ne 0 ]
  [ -z "$(printf '%s' "$output" | grep -F 'PENDING until launch')" ]
}

@test "org fails closed on the plan refusal when the fork is not confirmed private (#601)" {
  # The refusal says free-plan-private, but the fork reads back PUBLIC:
  # the confirmation is missing, so this is a failure, not a deferral.
  org_protect_stub "" public
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" org
  [ "$status" -ne 0 ]
  printf '%s' "$output" | grep -qF -- 'Upgrade to GitHub Pro'
  # And a visibility GitHub did not answer is not `private` either.
  org_protect_stub "" ""
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" org
  [ "$status" -ne 0 ]
  [ -z "$(printf '%s' "$output" | grep -F 'PENDING until launch')" ]
}

@test "org leaves an already-verified ctf protection alone, with no pending marker (#601)" {
  need_jq
  mkdir -p stubs
  cat > stubs/gh <<EOF
#!/usr/bin/env bash
echo "\$*" >> "$BATS_TEST_TMPDIR/gh.log"
case "\$*" in
  *"-X PUT"*"branches/ctf/protection"*) exit 0 ;;
  *branches/ctf/protection*)
    # The verified payload, run through the script's OWN --jq filter — the
    # skip org's idempotency check is allowed to make must survive GitHub's
    # real payload shape, not a canned true.
    filter=""; prev=""
    for a in "\$@"; do [ "\$prev" = "--jq" ] && filter="\$a"; prev="\$a"; done
    printf '%s' '$PROT_OK_PAYLOAD' | jq -r "\$filter" ;;
  *) exit 0 ;;
esac
EOF
  cat > stubs/docker <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *"image inspect"*) echo amd64 ;;
  *) exit 0 ;;
esac
EOF
  chmod +x stubs/gh stubs/docker
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" org
  [ "$status" -eq 0 ]
  printf '%s' "$output" | grep -qF -- 'protect (juice-shop): already done'
  [ -z "$(printf '%s' "$output" | grep -F 'PENDING until launch')" ]
  # The decisive check, last: no protection PUT was ever issued.
  [ -z "$(grep -F 'PUT' "$BATS_TEST_TMPDIR/gh.log" | grep -F 'branches/ctf/protection')" ]
}

@test "check_step protect runs its real --jq filter against GitHub's recorded payloads (#601)" {
  need_jq
  mkdir -p "$BATS_TEST_TMPDIR/protstubs"
  # The stub replays a RECORDED protection payload through the --jq filter
  # the script itself passes — gh's --jq IS jq, so this exercises the actual
  # filter against the actual payload shape, not a canned verdict. The filter
  # erroring (a boolean where an object belongs) reads as unsatisfied, as it
  # does under gh.
  cat > "$BATS_TEST_TMPDIR/protstubs/gh" <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *branches/ctf/protection*)
    filter=""; prev=""
    for a in "$@"; do [ "$prev" = "--jq" ] && filter="$a"; prev="$a"; done
    printf '%s' "$PROT_PAYLOAD" | jq -r "$filter"
    ;;
  *) exit 1 ;;
esac
EOF
  chmod +x "$BATS_TEST_TMPDIR/protstubs/gh"
  # Run the script's real `check_step protect` under the payload stub: the
  # filter must accept or reject $1 exactly as it would GitHub's reply.
  protect_verdict() {
    env PROT_PAYLOAD="$1" PATH="$BATS_TEST_TMPDIR/protstubs:$PATH" \
      bash -c 'CMD=__selftest source "$1"; if check_step protect dvwa test-event-org; then echo SATISFIED; else echo NOTSATISFIED; fi' _ "$SCRIPT"
  }
  # 1 review + force-pushes disabled (as {enabled:false}) + deletions
  # disabled -> satisfied.
  run protect_verdict "$PROT_OK_PAYLOAD"
  [ "$status" -eq 0 ]
  echo "$output" | grep -qx SATISFIED
  # Force-pushes enabled in the object shape -> not satisfied.
  run protect_verdict "$PROT_FORCEPUSH_PAYLOAD"
  [ "$status" -eq 0 ]
  echo "$output" | grep -qx NOTSATISFIED
  # Missing fields (no reviews, no allow_* objects) -> not satisfied.
  run protect_verdict "$PROT_MISSING_PAYLOAD"
  [ "$status" -eq 0 ]
  echo "$output" | grep -qx NOTSATISFIED
  # The boolean-shaped payload the old filter accepted: .enabled on a
  # boolean errors the filter, which fails closed.
  run protect_verdict '{"required_pull_request_reviews":{"required_approving_review_count":1},"allow_force_pushes":false,"allow_deletions":false}'
  [ "$status" -eq 0 ]
  echo "$output" | grep -qx NOTSATISFIED
  # An unreadable reply — gh exiting nonzero — stays unsatisfied too. The
  # decisive check, last.
  printf '#!/usr/bin/env bash\nexit 1\n' > "$BATS_TEST_TMPDIR/protstubs/gh"
  chmod +x "$BATS_TEST_TMPDIR/protstubs/gh"
  run env PATH="$BATS_TEST_TMPDIR/protstubs:$PATH" \
    bash -c 'CMD=__selftest source "$1"; if check_step protect dvwa test-event-org; then echo SATISFIED; else echo NOTSATISFIED; fi' _ "$SCRIPT"
  [ "$status" -eq 0 ]
  echo "$output" | grep -qx NOTSATISFIED
}

@test "org --dry-run narrates the deferred protection and makes zero gh calls (#601)" {
  mkdir -p "$BATS_TEST_TMPDIR/stubbin"
  printf '#!/usr/bin/env bash\necho "gh $*" >> "%s/gh.calls"\nexit 1\n' "$BATS_TEST_TMPDIR" > "$BATS_TEST_TMPDIR/stubbin/gh"
  chmod +x "$BATS_TEST_TMPDIR/stubbin/gh"
  run env PATH="$BATS_TEST_TMPDIR/stubbin:$PATH" NO_COLOR=1 bash "$SCRIPT" org --dry-run
  [ "$status" -eq 0 ]
  printf '%s' "$output" | grep -qF -- 'PUT branch protection on test-event-org/DVWA:ctf'
  printf '%s' "$output" | grep -qF -- 'stays pending until launch'
  [ ! -s "$BATS_TEST_TMPDIR/gh.calls" ]
}

@test "launch applies ctf protection as each fork goes public and verifies it (#601)" {
  need_jq
  vis_env
  echo true > state/launched
  for r in juice-shop WebGoat DVWA VAmPI SecurityShepherd VulnerableApp; do echo private > "state/vis_$r"; done
  run_vis launch
  [ "$status" -eq 0 ]
  local missing="" r
  for r in juice-shop WebGoat DVWA VAmPI SecurityShepherd VulnerableApp; do
    [ -f "state/prot_$r" ] || missing="$missing $r"
  done
  [ -z "$missing" ] || { echo "unprotected:$missing"; false; }
  printf '%s' "$output" | grep -qF -- 'ctf branch protection applied and verified on every fork'
  # Applied IMMEDIATELY after each fork goes public: juice-shop's protection
  # PUT is logged before the next fork (webgoat, in targets.tsv order) is
  # even read for its flip.
  local p_js p_wg
  p_js="$(grep -n -F -- '-X PUT repos/test-event-org/juice-shop/branches/ctf/protection' state/gh.log | head -1 | cut -d: -f1)"
  p_wg="$(grep -n -F -- '-X PATCH repos/test-event-org/WebGoat' state/gh.log | head -1 | cut -d: -f1)"
  [ -n "$p_js" ] && [ -n "$p_wg" ] && [ "$p_js" -lt "$p_wg" ]
}

@test "launch stops when ctf protection cannot be applied, and says so (#601)" {
  vis_env
  echo true > state/launched
  for r in juice-shop WebGoat DVWA VAmPI SecurityShepherd VulnerableApp; do echo private > "state/vis_$r"; done
  touch state/protect-fails
  run_vis launch
  [ "$status" -ne 0 ]
  printf '%s' "$output" | grep -qF -- 'could not apply ctf branch protection on juice-shop'
  [ -z "$(printf '%s' "$output" | grep -F 'launched ✓')" ]
}

@test "launch does not report success when protection fails verification (#601)" {
  need_jq
  vis_env
  echo true > state/launched
  for r in juice-shop WebGoat DVWA VAmPI SecurityShepherd VulnerableApp; do echo private > "state/vis_$r"; done
  # The PUT "succeeds" but DVWA's protection still reads back with
  # force-pushes allowed ({ "enabled": true }) — the required payload shape
  # is not in place, so the pre-success verification must refuse.
  touch state/prot-bad_DVWA
  run_vis launch
  [ "$status" -ne 0 ]
  printf '%s' "$output" | grep -qF -- 'DVWA: ctf branch protection is not verified'
  [ -z "$(printf '%s' "$output" | grep -F 'launched ✓')" ]
}

@test "doctor reports ctf protection as pending on a private fork before launch (#601)" {
  need_jq
  vis_env
  echo false > state/launched
  echo private > state/vis_DVWA
  run_vis doctor
  printf '%s' "$output" | grep -qF -- '⏳ = branch protection pending until launch'
  local cell
  cell="$(echo "$output" | awk '/^dvwa/{print $5}')"
  echo "dvwa prot cell: $cell"
  [ "$cell" = "⏳" ]
}

@test "doctor clears the pending marker only once ctf protection is verified (#601)" {
  need_jq
  vis_env
  echo false > state/launched
  echo private > state/vis_DVWA
  touch state/prot_DVWA
  run_vis doctor
  local cell
  cell="$(echo "$output" | awk '/^dvwa/{print $5}')"
  echo "dvwa prot cell: $cell"
  [ "$cell" = "✅" ]
}

@test "doctor fails on missing protection once the box reports launched — never pending (#601)" {
  need_jq
  vis_env
  echo true > state/launched
  echo private > state/vis_DVWA
  # Launched: the free-plan deferral is over — a missing protection is a
  # real miss, cell ❌, and doctor's exit code carries it.
  run_vis doctor
  local cell
  cell="$(echo "$output" | awk '/^dvwa/{print $5}')"
  echo "dvwa prot cell: $cell"
  [ "$cell" = "❌" ]
  [ "$status" -ne 0 ]
}

@test "doctor fails on missing protection when the launch state is unknown (#601)" {
  need_jq
  vis_env
  # No state/launched: curl exits 7 and the box's launch state is unknown —
  # which the box never answered, so it cannot earn the pending deferral.
  echo private > state/vis_DVWA
  run_vis doctor
  local cell
  cell="$(echo "$output" | awk '/^dvwa/{print $5}')"
  echo "dvwa prot cell: $cell"
  [ "$cell" = "❌" ]
  [ "$status" -ne 0 ]
}

# --- the org Actions policy for pull_request_target -------------------------

POLICY_LIST_ONE='{"total_count":1,"policies":[{"id":7,"name":"renamed by hand","enforcement":"active"}]}'
POLICY_LIST_EVALUATE='{"total_count":1,"policies":[{"id":7,"name":"x","enforcement":"evaluate"}]}'
POLICY_LIST_EMPTY='{"total_count":0,"policies":[]}'
POLICY_OK='{"id":7,"enforcement":"active","conditions":{"repository_name":{"include":["~ALL"],"exclude":[]},"workflow_path":{"include":[".github/workflows/ctf-score.yml"],"exclude":[]}},"rules":[{"type":"restrict_action_events","parameters":{"allowed_events":["pull_request_target"]}}]}'

# gh answers the two policy reads from files, through the script's OWN --jq
# filters; a missing file is a failed read. A POST saves its body. Everything
# else succeeds with empty output.
policy_stub() {  # $1 = list, $2 = policy 7, $3 = policy 8 ("" = that read fails)
  mkdir -p stubs
  rm -f list.json one.json two.json post.json gh.calls
  if [ -n "${1:-}" ]; then printf '%s' "$1" > list.json; fi
  if [ -n "${2:-}" ]; then printf '%s' "$2" > one.json; fi
  if [ -n "${3:-}" ]; then printf '%s' "$3" > two.json; fi
  cat > stubs/gh <<EOF
#!/usr/bin/env bash
echo "\$*" >> "$BATS_TEST_TMPDIR/gh.calls"
filter=""; prev=""
for a in "\$@"; do [ "\$prev" = "--jq" ] && filter="\$a"; prev="\$a"; done
answer() {
  [ -f "$BATS_TEST_TMPDIR/\$1" ] || { echo "gh: HTTP 500" >&2; exit 1; }
  jq -r "\$filter" < "$BATS_TEST_TMPDIR/\$1"
}
case "\$*" in
  *"-X POST"*"actions/policies"*) cat > "$BATS_TEST_TMPDIR/post.json" ;;
  *"actions/policies?"*) answer list.json ;;
  *"actions/policies/7"*) answer one.json ;;
  *"actions/policies/8"*) answer two.json ;;
  *) exit 0 ;;
esac
EOF
  cat > stubs/docker <<'EOF'
#!/usr/bin/env bash
case "$*" in
  *"image inspect"*) echo amd64 ;;
  *) exit 0 ;;
esac
EOF
  chmod +x stubs/gh stubs/docker
}

policy_state() {
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" bash -c 'CMD=__selftest source "'"$SCRIPT"'"; actions_policy_state test-event-org'
}

policy_run() {  # $@ = subcommand and flags
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash "$SCRIPT" "$@"
}

# A stubbed box that reports the launch state $1 (true|false).
policy_box() {
  echo 'EVENT_URL=https://ctf.example' >> .env
  printf '#!/usr/bin/env bash\necho %s\n' "'{\"launched\":$1}'" > stubs/curl
  chmod +x stubs/curl
}

@test "org skips the Actions policy when a matching one exists, whatever its name" {
  need_jq
  policy_stub "$POLICY_LIST_ONE" "$POLICY_OK"
  policy_run org
  [ "$status" -eq 0 ]
  printf '%s' "$output" | grep -qF -- 'actions-policy: already done'
  [ -z "$(grep -F -- '-X POST' gh.calls | grep -F 'actions/policies')" ]
}

@test "org creates the Actions policy once when none exists, and the body satisfies the check" {
  need_jq
  policy_stub "$POLICY_LIST_EMPTY"
  policy_run org
  [ "$status" -eq 0 ]
  [ "$(grep -F -- '-X POST' gh.calls | grep -cF 'orgs/test-event-org/actions/policies')" -eq 1 ]
  filter="$(CMD=__selftest bash -c 'source "$0"; printf %s "$ACTIONS_POLICY_JQ"' "$SCRIPT")"
  [ "$(jq -r "$filter" < post.json)" = allows ]
}

@test "actions_policy_state: a policy that does not cover ctf-score.yml everywhere is absent" {
  need_jq
  local edit
  for edit in \
    '.rules = []' \
    '.conditions.workflow_path.include = [".github/workflows/labeler.yml"]' \
    '.conditions.workflow_path.exclude = [".github/workflows/*"]' \
    '.conditions.repository_name.include = ["DVWA"]' \
    '.conditions.repository_name.exclude = ["DVWA"]' \
    'del(.conditions.repository_name)'; do
    policy_stub "$POLICY_LIST_ONE" "$(printf '%s' "$POLICY_OK" | jq -c "$edit")"
    policy_state
    [ "$output" = absent ] || { echo "$edit read as: $output"; return 1; }
  done
  policy_stub "$POLICY_LIST_EVALUATE" "$POLICY_OK"
  policy_state
  [ "$output" = absent ]
}

@test "actions_policy_state: a failed read of the list or of a policy is error, never absent" {
  need_jq
  policy_stub ""
  policy_state
  [ "$output" = error ] || { echo "list failure read as: $output"; return 1; }
  policy_stub "$POLICY_LIST_ONE" ""
  policy_state
  [ "$output" = error ]
}

@test "org stops without creating a policy when the policies cannot be read" {
  policy_stub ""
  policy_run org
  [ "$status" -ne 0 ]
  printf '%s' "$output" | grep -qF -- "could not read test-event-org's Actions policies"
  [ -z "$(grep -F -- '-X POST' gh.calls)" ]
}

@test "org --dry-run and doctor --dry-run make no gh call for the Actions policy" {
  policy_stub ""
  policy_run org --dry-run
  printf '%s' "$output" | grep -qF -- 'create an active Actions policy on test-event-org'
  policy_run doctor --dry-run
  printf '%s' "$output" | grep -qF -- 'would check that an Actions policy on test-event-org'
  [ ! -s gh.calls ]
}

@test "doctor passes the Actions policy check when a matching policy exists" {
  need_jq
  policy_stub "$POLICY_LIST_ONE" "$POLICY_OK"
  policy_run doctor
  printf '%s' "$output" | grep -qF -- '✅ Actions policy allows pull_request_target'
}

@test "doctor: a missing Actions policy before launch is a blocker" {
  need_jq
  policy_stub "$POLICY_LIST_EMPTY"
  policy_box false
  policy_run doctor
  printf '%s' "$output" | grep -qF -- 'BLOCKER: no active Actions policy'
  [ "$status" -ne 0 ]
}

@test "doctor: a missing Actions policy after launch says affected PRs need a new push" {
  need_jq
  policy_stub "$POLICY_LIST_EMPTY"
  policy_box true
  policy_run doctor
  printf '%s' "$output" | grep -qF -- 'have each affected PR push again'
  [ "$status" -ne 0 ]
}

@test "doctor reports unreadable Actions policies as a failure" {
  policy_stub ""
  policy_run doctor
  printf '%s' "$output" | grep -qF -- 'unreadable — GitHub did not answer for the Actions policies'
  [ "$status" -ne 0 ]
}

# Every other check is stubbed to pass, so the exit status is the policy's alone.
@test "doctor's exit status follows the Actions policy check" {
  need_jq
  local only_policy='CMD=__selftest source "$0"
    for f in admin_claim github_org redis_password redis_compatibility launch org_exists \
      matrix fork_visibility package_private sync_app workflow_versions pull_grants; do
      eval "doctor_check_$f() { return 0; }"
    done
    cmd_doctor'
  policy_stub "$POLICY_LIST_ONE" "$POLICY_OK"
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash -c "$only_policy" "$SCRIPT"
  [ "$status" -eq 0 ]
  policy_stub "$POLICY_LIST_EMPTY"
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash -c "$only_policy" "$SCRIPT"
  [ "$status" -eq 1 ]
}

POLICY_LIST_TWO='{"total_count":2,"policies":[{"id":7,"enforcement":"active"},{"id":8,"enforcement":"active"}]}'
POLICY_PUSH_ONLY='{"id":8,"enforcement":"active","conditions":{"repository_name":{"include":["~ALL"],"exclude":[]}},"rules":[{"type":"restrict_action_events","parameters":{"allowed_events":["push"]}}]}'

@test "actions_policy_state: a second policy that restricts events blocks an allowing one" {
  need_jq
  local edit
  for edit in \
    '.' \
    '.conditions.workflow_path = {"include":["~ALL"],"exclude":[]}' \
    '.conditions.workflow_path = {"include":[".github/workflows/*.yml"],"exclude":[]}'; do
    policy_stub "$POLICY_LIST_TWO" "$POLICY_OK" "$(printf '%s' "$POLICY_PUSH_ONLY" | jq -c "$edit")"
    policy_state
    [ "$output" = "blocked 8" ] || { echo "$edit read as: $output"; return 1; }
  done
}

@test "actions_policy_state: a policy that cannot reach ctf-score.yml does not block" {
  need_jq
  local edit
  for edit in \
    '.enforcement = "disabled"' \
    '.rules = [{"type":"require_lockfile"}]' \
    '.conditions.workflow_path = {"include":[".github/workflows/labeler.yml"],"exclude":[]}' \
    '.conditions.workflow_path = {"include":["~ALL"],"exclude":[".github/workflows/ctf-score.yml"]}'; do
    policy_stub "$POLICY_LIST_TWO" "$POLICY_OK" "$(printf '%s' "$POLICY_PUSH_ONLY" | jq -c "$edit")"
    policy_state
    [ "$output" = present ] || { echo "$edit read as: $output"; return 1; }
  done
}

@test "org and doctor name a blocking policy and create nothing" {
  need_jq
  policy_stub "$POLICY_LIST_TWO" "$POLICY_OK" "$POLICY_PUSH_ONLY"
  policy_run org
  [ "$status" -ne 0 ]
  printf '%s' "$output" | grep -qF -- 'block pull_request_target for ctf-score.yml (id: 8)'
  [ -z "$(grep -F -- '-X POST' gh.calls)" ]
  policy_run doctor
  printf '%s' "$output" | grep -qF -- 'BLOCKER: Actions policies of test-event-org block'
}

@test "wizard stops when the Actions policy step fails" {
  policy_stub ""
  run env PATH="$BATS_TEST_TMPDIR/stubs:$PATH" NO_COLOR=1 bash -c \
    'CMD=__selftest source "$0"; ask_yn() { return 0; }; wiz_org test-event-org 1' "$SCRIPT"
  [ "$status" -eq 1 ]
  printf '%s' "$output" | grep -qF -- 'Provisioning failed'
  [ -z "$(printf '%s' "$output" | grep -F -- '-> test-event-org/')" ]
}
