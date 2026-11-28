#!/usr/bin/env bats
#
# Checks on the AWS ECS module's deploy wrapper.
#
# `terraform validate` and `terraform test` cover the stack itself (see
# stack.tftest.hcl, which renders container definitions at plan time because
# validate never inspects rendered output). Neither can say anything about
# deploy.sh.
#
# Config v2 (#386) removed the app's build-time config entirely: GITHUB_ORG
# is a runtime environment read and ADMIN_CLAIM_CODE_HASH a runtime secret now
# (ecs.tf), so deploy.sh
# has no file to require and no config to bake into the image. What used to be
# the config-bake tests below now assert the ABSENCE of that machinery —
# no --config flag, no EVENT_CONFIG_B64 build arg — with a named failure, so a
# regression that reintroduced the bake would fail loudly rather than pass by
# omission.
#
# Nothing here touches AWS. `docker`, `aws` and `terraform` are replaced with
# stubs that record their arguments, which is also how the --dry-run tests
# prove a real call was never made rather than merely assuming it.
#
# Every test ends with its decisive assertion, in single brackets or a
# `grep -q`: AGENTS.md records that a `[[ ]]` or a negated pipeline in the
# middle of a @test does not fail it.

setup() {
  ROOT="$(cd "$BATS_TEST_DIRNAME/../../.." && pwd)"
  SCRIPT="$ROOT/deploy/aws-terraform/deploy.sh"
  REDACT_LIB="$ROOT/scripts/lib/redact.sh"
  STUBS="$BATS_TEST_TMPDIR/stubs"
  CALLS="$BATS_TEST_TMPDIR/calls.log"

  mkdir -p "$STUBS"
  : > "$CALLS"
  for tool in docker aws terraform; do
    printf '#!/bin/sh\necho "%s $*" >> "%s"\nexit 0\n' "$tool" "$CALLS" > "$STUBS/$tool"
    chmod +x "$STUBS/$tool"
  done

  PATH="$STUBS:$PATH"
  unset SCORE_IMAGE
}

@test "--dry-run makes no docker, aws or terraform call at all" {
  repo="$(fake_repo)"
  run "$repo/deploy/aws-terraform/deploy.sh" --dry-run
  [ "$status" -eq 0 ]
  # The whole point: a preview that shells out is not a preview. An empty log
  # is the assertion, so it has to be the last statement.
  [ ! -s "$CALLS" ]
}

@test "no config file is required — deploy.sh runs with none present" {
  # The old behavior refused to run without event.yaml. Config v2 removed
  # that file from the repo entirely, so the script must not look for one.
  repo="$(fake_repo)"
  [ ! -f "$repo/event.yaml" ]
  run "$repo/deploy/aws-terraform/deploy.sh" --dry-run
  [ "$status" -eq 0 ]
}

@test "--config is no longer accepted" {
  run "$SCRIPT" --dry-run --config /nonexistent/event.yaml
  [ "$status" -ne 0 ]
  echo "$output" | grep -q 'unknown argument'
}

@test "the docker build passes no EVENT_CONFIG_B64 build arg" {
  repo="$(fake_repo)"
  run "$repo/deploy/aws-terraform/deploy.sh" --dry-run
  [ "$status" -eq 0 ]
  # A regression here is silent otherwise: an image built with a stray
  # EVENT_CONFIG_B64 would just be an image with an ignored build arg, not an
  # obvious failure. Assert its absence by name.
  [ -z "$(echo "$output" | grep -F 'EVENT_CONFIG_B64')" ]
}

@test "the tag no longer depends on any config, only the revision" {
  repo="$(fake_repo)"
  run "$repo/deploy/aws-terraform/deploy.sh" --dry-run
  [ "$status" -eq 0 ]
  first="$(echo "$output" | sed -n 's/.*app_image = "\(.*\)".*/\1/p' | tail -1)"
  run "$repo/deploy/aws-terraform/deploy.sh" --dry-run
  [ "$status" -eq 0 ]
  second="$(echo "$output" | sed -n 's/.*app_image = "\(.*\)".*/\1/p' | tail -1)"
  # Idempotence: the same inputs (there is only the revision now) must produce
  # the same tag, or "ECR already has it, skipping" could never fire and every
  # deploy would rebuild.
  [ -n "$first" ] && [ "$first" = "$second" ]
}

# A throwaway repository keeps dotenv reads and dirty-tree changes away from
# the checkout the suite is running in. deploy.sh derives
# its ROOT from its own location, so the copy has to sit at the same depth.
fake_repo() {
  local repo="$BATS_TEST_TMPDIR/${1:-repo}"
  mkdir -p "$repo/deploy/aws-terraform" "$repo/apps/web" "$repo/scripts/lib"
  cp "$SCRIPT" "$repo/deploy/aws-terraform/deploy.sh"
  cp "$ROOT/scripts/lib/redact.sh" "$repo/scripts/lib/redact.sh"
  cp "$ROOT/scripts/lib/dotenv.sh" "$repo/scripts/lib/dotenv.sh"
  cp "$ROOT/scripts/lib/claim-code.sh" "$repo/scripts/lib/claim-code.sh"
  cp "$ROOT/scripts/lib/scorer-revision.sh" "$repo/scripts/lib/scorer-revision.sh"
  cp "$ROOT/scripts/lib/scorer-revision.sh" "$repo/scripts/lib/scorer-revision.sh"
  printf 'FROM scratch\n' > "$repo/apps/web/Dockerfile"
  git -C "$repo" init -q
  git -C "$repo" config user.email bats@example.invalid
  git -C "$repo" config user.name bats
  git -C "$repo" config commit.gpgsign false
  git -C "$repo" add apps deploy
  git -C "$repo" commit -qm init --no-gpg-sign
  echo "$repo"
}

# The tag the dry run would hand Terraform.
dry_run_tag() {
  "$1/deploy/aws-terraform/deploy.sh" --dry-run |
    sed -n 's/.*app_image = "\(.*\)".*/\1/p' | tail -1
}

