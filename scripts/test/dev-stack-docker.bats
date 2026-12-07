#!/usr/bin/env bats
#
# `dev-stack up` with no usable docker, and `dev-stack down` with the scorer
# running. docker is a stub that records its calls; DOCKER_INFO_FAILS and
# DOCKER_BUILD_FAILS make those two subcommands fail the way the WSL stand-in
# and a broken build do.

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  SANDBOX="$BATS_TEST_TMPDIR/repo"
  mkdir -p "$SANDBOX/scripts/lib" "$BATS_TEST_TMPDIR/bin"
  cp "$REPO/scripts/dev-stack" "$SANDBOX/scripts/dev-stack"
  cp "$REPO/scripts/lib/dotenv.sh" "$REPO/scripts/lib/claim-code.sh" "$SANDBOX/scripts/lib/"
  printf 'REDIS_PASSWORD=x\nSCORE_IMAGE=\nADMIN_CLAIM_CODE_HASH=%s\n' \
    3eb1bd439947eb762998e566ccc2e099c791118b2f40579cc4f7da2b5061b7f9 > "$SANDBOX/.env.dev-stack"
  export CALLS="$BATS_TEST_TMPDIR/calls"
  : > "$CALLS"
  cat > "$BATS_TEST_TMPDIR/bin/docker" <<'STUB'
#!/bin/sh
echo "$*" >> "$CALLS"
case "$1" in
  info)
    if [ -n "${DOCKER_DAEMON_DOWN:-}" ]; then
      printf 'Client:\n Version:    29.5.3\n Context:    default\n Debug Mode: false\n Plugins:\n  buildx: Docker Buildx\n  compose: Docker Compose\n\nServer:\n'
      echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" >&2
      exit 1
    fi
    if [ -n "${DOCKER_INFO_FAILS:-}" ]; then
      echo "The command 'docker' could not be found in this WSL 2 distro."
      exit 1
    fi ;;
  build)
    if [ -n "${DOCKER_BUILD_FAILS:-}" ]; then
      echo "ERROR: failed to solve" >&2
      exit 1
    fi ;;
esac
exit 0
STUB
  chmod +x "$BATS_TEST_TMPDIR/bin/docker"
  export PATH="$BATS_TEST_TMPDIR/bin:$PATH"
  unset ADMIN_CLAIM_CODE_HASH SCORE_IMAGE
}

@test "up with no usable docker says so, with docker's own message, before building" {
  DOCKER_INFO_FAILS=1 run "$SANDBOX/scripts/dev-stack" up
  [ "$status" -eq 1 ]
  [ -z "$(grep '^build' "$CALLS")" ]
  printf '%s\n' "$output" | grep -qF "could not be found in this WSL 2 distro"
  printf '%s\n' "$output" | grep -qF "FAIL: docker is not usable from this shell"
}

@test "up shows the daemon's connection error even after docker info's client section" {
  DOCKER_DAEMON_DOWN=1 run "$SANDBOX/scripts/dev-stack" up
  [ "$status" -eq 1 ]
  printf '%s\n' "$output" | grep -qF "Cannot connect to the Docker daemon"
}

@test "up names the scorer build as the step that failed" {
  DOCKER_BUILD_FAILS=1 run "$SANDBOX/scripts/dev-stack" up
  [ "$status" -eq 1 ]
  printf '%s\n' "$output" | grep -qF "FAIL: building the scorer image from scorer/ failed"
}

@test "down includes the secdev profile when the env file's SCORE_IMAGE is empty" {
  run "$SANDBOX/scripts/dev-stack" down
  [ "$status" -eq 0 ]
  grep -E '^compose .*--profile secdev .*down --remove-orphans$' "$CALLS"
}

@test "down --wipe includes the secdev profile too" {
  run "$SANDBOX/scripts/dev-stack" down --wipe
  [ "$status" -eq 0 ]
  grep -E '^compose .*--profile secdev .*down -v --remove-orphans$' "$CALLS"
}
