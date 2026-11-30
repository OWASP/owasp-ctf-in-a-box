#!/usr/bin/env bats
#
# M15 (#504): the acceptance gates share scripts/lib/acceptance-lib.sh instead
# of hand-rolling it — acceptance-target.sh for the scoring path (source the
# lib, drop its own URL table/scorer build/staging/event/judge/score-parse),
# and the quiz/classic *-only gates for their shared compose line-up,
# redis/srh + app bring-up, sync-refusal and leaderboard half.
#
# Content assertions on the scripts themselves (the check-changelog.bats
# house pattern): no docker, no network, no compose. The decisive check is
# always the test's last statement — a mid-test conditional would not gate
# pass/fail (AGENTS.md), and a bare grep would die silently (#257).

setup() {
  ROOT="$BATS_TEST_DIRNAME/../.."
  LIB="$ROOT/scripts/lib/acceptance-lib.sh"
  TARGET="$ROOT/scripts/acceptance-target.sh"
  QUIZ="$ROOT/scripts/acceptance-quiz-only.sh"
  CLASSIC="$ROOT/scripts/acceptance-classic-only.sh"
}

# Every test below: print exactly what is missing (or still present), then end
# on a single [ ... ] whose status gates the result.

# _need <file> <fixed-string> — append to $missing instead of failing, so one
# test can report EVERY absent call; the test's final [ -z "$missing" ] gates.
_need() {
  if ! grep -qF -- "$2" "$1"; then
    missing="$missing |${1##*/}:$2"
  fi
}

@test "acceptance-target.sh sources the shared acceptance-lib" {
  if ! grep -qF -- '. scripts/lib/acceptance-lib.sh' "$TARGET"; then
    echo "MISSING: acceptance-target.sh does not source scripts/lib/acceptance-lib.sh"
  fi
  grep -qF -- '. scripts/lib/acceptance-lib.sh' "$TARGET"
}

@test "acceptance-target.sh delegates build, URL table, staging, event, judge and score parse to the lib" {
  missing=""
  for tok in \
    'acc_build_scorer "$IMG"' \
    'acc_url_for "$TARGET"' \
    'acc_stage_source "$WS"' \
    'acc_write_event "$TMP/event.json"' \
    'acc_run_judge' \
    'acc_score_counts "$REPORT"'
  do
    if ! grep -qF -- "$tok" "$TARGET"; then
      missing="$missing |$tok"
    fi
  done
  if [ -n "$missing" ]; then
    echo "MISSING from acceptance-target.sh:$missing"
  fi
  [ -z "$missing" ]
}

@test "acceptance-target.sh no longer hand-rolls what the lib now provides" {
  stale=""
  for tok in \
    'APP_URL_SUFFIX=":5000"' \
    'case "$TARGET" in' \
    'docker build -q -t "$IMG" scorer/' \
    '{"pull_request":{"user":{"login":"stock-check"}' \
    '--entrypoint /usr/local/bin/entrypoint.sh' \
    'challenges patched'
  do
    if grep -qF -- "$tok" "$TARGET"; then
      stale="$stale |$tok"
    fi
  done
  if [ -n "$stale" ]; then
    echo "STILL HAND-ROLLED in acceptance-target.sh (M15 dedup did not happen):$stale"
  fi
  [ -z "$stale" ]
}

@test "the lib defines every shared *-only gate helper" {
  missing=""
  for tok in \
    'acc_compose_services()' \
    'acc_assert_module_lineups()' \
    'acc_boot_redis_srh()' \
    'acc_boot_app()' \
    'acc_write_sync_override()' \
    'acc_sync_compose()' \
    'acc_assert_sync_refuses_no_org()' \
    'acc_seed_player()' \
    'acc_assert_leaderboard_contrib()'
  do
    if ! grep -qF -- "$tok" "$LIB"; then
      missing="$missing |$tok"
    fi
  done
  if [ -n "$missing" ]; then
    echo "MISSING from scripts/lib/acceptance-lib.sh:$missing"
  fi
  [ -z "$missing" ]
}