@test "two different dirty apps/web trees do not get the same tag" {
  # The regression: a bare "<rev>-dirty" names every uncommitted state of a
  # commit at once. ECR here is IMMUTABLE, so the second dirty deploy finds the
  # tag already present, skips the build, and ships the FIRST tree's image.
  repo="$(fake_repo)"
  printf 'FROM scratch\nRUN echo one\n' > "$repo/apps/web/Dockerfile"
  first="$(dry_run_tag "$repo")"
  printf 'FROM scratch\nRUN echo two\n' > "$repo/apps/web/Dockerfile"
  second="$(dry_run_tag "$repo")"
  [ -n "$first" ] && [ -n "$second" ] && [ "$first" != "$second" ]
}

@test "an untracked apps/web file changes the tag, and an unchanged tree does not" {
  # Untracked files are build context too: `docker build apps/web` sends them.
  # And the digest has to be reproducible, or "ECR already has it" could never
  # fire and every deploy of an unchanged tree would rebuild.
  repo="$(fake_repo)"
  printf 'export const x = 1\n' > "$repo/apps/web/new-file.ts"
  first="$(dry_run_tag "$repo")"
  again="$(dry_run_tag "$repo")"
  printf 'export const x = 2\n' > "$repo/apps/web/new-file.ts"
  changed="$(dry_run_tag "$repo")"
  [ -n "$first" ] && [ "$first" = "$again" ] && [ "$first" != "$changed" ]
}

@test "one file's contents cannot impersonate a second file's record" {
  # The framing bug, as a tree. Streamed unframed — pathname, then raw bytes —
  # a SINGLE file whose content reads like the next record's header serializes
  # byte-for-byte like TWO files:
  #
  #   a = "untracked:apps/web/b\npayload"   ->  untracked:apps/web/a
  #                                             untracked:apps/web/b
  #                                             payload
  #   a = "" and b = "payload"              ->  (the same three lines)
  #
  # Both trees would take one tag, and on an immutable registry the second
  # deploy would ship the first tree's image. One repo, so HEAD — and therefore
  # the tag's revision half — is identical and only the digest can differ.
  repo="$(fake_repo)"
  printf 'untracked:apps/web/b\npayload' > "$repo/apps/web/a"
  first="$(dry_run_tag "$repo")"
  : > "$repo/apps/web/a"
  printf 'payload' > "$repo/apps/web/b"
  second="$(dry_run_tag "$repo")"
  [ -n "$first" ] && [ -n "$second" ] && [ "$first" != "$second" ]
}

@test "retargeting a dangling symlink changes the tag" {
  # `docker build` sends a symlink as its TARGET STRING, so two different
  # targets are two different build contexts. Hashing anything that is not a
  # regular file as a constant lost that: the link changed, the tag did not.
  repo="$(fake_repo)"
  ln -s target-a "$repo/apps/web/link"
  first="$(dry_run_tag "$repo")"
  rm "$repo/apps/web/link"
  ln -s target-b "$repo/apps/web/link"
  second="$(dry_run_tag "$repo")"
  [ -n "$first" ] && [ -n "$second" ] && [ "$first" != "$second" ]
}

@test "a build-context path containing a newline is still hashed by content" {
  # Read line-at-a-time, git QUOTES this pathname ("apps/web/na\nme"); the
  # quoted string matches nothing on disk, so every edit to the file hashed as
  # the same not-a-file record and the tag never moved. `-z` plus `read -d ''`
  # is the fix, and a literal newline in the name is the only way to test it.
  repo="$(fake_repo)"
  nl_path="$repo/apps/web/na
me"
  printf 'one\n' > "$nl_path"
  first="$(dry_run_tag "$repo")"
  printf 'two\n' > "$nl_path"
  second="$(dry_run_tag "$repo")"
  [ -n "$first" ] && [ -n "$second" ] && [ "$first" != "$second" ]
}

@test "a dirty apps/web tree is tagged apart from the clean commit" {
  repo="$(fake_repo)"
  clean="$(dry_run_tag "$repo")"
  printf 'FROM scratch\nRUN echo dirty\n' > "$repo/apps/web/Dockerfile"
  dirty="$(dry_run_tag "$repo")"
  # Named rather than implied: a dirty image must never be mistaken for the
  # commit's, and the digest must not silently replace the marker.
  [ -n "$clean" ] && [ "$clean" != "$dirty" ] && echo "$dirty" | grep -q -- '-dirty-[0-9a-f]\{8\}$'
}

@test "an empty terraform output is refused rather than used" {
  # `terraform output` can exit 0 and hand back nothing. Taken as valid it
  # builds a tag like ":abc123" and pushes it nowhere in particular — the
  # failure then surfaces as a confusing docker error instead of the missing
  # stack it actually is. The stubs above exit 0 with empty stdout, which is
  # exactly that case.
  run "$SCRIPT"
  [ "$status" -ne 0 ]
  echo "$output" | grep -q 'ecr_app_repository_url'
}

@test "AWS credential check preserves CLI errors before Terraform reads state" {
  cat > "$STUBS/aws" <<EOF
#!/bin/sh
echo "aws \$*" >> "$CALLS"
echo "Could not connect to the endpoint URL" >&2
exit 1
EOF
  run "$SCRIPT"
  [ "$status" -ne 0 ] &&
    echo "$output" | grep -Fq 'Could not connect to the endpoint URL' &&
    echo "$output" | grep -Fq 'AWS credential check failed' &&
    [ "$(cat "$CALLS")" = "aws sts get-caller-identity" ]
}

@test "the dry-run registry placeholder cannot be mistaken for a real one" {
  repo="$(fake_repo)"
  run "$repo/deploy/aws-terraform/deploy.sh" --dry-run
  [ "$status" -eq 0 ]
  # A preview that printed a plausible account id would be worse than one that
  # obviously did not consult the stack.
  echo "$output" | grep -q '<account>\.dkr\.ecr\.<region>\.amazonaws\.com'
}

@test "an unknown argument is refused instead of ignored" {
  run "$SCRIPT" --destroy-everything
  [ "$status" -eq 2 ]
  echo "$output" | grep -q 'unknown argument'
}

