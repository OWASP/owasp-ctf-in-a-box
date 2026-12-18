#!/usr/bin/env bats

@test "a checkout with core.autocrlf=true keeps shell files on LF" {
  cd "$BATS_TEST_DIRNAME/../.."

  local checkout="$BATS_TEST_TMPDIR/checkout"
  local paths=(sync/docker-entrypoint.sh scorer/entrypoint.sh scripts/dev-stack
    scripts/test/ci-changes.bats)
  git -c core.autocrlf=true checkout-index --prefix="$checkout/" -- "${paths[@]}"

  cd "$checkout"
  run grep -l $'\r$' "${paths[@]}"
  printf '%s\n' "$output"
  [ "$status" -eq 1 ]
}