@test "each *-only gate calls the shared helpers with its own label/prefix" {
  missing=""
  _need "$QUIZ" 'acc_assert_module_lineups quiz'
  _need "$CLASSIC" 'acc_assert_module_lineups classic'
  _need "$QUIZ" 'acc_boot_redis_srh "$NET" qo'
  _need "$CLASSIC" 'acc_boot_redis_srh "$NET" co'
  _need "$QUIZ" 'acc_boot_app qo-app'
  _need "$CLASSIC" 'acc_boot_app co-app'
  _need "$QUIZ" 'acc_write_sync_override "$SYNC_OVERRIDE"'
  _need "$CLASSIC" 'acc_write_sync_override "$SYNC_OVERRIDE"'
  _need "$QUIZ" 'acc_assert_sync_refuses_no_org "$SYNC_PROJECT" "$SYNC_OVERRIDE"'
  _need "$CLASSIC" 'acc_assert_sync_refuses_no_org "$SYNC_PROJECT" "$SYNC_OVERRIDE"'
  _need "$QUIZ" 'acc_seed_player qo-redis "$CONTESTANT_ID" "$CONTESTANT_NAME"'
  _need "$CLASSIC" 'acc_seed_player co-redis "$CONTESTANT_ID" "$CONTESTANT_NAME"'
  _need "$QUIZ" 'acc_assert_leaderboard_contrib "$APP_URL" quiz'
  _need "$CLASSIC" 'acc_assert_leaderboard_contrib "$APP_URL" classic'
  _need "$QUIZ" 'acc_sync_compose "$SYNC_PROJECT" "$SYNC_OVERRIDE" down'
  _need "$CLASSIC" 'acc_sync_compose "$SYNC_PROJECT" "$SYNC_OVERRIDE" down'
  if [ -n "$missing" ]; then
    echo "MISSING from a *-only gate:$missing"
  fi
  [ -z "$missing" ]
}

@test "no *-only gate still defines the machinery the lib now provides" {
  stale=""
  for f in "$QUIZ" "$CLASSIC"; do
    for name in compose_services sync_compose; do
      # Anchored at column 1: `acc_sync_compose()` must not match `sync_compose()`.
      if grep -q "^$name()" "$f"; then
        stale="$stale |${f##*/}:$name()"
      fi
    done
  done
  if [ -n "$stale" ]; then
    echo "STILL DEFINED (M15 dedup did not happen):$stale"
  fi
  [ -z "$stale" ]
}

# The gate scripts' own assertions. Two shapes pass or fail without proving
# anything, and both have shipped:
#   - a bare `grep -q` statement under `set -e` exits the gate with no word
#     of what was missing;
#   - `echo "$X" | grep -q` under `pipefail` can report "no match" for a line
#     that matched (grep exits on the first match, echo takes SIGPIPE), which
#     turns a negative check (`if ...; then FAIL`) into a silent pass.
gate_scripts() {
  printf '%s\n' "$ROOT"/scripts/smoke.sh "$ROOT"/scripts/acceptance-*.sh "$ROOT"/scripts/lib/acceptance-lib.sh
}