@test "the build passes the /health build args" {
  repo="$(fake_repo)"
  run "$repo/deploy/aws-terraform/deploy.sh" --dry-run
  [ "$status" -eq 0 ]
  # Without these the deployed box reports revision "unknown" from /health and
  # "did my fix reach it?" has no answer — the gap #327 and #328 closed for the
  # Fly path. Assert both, since passing one and dropping the other still
  # leaves the endpoint half-blind.
  echo "$output" | grep -q 'APP_BUILD_REV=' && echo "$output" | grep -q 'APP_BUILT_AT='
}

# --- a real (stubbed) run: platform, context, and the sync/scorer images ----
#
# #476. The tests above are all --dry-run, which is how the app build's broken
# context (`apps/web` where apps/web/Dockerfile needs the repo root) shipped:
# nothing ever looked at a build invocation that would have run. These stubs
# answer like an applied stack, so deploy.sh takes its real path — and every
# docker/aws/terraform call is still a recorded no-op. They run against
# fake_repo, so the image.auto.tfvars they write lands in a throwaway tree.

ACCT_REGISTRY="123456789012.dkr.ecr.us-east-1.amazonaws.com"
SOURCE_DIGEST="aaaaaaaaaaaabbbbbbbbbbbbccccccccccccddddddddddddeeeeeeeeeeeeffff"

# $1 = 1 for a Secure Development stack, 0 for quiz-only.
# $2 = "fail-sync-output" to make that one terraform read fail;
#      "ecr-error" to make every ECR describe-images an access error;
#      "two-digests" to give the pulled scorer a second (ECR) RepoDigests entry;
#      "prefixed-mirror" to list, first, a mirror whose name ENDS in the source's;
#      "port-no-tag" to name the source by a registry port and no tag;
#      "bootstrap" for a stack after only the targeted ECR/KMS apply: the
#      ssm_prefix, secrets_kms_key_arn, cluster_name and event_url outputs
#      do not exist yet, so reading them fails.
applied_stack_stubs() {
  local secdev="$1"
  local mode="${2:-}"
  cat > "$STUBS/terraform" <<EOF
#!/bin/sh
echo "terraform \$*" >> "$CALLS"
case "\$*" in
*ecr_app_repository_url*) printf '%s' "$ACCT_REGISTRY/owasp-ctf-app" ;;
*ecr_sync_repository_url*)
  if [ "$mode" = "fail-sync-output" ]; then exit 1; fi
  if [ "$secdev" = "1" ]; then printf '%s' "$ACCT_REGISTRY/owasp-ctf-sync"; fi ;;
*ecr_scorer_repository_url*)
  if [ "$secdev" = "1" ]; then printf '%s' "$ACCT_REGISTRY/owasp-ctf-scorer"; fi ;;
*ssm_prefix*|*secrets_kms_key_arn*|*cluster_name*|*event_url*)
  if [ "$mode" = "bootstrap" ]; then echo "Output not found" >&2; exit 1; fi
  case "\$*" in
  *ssm_prefix*) printf '%s' /owasp-ctf ;;
  *secrets_kms_key_arn*) printf '%s' arn:aws:kms:us-east-1:123456789012:key/fixture ;;
  *cluster_name*) printf '%s' owasp-ctf ;;
  *event_url*) printf '%s' https://ctf.example.org ;;
  esac ;;
esac
exit 0
EOF
  # describe-images says the tag is not there yet (ImageNotFoundException, as
  # the real CLI does), so everything is published — or, in "ecr-error" mode,
  # it fails for another reason, which must stop the deploy.
  cat > "$STUBS/aws" <<EOF
#!/bin/sh
echo "aws \$*" >> "$CALLS"
case "\$*" in
*describe-images*)
  if [ "$mode" = "ecr-error" ]; then
    echo "An error occurred (AccessDeniedException) when calling the DescribeImages operation" >&2
  else
    echo "An error occurred (ImageNotFoundException) when calling the DescribeImages operation" >&2
  fi
  exit 254 ;;
*get-login-password*) echo stub-password ;;
*describe-parameters*)
  if [ "\${CLAIM_PARAM_VERSION:-2}" = fail ]; then echo "An error occurred (AccessDeniedException)" >&2; exit 254; fi
  printf '%s\n' "\${CLAIM_PARAM_VERSION:-2}" ;;
*describe-services*)
  if [ -n "\${DESCRIBE_SERVICES_FAIL:-}" ]; then echo "An error occurred (AccessDeniedException)" >&2; exit 254; fi
  printf '%s\n' "\${APP_SERVICE_ACTIVE:-1}" ;;
*update-service*)
  if [ -n "\${UPDATE_SERVICE_FAIL:-}" ]; then echo "An error occurred (AccessDeniedException)" >&2; exit 254; fi ;;
esac
exit 0
EOF
  cat > "$STUBS/docker" <<EOF
#!/bin/sh
echo "docker \$*" >> "$CALLS"
case "\$1" in
login) cat > /dev/null ;;
image)
  case "\$*" in
  *Labels*)
    if [ "$mode" = "label-unreadable" ]; then exit 1; fi
    printf '%s\n' "\${STUB_SCORER_REV:-}"
    exit 0 ;;
  esac
  if [ "$mode" = "prefixed-mirror" ]; then echo "mirror.example/ghcr.io/owasp-ctf-test/score@sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"; fi
  if [ "$mode" = "port-no-tag" ]; then
    echo "localhost:5000/owasp-ctf-test/score@sha256:$SOURCE_DIGEST"
  else
    echo "ghcr.io/owasp-ctf-test/score@sha256:$SOURCE_DIGEST"
  fi
  if [ "$mode" = "two-digests" ]; then echo "$ACCT_REGISTRY/owasp-ctf-scorer@sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"; fi ;;
esac
exit 0
EOF
  chmod +x "$STUBS/terraform" "$STUBS/aws" "$STUBS/docker"
}

@test "the app build targets linux/amd64 with no attestation manifests" {
  repo="$(fake_repo)"
  run "$repo/deploy/aws-terraform/deploy.sh" --dry-run
  [ "$status" -eq 0 ]
  # Fargate runs X86_64 (stack.tftest.hcl asserts that half); an Apple Silicon
  # build without --platform is arm64 and dies with an exec format error.
  echo "$output" | grep 'docker build' | grep 'apps/web/Dockerfile' |
    grep -F -- '--platform linux/amd64 --provenance=false --sbom=false' | grep -q .
}

