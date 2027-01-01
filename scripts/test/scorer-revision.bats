#!/usr/bin/env bats
#
# scripts/lib/scorer-revision.sh: does the scorer image's build revision label
# lag the scorer/ code being deployed? Both deploy scripts source it; these
# tests drive it against a throwaway git repo.
#
# Each test ends with its decisive assertion (AGENTS.md): a `[[ ]]` or a
# negated pipeline that is not last does not fail a bats test.

setup() {
  REPO="$(cd "$BATS_TEST_DIRNAME/../.." && pwd)"
  # shellcheck source=scripts/lib/scorer-revision.sh
  . "$REPO/scripts/lib/scorer-revision.sh"
  T="$BATS_TEST_TMPDIR/repo"
  mkdir -p "$T/scorer" "$T/apps"
  git -C "$T" init -q
  git -C "$T" config user.email bats@example.invalid
  git -C "$T" config user.name bats
  git -C "$T" config commit.gpgsign false
  echo one > "$T/scorer/serve.js"
  echo app > "$T/apps/page.ts"
  git -C "$T" add -A
  git -C "$T" commit -qm one --no-gpg-sign
  OLD="$(git -C "$T" rev-parse HEAD)"
}

commit_change() {
  echo "$2" > "$T/$1"
  git -C "$T" add -A
  git -C "$T" commit -qm "$2" --no-gpg-sign
}

@test "an image built from the current scorer/ prints nothing" {
  run scorer_revision_check "$OLD" "$T" ghcr.io/org/score:latest
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "a change outside scorer/ since the build is not a reason to warn" {
  commit_change apps/page.ts app-two
  run scorer_revision_check "$OLD" "$T" ghcr.io/org/score:latest
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "a scorer/ change since the build warns, naming both commits" {
  commit_change scorer/serve.js two
  new="$(git -C "$T" rev-parse --short=12 HEAD)"
  run scorer_revision_check "$OLD" "$T" ghcr.io/org/score:latest
  echo "$output"
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "WARN: ghcr.io/org/score:latest is older than the scorer code"
  echo "$output" | grep -qF "built from ${OLD:0:12}"
  echo "$output" | grep -qF "this checkout is $new"
  echo "$output" | grep -qF -- "--build-arg SCORER_BUILD_REV=\$(scripts/scorer-build-rev.sh) -t ghcr.io/org/score:latest --output type=registry,oci-mediatypes=false scorer/"
}

@test "an uncommitted scorer/ edit counts: the image cannot contain it" {
  echo dirty > "$T/scorer/serve.js"
  run scorer_revision_check "$OLD" "$T" ghcr.io/org/score:latest
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "is older than the scorer code"
}

@test "an untracked scorer/ file counts: the image cannot contain it" {
  echo new > "$T/scorer/new-check.js"
  run scorer_revision_check "$OLD" "$T" ghcr.io/org/score:latest
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "1 file(s) under scorer/ differ"
}

@test "an ignored scorer/ path (the private rubric) is not a reason to warn" {
  printf 'scorer/rubric/\n' > "$T/.gitignore"
  git -C "$T" add .gitignore
  git -C "$T" commit -qm ignore --no-gpg-sign
  mkdir -p "$T/scorer/rubric"
  echo private > "$T/scorer/rubric/app.yaml"
  run scorer_revision_check "$(git -C "$T" rev-parse HEAD)" "$T" ghcr.io/org/score:latest
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "the rebuild hint reminds a private-rubric build to keep RUBRIC_DIR" {
  run scorer_revision_rebuild_hint ghcr.io/org/score:latest
  echo "$output" | grep -qF -- "--build-arg RUBRIC_DIR=rubric"
}

@test "the rebuild hint turns a digest-pinned image into a writable tag" {
  run scorer_revision_rebuild_hint ghcr.io/org/score@sha256:0123abcd
  echo "$output" | grep -qF -- "-t ghcr.io/org/score:latest --output type=registry,oci-mediatypes=false scorer/"
  echo "$output" | grep -qF "point SCORE_IMAGE at ghcr.io/org/score:latest"
  [ -z "$(echo "$output" | grep -F -- '-t ghcr.io/org/score@')" ]
}

@test "the rebuild hint keeps the tag of a tag-and-digest reference" {
  run scorer_revision_rebuild_hint registry.example:5000/org/score:v2@sha256:0123abcd
  echo "$output" | grep -qF -- "-t registry.example:5000/org/score:v2 --output type=registry,oci-mediatypes=false scorer/"
}

@test "build-rev prints HEAD when scorer/ matches it" {
  cd "$T"
  [ "$("$REPO/scripts/scorer-build-rev.sh" 2>/dev/null)" = "$OLD" ]
}

@test "build-rev prints nothing for a modified scorer/ and says why" {
  cd "$T"
  echo dirty > scorer/serve.js
  [ -z "$("$REPO/scripts/scorer-build-rev.sh" 2>/dev/null)" ]
  "$REPO/scripts/scorer-build-rev.sh" 2>&1 >/dev/null | grep -qF "scorer/ has uncommitted changes"
}

@test "build-rev prints nothing for an untracked scorer/ file" {
  cd "$T"
  echo new > scorer/new-check.js
  [ -z "$("$REPO/scripts/scorer-build-rev.sh" 2>/dev/null)" ]
}

@test "build-rev sees an untracked file even when git status hides them" {
  cd "$T"
  git config status.showUntrackedFiles no
  echo new > scorer/new-check.js
  [ -z "$("$REPO/scripts/scorer-build-rev.sh" 2>/dev/null)" ]
}

@test "a platform map from imagetools is told apart from one image config" {
  map='{
  "linux/amd64": {
    "config": { "Labels": { "org.opencontainers.image.revision": "aaa" } }
  },
  "linux/arm64": {
    "config": { "Labels": { "org.opencontainers.image.revision": "bbb" } }
  }
}'
  one='{
  "created": "2026-11-28T00:00:00Z",
  "architecture": "amd64",
  "os": "linux",
  "config": { "Labels": { "org.opencontainers.image.revision": "aaa" } }
}'
  scorer_json_is_platform_map "$map"
  run scorer_json_is_platform_map "$one"
  [ "$status" -ne 0 ]
  run scorer_json_is_platform_map ""
  [ "$status" -ne 0 ]
  [ "$(printf '%s\n' "$one" | scorer_label_revision)" = aaa ]
}

@test "build-rev ignores the gitignored private rubric" {
  cd "$T"
  printf 'scorer/rubric/\n' > .gitignore
  git add .gitignore
  git commit -qm ignore --no-gpg-sign
  mkdir -p scorer/rubric
  echo private > scorer/rubric/app.yaml
  [ "$("$REPO/scripts/scorer-build-rev.sh" 2>/dev/null)" = "$(git rev-parse HEAD)" ]
}

@test "build-rev outside a git checkout prints nothing and exits 0" {
  mkdir -p "$BATS_TEST_TMPDIR/plain"
  cd "$BATS_TEST_TMPDIR/plain"
  run env GIT_CEILING_DIRECTORIES="$BATS_TEST_TMPDIR" "$REPO/scripts/scorer-build-rev.sh"
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "not a git checkout"
}

@test "a short label revision is compared the same as a full one" {
  commit_change scorer/serve.js two
  run scorer_revision_check "${OLD:0:12}" "$T" ghcr.io/org/score:latest
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "built from ${OLD:0:12}"
}

@test "no label warns that the image's age is unknown" {
  run scorer_revision_check "" "$T" ghcr.io/org/score:latest
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "carries no org.opencontainers.image.revision label"
}

@test "a revision this checkout does not have warns instead of passing" {
  run scorer_revision_check 0123456789abcdef0123456789abcdef01234567 "$T" ghcr.io/org/score:latest
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "a commit this checkout"
}

@test "outside a git checkout it notes the revision and does not fail" {
  mkdir -p "$BATS_TEST_TMPDIR/plain"
  run scorer_revision_check "$OLD" "$BATS_TEST_TMPDIR/plain" ghcr.io/org/score:latest
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "this is not a git checkout"
}

@test "the label is read from imagetools' indented JSON" {
  json='{
    "config": {
      "Labels": {
        "org.opencontainers.image.revision": "abc123def456",
        "org.opencontainers.image.source": "https://example.invalid"
      }
    },
    "history": [ { "created_by": "LABEL org.opencontainers.image.revision=abc123def456" } ]
  }'
  [ "$(printf '%s\n' "$json" | scorer_label_revision)" = "abc123def456" ]
}