@test "no gate script has a bare grep -q assertion that exits without a message" {
  bare="$(gate_scripts | xargs awk '
    {
      line = $0
      cont = (line ~ /\\[ \t]*$/)
      if (prev) { prev = cont; next }
      prev = cont
      sub(/^[ \t]+/, "", line)
      if (line ~ /^#/) next
      if (line !~ /(^|[|;&( ])grep -[A-Za-z]*q/) next
      if (line ~ /^(if|elif|until|while|!) /) next
      if (line ~ /\|\||&&|; *(then|do)([ \t]|$)/) next
      if (cont) next
      n = split(FILENAME, parts, "/")
      print parts[n] ":" FNR ": " $0
    }')"
  if [ -n "$bare" ]; then
    echo "BARE grep -q assertion(s) — add '|| { echo \"FAIL: <what was missing>\"; exit 1; }':"
    echo "$bare"
  fi
  [ -z "$bare" ]
}

@test "no gate script feeds grep -q from echo/printf through a pipe" {
  piped="$(gate_scripts | xargs grep -nE '(^[[:space:]]*|if[[:space:]]+(![[:space:]]+)?|[;(][[:space:]]*)(echo|printf)[^|]*\|[[:space:]]*grep -[A-Za-z]*q' | grep -vE '^[^:]+:[0-9]+:[[:space:]]*#' || true)"
  if [ -n "$piped" ]; then
    echo "PIPE-FED grep -q (use a here-string: grep -q PATTERN <<< \"\$X\"):"
    echo "$piped"
  fi
  [ -z "$piped" ]
}

# Per-player rows are keyed by the kit player id. A gate that seeds the totals
# under a GitHub login would still render a row (the board shows any key it is
# given), so only the account row and the id keys prove the real shape.
@test "each *-only gate seeds its contestant by player id and never by login" {
  bad=""
  for pair in "$QUIZ:quiz:answered:answers" "$CLASSIC:classic:solved:solves"; do
    f="${pair%%:*}"; rest="${pair#*:}"; m="${rest%%:*}"; rest="${rest#*:}"; counter="${rest%%:*}"; rows="${rest#*:}"
    if grep -qF 'CONTESTANT_LOGIN' "$f"; then bad="$bad $f(CONTESTANT_LOGIN)"; fi
    if ! grep -qE '^CONTESTANT_ID=[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' "$f"; then bad="$bad $f(no v4 CONTESTANT_ID)"; fi
    for pin in "HSET ctf:$m:points \"\$CONTESTANT_ID\"" "HSET ctf:$m:$counter \"\$CONTESTANT_ID\"" "HSET \"ctf:$m:$rows:\$CONTESTANT_ID\""; do
      if ! grep -qF -- "$pin" "$f"; then bad="$bad $f(missing: $pin)"; fi
    done
  done
  if [ -n "$bad" ]; then
    echo "gates still seed by login:$bad"
  fi
  [ -z "$bad" ]
}

# acceptance-app.sh runs wait_for_html inside $(...) under `set -e`, so a FAIL
# line on stdout is captured into the variable and the run ends with no reason
# in the log. This runs the script's own function (deadline cut to 1s) against
# a port nothing listens on and requires the FAIL line on stderr.
@test "acceptance-app.sh's wait_for_html reports a dead container on stderr" {
  fn="$(sed -n '/^wait_for_html() {/,/^}/p' "$ROOT/scripts/acceptance-app.sh" | sed 's/SECONDS + 60/SECONDS + 1/')"
  err="$(bash -c "$fn"$'\n''got=$(wait_for_html http://127.0.0.1:1/) || true' 2>&1 >/dev/null)"
  want="FAIL: http://127.0.0.1:1/ never came up"
  if [ "$err" != "$want" ]; then
    echo "stderr was [$err], wanted [$want]"
  fi
  [ "$err" = "$want" ]
}

# The CSP check's header fetch runs inside $(...) under `set -e`: a transport
# error there (the container died after wait_for_html answered) must print a
# FAIL line, not end the run on the assignment. This runs the script's own
# fetch, pointed at a port nothing listens on, and requires that line.
@test "acceptance-app.sh's CSP header fetch reports a transport error" {
  fetch="$(sed -n '/^CSP_HEADERS=\$(curl/,/exit 1; }/p' "$ROOT/scripts/acceptance-app.sh" | sed 's|http://localhost:3100/|http://127.0.0.1:1/|')"
  out="$(TMPDIR="$BATS_TEST_TMPDIR" bash -c "set -euo pipefail"$'\n'"$fetch" 2>&1 || true)"
  want="FAIL: could not fetch / for the CSP check"
  if [ "$out" != "$want" ]; then
    echo "output was [$out], wanted [$want]"
  fi
  [ "$out" = "$want" ]
}

# Same failure mode at every other fetch: a bare `x=$(curl ...)` under
# `set -e` ends the run on a transport error before the FAIL line that reads
# its result can print. Every $(curl ...) assignment in acceptance-app.sh must
# carry its own `||` guard.
@test "every \$(curl ...) assignment in acceptance-app.sh is guarded with ||" {
  bare="$(awk '
    { line = $0; sub(/^[ \t]+/, "", line) }
    line ~ /^#/ { next }
    line ~ /^[A-Za-z_][A-Za-z_0-9]*="?\$\(curl / && line !~ /\|\|[ \t]*$/ { print FNR ": " $0 }
  ' "$ROOT/scripts/acceptance-app.sh")"
  if [ -n "$bare" ]; then
    echo "UNGUARDED fetch(es) — add '|| { echo \"FAIL: could not fetch ...\"; exit 1; }':"
    echo "$bare"
  fi
  [ -z "$bare" ]
}