@test "the app is built from the repo root with apps/web/Dockerfile" {
  repo="$(fake_repo)"
  applied_stack_stubs 0
  run "$repo/deploy/aws-terraform/deploy.sh"
  [ "$status" -eq 0 ]
  build="$(grep '^docker build' "$CALLS" | grep -F -- "--file $repo/apps/web/Dockerfile")"
  echo "build call: $build"
  # The Dockerfile does `COPY apps/web/ ./`, which resolves only from the root:
  # with apps/web as the context the build died with `"/apps/web": not found`.
  # The context is the LAST argument, so it must be the repo root itself.
  [ -n "$build" ] && [ "${build##* }" = "$repo" ]
}

@test "a Secure Development stack builds sync, mirrors the scorer and pushes both" {
  repo="$(fake_repo)"
  applied_stack_stubs 1
  run "$repo/deploy/aws-terraform/deploy.sh" --scorer-source ghcr.io/owasp-ctf-test/score:latest
  echo "$output"
  [ "$status" -eq 0 ]
  sync_tag="$(grep '^docker build' "$CALLS" | grep -F -- "--file $repo/sync/Dockerfile" |
    grep -F -- '--platform linux/amd64 --provenance=false --sbom=false' |
    sed -n "s|.*--tag $ACCT_REGISTRY/owasp-ctf-sync:\([^ ]*\) .*|\1|p")"
  scorer_ref="$ACCT_REGISTRY/owasp-ctf-scorer:mirror-${SOURCE_DIGEST:0:12}"
  echo "sync tag: '$sync_tag'"
  cat "$CALLS"
  [ -n "$sync_tag" ] &&
    grep -qx "docker pull --platform linux/amd64 ghcr.io/owasp-ctf-test/score:latest" "$CALLS" &&
    grep -qx "docker tag ghcr.io/owasp-ctf-test/score:latest $scorer_ref" "$CALLS" &&
    grep -qx "docker push $ACCT_REGISTRY/owasp-ctf-sync:$sync_tag" "$CALLS" &&
    grep -qx "docker push $scorer_ref" "$CALLS"
}

@test "a Secure Development deploy writes all three refs into image.auto.tfvars" {
  repo="$(fake_repo)"
  applied_stack_stubs 1
  run "$repo/deploy/aws-terraform/deploy.sh" --scorer-source ghcr.io/owasp-ctf-test/score:latest
  [ "$status" -eq 0 ]
  vars="$repo/deploy/aws-terraform/image.auto.tfvars"
  cat "$vars"
  grep -q "^app_image = \"$ACCT_REGISTRY/owasp-ctf-app:[^\"]*\"$" "$vars" &&
    grep -q "^sync_image = \"$ACCT_REGISTRY/owasp-ctf-sync:[^\"]*\"$" "$vars" &&
    grep -qx "scorer_image = \"$ACCT_REGISTRY/owasp-ctf-scorer:mirror-${SOURCE_DIGEST:0:12}\"" "$vars"
}

@test "exported SCORE_IMAGE overrides the event .env" {
  repo="$(fake_repo)"
  applied_stack_stubs 1
  printf 'SCORE_IMAGE=ghcr.io/owasp-ctf-test/score:from-file\n' > "$repo/.env"
  SCORE_IMAGE=ghcr.io/owasp-ctf-test/score:v9 run "$repo/deploy/aws-terraform/deploy.sh"
  [ "$status" -eq 0 ]
  grep -qx "docker pull --platform linux/amd64 ghcr.io/owasp-ctf-test/score:v9" "$CALLS"
}

@test "the repo-root .env supplies the scorer source from the deploy directory" {
  unset SCORE_IMAGE
  repo="$(fake_repo)"
  applied_stack_stubs 1
  printf 'SCORE_IMAGE=ignored\r\nexport SCORE_IMAGE = "ghcr.io/owasp-ctf-test/score:from-file" # event\r\n' > "$repo/.env"
  cd "$repo/deploy/aws-terraform"
  run ./deploy.sh
  echo "$output"
  [ "$status" -eq 0 ]
  grep -qx "docker pull --platform linux/amd64 ghcr.io/owasp-ctf-test/score:from-file" "$CALLS"
}

@test "--scorer-source overrides the shell and an invalid .env" {
  repo="$(fake_repo)"
  applied_stack_stubs 1
  printf 'SCORE_IMAGE="unterminated\n' > "$repo/.env"
  SCORE_IMAGE=ghcr.io/owasp-ctf-test/score:from-shell run "$repo/deploy/aws-terraform/deploy.sh" \
    --scorer-source ghcr.io/owasp-ctf-test/score:from-flag
  [ "$status" -eq 0 ]
  grep -qx "docker pull --platform linux/amd64 ghcr.io/owasp-ctf-test/score:from-flag" "$CALLS"
}

@test "exported SCORE_IMAGE does not require a readable .env" {
  repo="$(fake_repo)"
  applied_stack_stubs 1
  mkdir "$repo/.env"
  SCORE_IMAGE=ghcr.io/owasp-ctf-test/score:v9 run "$repo/deploy/aws-terraform/deploy.sh"
  [ "$status" -eq 0 ]
  grep -qx "docker pull --platform linux/amd64 ghcr.io/owasp-ctf-test/score:v9" "$CALLS"
}

@test "an explicitly empty exported SCORE_IMAGE falls back to .env" {
  repo="$(fake_repo)"
  applied_stack_stubs 1
  printf 'SCORE_IMAGE=ghcr.io/owasp-ctf-test/score:from-file\n' > "$repo/.env"
  SCORE_IMAGE="" run "$repo/deploy/aws-terraform/deploy.sh"
  echo "$output"
  [ "$status" -eq 0 ]
  grep -qx "docker pull --platform linux/amd64 ghcr.io/owasp-ctf-test/score:from-file" "$CALLS"
}