@test "an image with no revision label reads as empty" {
  json='{ "config": { "Labels": { "org.opencontainers.image.source": "x" } } }'
  [ -z "$(printf '%s\n' "$json" | scorer_label_revision)" ]
}

@test "the scorer Dockerfile stamps the label from the build arg" {
  grep -qx 'ARG SCORER_BUILD_REV=' "$REPO/scorer/Dockerfile"
  grep -qx 'LABEL org.opencontainers.image.revision=$SCORER_BUILD_REV' "$REPO/scorer/Dockerfile"
}

@test "both deploy scripts run the check on the scorer they mirror" {
  grep -qF '. scripts/lib/scorer-revision.sh' "$REPO/deploy/fly/deploy.sh"
  grep -qF 'scorer_revision_check' "$REPO/deploy/fly/deploy.sh"
  grep -qF '. "$ROOT/scripts/lib/scorer-revision.sh"' "$REPO/deploy/aws-terraform/deploy.sh"
  grep -qF 'scorer_revision_check' "$REPO/deploy/aws-terraform/deploy.sh"
}

@test "the Fly deploy reads the amd64 config of a multi-platform index" {
  grep -qF '{{json (index .Image "linux/amd64")}}' "$REPO/deploy/fly/deploy.sh"
  grep -qF 'scorer_json_is_platform_map "$scorer_json"' "$REPO/deploy/fly/deploy.sh"
}