@test "a missing or empty .env scorer source is refused on a Secure Development stack" {
  unset SCORE_IMAGE
  repo="$(fake_repo)"
  applied_stack_stubs 1
  run "$repo/deploy/aws-terraform/deploy.sh"
  [ "$status" -ne 0 ]
  echo "$output" | grep -q 'nothing names the source'
  for entry in 'OTHER=value' 'SCORE_IMAGE=' 'SCORE_IMAGE=""' "SCORE_IMAGE=''"; do
    printf '%s\n' "$entry" > "$repo/.env"
    run "$repo/deploy/aws-terraform/deploy.sh"
    [ "$status" -ne 0 ]
    echo "$output" | grep -q 'nothing names the source'
  done
  [ ! -f "$repo/deploy/aws-terraform/image.auto.tfvars" ]
  [ -z "$(grep '^docker ' "$CALLS")" ]
}

@test "invalid .env values stop the deploy before any build without leaking the value" {
  unset SCORE_IMAGE
  repo="$(fake_repo)"
  applied_stack_stubs 1
  for entry in 'SCORE_IMAGE="LEAKunterminated' 'SCORE_IMAGE=${LEAKinterpolation}'; do
    printf '%s\n' "$entry" > "$repo/.env"
    run "$repo/deploy/aws-terraform/deploy.sh"
    [ "$status" -ne 0 ]
    echo "$output" | grep -q 'dotenv:.*SCORE_IMAGE'
    [ -z "$(echo "$output" | grep -F LEAK)" ]
  done
  [ ! -f "$repo/deploy/aws-terraform/image.auto.tfvars" ]
  [ -z "$(grep '^docker ' "$CALLS")" ]
}

@test "an unreadable .env stops even a dry run without any external call" {
  unset SCORE_IMAGE
  repo="$(fake_repo)"
  mkdir "$repo/.env"
  run "$repo/deploy/aws-terraform/deploy.sh" --dry-run
  [ "$status" -ne 0 ]
  echo "$output" | grep -q 'exists but cannot be read'
  [ ! -s "$CALLS" ]
}

@test "a dry run reads a single-quoted .env value without executing the file or tools" {
  unset SCORE_IMAGE
  repo="$(fake_repo)"
  printf "SCORE_IMAGE='ghcr.io/owasp-ctf-test/score:from-file'\n" > "$repo/.env"
  printf 'touch "%s"\n' "$repo/env-was-executed" >> "$repo/.env"
  run "$repo/deploy/aws-terraform/deploy.sh" --dry-run
  [ "$status" -eq 0 ]
  echo "$output" | grep -q 'docker pull --platform linux/amd64 ghcr.io/owasp-ctf-test/score:from-file'
  [ ! -e "$repo/env-was-executed" ]
  [ ! -f "$repo/deploy/aws-terraform/image.auto.tfvars" ]
  [ ! -s "$CALLS" ]
}

@test "a Secure Development stack with no scorer source is refused before any build" {
  repo="$(fake_repo)"
  applied_stack_stubs 1
  SCORE_IMAGE="" run "$repo/deploy/aws-terraform/deploy.sh"
  echo "$output"
  [ "$status" -ne 0 ]
  [ -z "$(grep '^docker build' "$CALLS")" ]
  echo "$output" | grep -q -- '--scorer-source'
}

@test "a quiz-only stack publishes the app alone and writes only app_image" {
  unset SCORE_IMAGE
  repo="$(fake_repo)"
  applied_stack_stubs 0
  printf 'SCORE_IMAGE="unterminated\n' > "$repo/.env"
  run "$repo/deploy/aws-terraform/deploy.sh"
  [ "$status" -eq 0 ]
  vars="$repo/deploy/aws-terraform/image.auto.tfvars"
  cat "$vars"
  [ -z "$(grep -E '^docker (pull|tag)' "$CALLS")" ]
  [ -z "$(grep -E '^(sync|scorer)_image' "$vars")" ]
  grep -q '^app_image = ' "$vars"
}

@test "a failed read of the sync repository output is refused, not taken as quiz-only" {
  # Fail-closed: read as "Secure Development is off", this would write an
  # image.auto.tfvars with no scorer or sync image.
  repo="$(fake_repo)"
  applied_stack_stubs 1 fail-sync-output
  run "$repo/deploy/aws-terraform/deploy.sh" --scorer-source ghcr.io/owasp-ctf-test/score:latest
  [ "$status" -ne 0 ]
  [ ! -f "$repo/deploy/aws-terraform/image.auto.tfvars" ]
  echo "$output" | grep -q 'ecr_sync_repository_url'
}

@test "--dry-run with a scorer source still makes no docker, aws or terraform call" {
  run "$SCRIPT" --dry-run --scorer-source ghcr.io/owasp-ctf-test/score:latest
  [ "$status" -eq 0 ]
  echo "$output" | grep -q 'docker pull --platform linux/amd64 ghcr.io/owasp-ctf-test/score:latest'
  [ ! -s "$CALLS" ]
}

# Review (#507): after the first push the local image also carries an ECR
# RepoDigests entry, and a --platform pull+push makes a single-platform
# manifest whose digest differs from the source's. Taking entry 0 could then
# pick the ECR one, change the mirror tag and push a duplicate.
@test "the scorer mirror tag comes from the source repository's digest, not another RepoDigests entry" {
  repo="$(fake_repo)"
  applied_stack_stubs 1 two-digests
  run "$repo/deploy/aws-terraform/deploy.sh" --scorer-source ghcr.io/owasp-ctf-test/score:latest
  echo "$output"
  [ "$status" -eq 0 ]
  grep -qx "docker push $ACCT_REGISTRY/owasp-ctf-scorer:mirror-${SOURCE_DIGEST:0:12}" "$CALLS"
}

# Review (#507): the entry has to START with the source repository. A
# substring match also takes a mirror whose name merely ends in it, listed
# ahead of the source's own entry.
@test "the scorer mirror tag ignores a RepoDigests entry that only ends in the source repository" {
  repo="$(fake_repo)"
  applied_stack_stubs 1 prefixed-mirror
  run "$repo/deploy/aws-terraform/deploy.sh" --scorer-source ghcr.io/owasp-ctf-test/score:latest
  echo "$output"
  [ "$status" -eq 0 ]
  grep -qx "docker push $ACCT_REGISTRY/owasp-ctf-scorer:mirror-${SOURCE_DIGEST:0:12}" "$CALLS"
}

# Review (#507): with no tag, the last colon is the registry port's, and
# stripping it left "localhost" — so no entry matched and the deploy failed.
@test "a scorer source with a registry port and no tag still finds its digest" {
  repo="$(fake_repo)"
  applied_stack_stubs 1 port-no-tag
  run "$repo/deploy/aws-terraform/deploy.sh" --scorer-source localhost:5000/owasp-ctf-test/score
  echo "$output"
  [ "$status" -eq 0 ]
  grep -qx "docker push $ACCT_REGISTRY/owasp-ctf-scorer:mirror-${SOURCE_DIGEST:0:12}" "$CALLS"
}

# Review (#507): describe-images fails both for "no such tag" and for an
# access or API error. Only the first means "publish it"; the second must stop
# before anything is built or pushed.
@test "an ECR read error stops the deploy before any build or push" {
  repo="$(fake_repo)"
  applied_stack_stubs 1 ecr-error
  run "$repo/deploy/aws-terraform/deploy.sh" --scorer-source ghcr.io/owasp-ctf-test/score:latest
  echo "$output"
  [ "$status" -ne 0 ]
  echo "$output" | grep -q "could not read ECR"
  [ -z "$(grep -E '^docker (build|push)' "$CALLS")" ]
}


# ---------------------------------------------------------------------------
# The dry-run redactor: scripts/lib/redact.sh, shared by both deploy scripts.
# ---------------------------------------------------------------------------

# Every secret shape the shared redactor must hide, run through redact_args.
# Each value is a distinctive string the output is then grepped for.
redact_shapes() {
  bash -c '. "$1"; redact_args \
    BETTER_AUTH_SECRET=LEAKsecret01 SCORER_TOKEN=LEAKtoken02 \
    REDIS_PASSWORD=LEAKpass03 GITHUB_APP_PRIVATE_KEY=LEAKpkey04 \
    SRH_CONNECTION_STRING=redis://:LEAKconn05@localhost:6379 \
    BASIC_AUTH=LEAKauth06 OPENAI_API_KEY=LEAKkey07 AWS_SECRET_ACCESS_KEY=LEAKkey08 \
    db_password=LEAKlower09 \
    EVENT_URL=https://admin:LEAKurl10@ctf.example.org/path \
    https://x-access-token:LEAKbare11@github.com/org/repo.git \
    BETTER_AUTH_URL=https://ctf.example.org GITHUB_APP_ID=4242 \
    --name /ctf/ADMIN_CLAIM_CODE_HASH --value LEAKssm13 \
    --platform linux/amd64 ghcr.io/org/score@sha256:abc123' _ "$REDACT_LIB"
}

@test "redactor: every secret shape is hidden" {
  run redact_shapes
  [ "$status" -eq 0 ]
  [ -z "$(echo "$output" | grep -oE 'LEAK[a-z]+[0-9]+')" ]
}

@test "redactor: names stay visible, and URL userinfo is masked to ***" {
  run redact_shapes
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF 'GITHUB_APP_PRIVATE_KEY=<redacted>'
  echo "$output" | grep -qF 'SRH_CONNECTION_STRING=<redacted>'
  echo "$output" | grep -qF 'BASIC_AUTH=<redacted>'
  echo "$output" | grep -qF 'db_password=<redacted>'
  echo "$output" | grep -qF 'EVENT_URL=https://***@ctf.example.org/path'
  echo "$output" | grep -qF 'https://***@github.com/org/repo.git'
  echo "$output" | grep -qF -- '--name /ctf/ADMIN_CLAIM_CODE_HASH --value <redacted>'
}

@test "redactor: harmless keys and arguments pass through untouched" {
  run redact_shapes
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF 'BETTER_AUTH_URL=https://ctf.example.org'
  echo "$output" | grep -qF 'GITHUB_APP_ID=4242'
  echo "$output" | grep -qF -- '--platform linux/amd64 ghcr.io/org/score@sha256:abc123'
}

@test "redactor: deploy.sh prints through the shared redactor and keeps none of its own" {
  grep -qF '. "$ROOT/scripts/lib/redact.sh"' "$SCRIPT"
  grep -qF 'DRY-RUN: $(redact_args "$@")' "$SCRIPT"
  [ -z "$(grep -nE '^[[:space:]]*redacted\(\)' "$SCRIPT")" ]
}

# --- the admin claim code (ADR 72) -------------------------------------------
#
# Terraform owns the parameter's EXISTENCE: an SSM SecureString holding a
# placeholder (version 1) that the app reads as unset. deploy.sh only writes
# the real hash, and only once the stack exists. It tells "never set" from
# "set" by the parameter's version — metadata, never a decrypting read. The
# code is printed once, after the write succeeded, and never reaches AWS.

claim_code_of() { printf '%s\n' "$1" | grep -oE '([0-9a-f]{4}-){7}[0-9a-f]{4}' | head -1; }

@test "after the bootstrap apply, a deploy still publishes the images and says how to set the code" {
  repo="$(fake_repo)"
  applied_stack_stubs 0 bootstrap
  run "$repo/deploy/aws-terraform/deploy.sh"
  echo "$output"
  [ "$status" -eq 0 ]
  grep -q '^app_image = ' "$repo/deploy/aws-terraform/image.auto.tfvars"
  [ -z "$(claim_code_of "$output")" ]
  [ -z "$(grep -E '^aws (ssm put-parameter|ecs update-service)' "$CALLS")" ]
  echo "$output" | grep -qF 'deploy.sh --skip-build --new-admin-code'
}

@test "--new-admin-code before the stack exists is refused, after the images" {
  repo="$(fake_repo)"
  applied_stack_stubs 0 bootstrap
  run "$repo/deploy/aws-terraform/deploy.sh" --new-admin-code
  [ "$status" -ne 0 ]
  echo "$output" | grep -qF 'terraform apply'
  [ -z "$(claim_code_of "$output")" ]
  [ -z "$(grep '^aws ssm put-parameter' "$CALLS")" ]
}

@test "a placeholder parameter gets the code, printed once, and the running app is rolled" {
  repo="$(fake_repo)"
  applied_stack_stubs 0
  CLAIM_PARAM_VERSION=1 run "$repo/deploy/aws-terraform/deploy.sh"
  [ "$status" -eq 0 ]
  code="$(claim_code_of "$output")"
  [ -n "$code" ]
  [ "$(printf '%s\n' "$output" | grep -cF "$code")" -eq 1 ]
  echo "$output" | grep -qF 'https://ctf.example.org/admin/claim'
  echo "$output" | grep -qF 'live once the new app deployment finishes'
  want="$(bash -c '. "$1"; claim_code_hash "$2"' _ "$ROOT/scripts/lib/claim-code.sh" "$code")"
  put="$(grep '^aws ssm put-parameter' "$CALLS")"
  echo "$put" | grep -qF -- '--type SecureString'
  echo "$put" | grep -qF -- '--key-id arn:aws:kms:us-east-1:123456789012:key/fixture'
  echo "$put" | grep -qF -- '--name /owasp-ctf/ADMIN_CLAIM_CODE_HASH'
  echo "$put" | grep -qF -- '--overwrite'
  [ -z "$(grep -F "$code" "$CALLS")" ]
  put_at="$(grep -n '^aws ssm put-parameter' "$CALLS" | head -1 | cut -d: -f1)"
  roll_at="$(grep -n '^aws ecs update-service' "$CALLS" | head -1 | cut -d: -f1)"
  [ -n "$roll_at" ]
  [ "$put_at" -lt "$roll_at" ]
  echo "$put" | grep -qF -- "--value $want"
}

@test "a placeholder parameter on a stack whose app service is not created yet skips the roll" {
  repo="$(fake_repo)"
  applied_stack_stubs 0
  CLAIM_PARAM_VERSION=1 APP_SERVICE_ACTIVE=0 run "$repo/deploy/aws-terraform/deploy.sh"
  [ "$status" -eq 0 ]
  [ -n "$(claim_code_of "$output")" ]
  grep -q '^aws ecs describe-services' "$CALLS"
  [ -z "$(grep '^aws ecs update-service' "$CALLS")" ]
}

# DescribeParameters pages, and --query runs per page: an empty page before
# the match must not turn a placeholder into "could not read the version".
@test "a paged version lookup (an empty page, then version 1) still writes the code" {
  repo="$(fake_repo)"
  applied_stack_stubs 0
  CLAIM_PARAM_VERSION="$(printf '\n\t1')" run "$repo/deploy/aws-terraform/deploy.sh"
  [ "$status" -eq 0 ]
  grep -q '^aws ssm put-parameter' "$CALLS"
  [ -n "$(claim_code_of "$output")" ]
}

@test "the version lookup asks for every page's versions, not page-local index 0" {
  repo="$(fake_repo)"
  applied_stack_stubs 0
  run "$repo/deploy/aws-terraform/deploy.sh"
  [ "$status" -eq 0 ]
  grep '^aws ssm describe-parameters' "$CALLS" | grep -qF -- "--query Parameters[].Version"
}

@test "two versions for one name are refused, not guessed" {
  repo="$(fake_repo)"
  applied_stack_stubs 0
  CLAIM_PARAM_VERSION="$(printf '2\t3')" run "$repo/deploy/aws-terraform/deploy.sh" --new-admin-code
  [ "$status" -ne 0 ]
  [ -z "$(grep '^aws ssm put-parameter' "$CALLS")" ]
  echo "$output" | grep -qF 'could not read the version'
}

@test "a set parameter is left alone: nothing written, no code" {
  repo="$(fake_repo)"
  applied_stack_stubs 0
  CLAIM_PARAM_VERSION=3 run "$repo/deploy/aws-terraform/deploy.sh"
  [ "$status" -eq 0 ]
  [ -z "$(claim_code_of "$output")" ]
  [ -z "$(grep -E '^aws (ssm put-parameter|ecs update-service)' "$CALLS")" ]
}

@test "an applied stack that predates the parameter says to apply, and writes nothing" {
  repo="$(fake_repo)"
  applied_stack_stubs 0
  CLAIM_PARAM_VERSION=None run "$repo/deploy/aws-terraform/deploy.sh"
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF 'terraform apply'
  [ -z "$(claim_code_of "$output")" ]
  [ -z "$(grep '^aws ssm put-parameter' "$CALLS")" ]
}

@test "--new-admin-code overwrites a set parameter, then rolls the app" {
  repo="$(fake_repo)"
  applied_stack_stubs 0
  CLAIM_PARAM_VERSION=3 run "$repo/deploy/aws-terraform/deploy.sh" --new-admin-code
  [ "$status" -eq 0 ]
  [ -n "$(claim_code_of "$output")" ]
  echo "$output" | grep -qF -- './deploy/aws-terraform/deploy.sh --skip-build --new-admin-code'
  grep '^aws ssm put-parameter' "$CALLS" | grep -qF -- '--overwrite'
  grep '^aws ecs update-service' "$CALLS" | grep -qF -- '--cluster owasp-ctf --service app --force-new-deployment'
}

@test "with --apply the code is written after the apply, and the roll comes last" {
  repo="$(fake_repo)"
  applied_stack_stubs 0
  CLAIM_PARAM_VERSION=3 run "$repo/deploy/aws-terraform/deploy.sh" --new-admin-code --apply
  [ "$status" -eq 0 ]
  apply_at="$(grep -n '^terraform .*apply' "$CALLS" | head -1 | cut -d: -f1)"
  put_at="$(grep -n '^aws ssm put-parameter' "$CALLS" | head -1 | cut -d: -f1)"
  roll_at="$(grep -n '^aws ecs update-service' "$CALLS" | head -1 | cut -d: -f1)"
  [ -n "$apply_at" ]
  [ -n "$put_at" ]
  [ -n "$roll_at" ]
  [ "$apply_at" -lt "$put_at" ]
  [ "$put_at" -lt "$roll_at" ]
}

@test "a failed service check stops the deploy, keeps the printed code, and says activation is pending" {
  repo="$(fake_repo)"
  applied_stack_stubs 0
  CLAIM_PARAM_VERSION=3 DESCRIBE_SERVICES_FAIL=1 run "$repo/deploy/aws-terraform/deploy.sh" --new-admin-code
  [ "$status" -ne 0 ]
  code="$(claim_code_of "$output")"
  [ -n "$code" ]
  [ "$(printf '%s\n' "$output" | grep -cF "$code")" -eq 1 ]
  echo "$output" | grep -qF 'activation is still'
  [ -z "$(grep '^aws ecs update-service' "$CALLS")" ]
  echo "$output" | grep -qF -- '--force-new-deployment'
}

# The hash is already stored when the roll fails, so that hash is the one the
# next app task reads: losing the code here would leave a box nobody can
# claim with a bootstrap code until the next --new-admin-code.
@test "a failed roll after the SSM write still prints the code once and says activation is pending" {
  repo="$(fake_repo)"
  applied_stack_stubs 0
  CLAIM_PARAM_VERSION=3 UPDATE_SERVICE_FAIL=1 run "$repo/deploy/aws-terraform/deploy.sh" --new-admin-code
  [ "$status" -ne 0 ]
  grep -q '^aws ssm put-parameter' "$CALLS"
  grep -q '^aws ecs update-service' "$CALLS"
  echo "$output" | grep -qF 'activation is still'
  echo "$output" | grep -qF -- 'aws ecs update-service --region us-east-1 --cluster owasp-ctf --service app --force-new-deployment'
  code="$(claim_code_of "$output")"
  [ -n "$code" ]
  [ "$(printf '%s\n' "$output" | grep -cF "$code")" -eq 1 ]
}

@test "--dry-run --new-admin-code calls nothing and prints no code" {
  run "$SCRIPT" --dry-run --new-admin-code
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF -- '--name <ssm_prefix>/ADMIN_CLAIM_CODE_HASH --value <redacted>'
  echo "$output" | grep -qF -- '--force-new-deployment'
  [ -z "$(claim_code_of "$output")" ]
  [ ! -s "$CALLS" ]
}

@test "the version check never decrypts" {
  repo="$(fake_repo)"
  applied_stack_stubs 0
  run "$repo/deploy/aws-terraform/deploy.sh"
  [ "$status" -eq 0 ]
  grep -q '^aws ssm describe-parameters' "$CALLS"
  [ -z "$(grep -E 'get-parameter|--with-decryption' "$CALLS")" ]
}

@test "a failed version check stops the deploy instead of reading it as unset" {
  repo="$(fake_repo)"
  applied_stack_stubs 0
  CLAIM_PARAM_VERSION=fail run "$repo/deploy/aws-terraform/deploy.sh"
  [ "$status" -ne 0 ]
  echo "$output" | grep -qF 'ADMIN_CLAIM_CODE_HASH'
  [ -z "$(grep '^aws ssm put-parameter' "$CALLS")" ]
}

# The scorer is mirrored, never built here, so its age is only visible through
# the revision label scorer/Dockerfile stamps (scripts/lib/scorer-revision.sh).
# A stale one warns and the deploy carries on: an old scorer is a reason to
# look, not proof the deploy is wrong.
scorer_history() {
  mkdir -p "$1/scorer"
  echo one > "$1/scorer/serve.js"
  git -C "$1" add scorer
  git -C "$1" commit -qm scorer-one --no-gpg-sign
  git -C "$1" rev-parse HEAD
}

@test "a scorer image built before a scorer/ change warns, naming both commits" {
  repo="$(fake_repo)"
  old="$(scorer_history "$repo")"
  echo two > "$repo/scorer/serve.js"
  git -C "$repo" commit -qam scorer-two --no-gpg-sign
  new="$(git -C "$repo" rev-parse --short=12 HEAD)"
  applied_stack_stubs 1
  run env STUB_SCORER_REV="$old" "$repo/deploy/aws-terraform/deploy.sh" --scorer-source ghcr.io/owasp-ctf-test/score:latest
  echo "$output"
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "WARN: ghcr.io/owasp-ctf-test/score:latest is older than the scorer code"
  echo "$output" | grep -qF "built from ${old:0:12}; this checkout is $new"
}

@test "a scorer image built from the current scorer/ deploys without a warning" {
  repo="$(fake_repo)"
  old="$(scorer_history "$repo")"
  applied_stack_stubs 1
  run env STUB_SCORER_REV="$old" "$repo/deploy/aws-terraform/deploy.sh" --scorer-source ghcr.io/owasp-ctf-test/score:latest
  [ "$status" -eq 0 ]
  [ -z "$(printf '%s\n' "$output" | grep -F 'org.opencontainers.image.revision')" ]
  [ -z "$(printf '%s\n' "$output" | grep -F 'older than the scorer code')" ]
}

@test "a scorer image with no revision label warns that its age is unknown" {
  repo="$(fake_repo)"
  applied_stack_stubs 1
  run "$repo/deploy/aws-terraform/deploy.sh" --scorer-source ghcr.io/owasp-ctf-test/score:latest
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "carries no org.opencontainers.image.revision label"
}

@test "an unreadable scorer label is reported, not read as a missing one" {
  repo="$(fake_repo)"
  applied_stack_stubs 1 label-unreadable
  run "$repo/deploy/aws-terraform/deploy.sh" --scorer-source ghcr.io/owasp-ctf-test/score:latest
  [ "$status" -eq 0 ]
  [ -z "$(printf '%s\n' "$output" | grep -F 'carries no')" ]
  echo "$output" | grep -qF "could not read ghcr.io/owasp-ctf-test/score:latest's build revision"
}

@test "a dry run names the scorer age check without running docker" {
  repo="$(fake_repo)"
  run "$repo/deploy/aws-terraform/deploy.sh" --dry-run --scorer-source ghcr.io/owasp-ctf-test/score:latest
  [ "$status" -eq 0 ]
  echo "$output" | grep -qF "DRY-RUN: compare ghcr.io/owasp-ctf-test/score:latest's org.opencontainers.image.revision label with scorer/"
}
