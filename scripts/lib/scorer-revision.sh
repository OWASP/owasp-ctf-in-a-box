# shellcheck shell=bash
# Is the scorer image as new as the scorer code being deployed?
#
# The deploy scripts build the app and sync from the checkout but MIRROR the
# scorer from SCORE_IMAGE, which an organizer builds and pushes by hand
# (docs/scorer.md). Nothing ties the two together, so a box can run app and
# sync from main beside a scorer built months earlier. The image carries the
# commit it was built from in its org.opencontainers.image.revision label
# (scorer/Dockerfile, the SCORER_BUILD_REV build arg); these helpers read that
# label and compare it with the checkout.
#
# Warn-only, never a refusal: an image built from a fork, from a commit this
# clone has not fetched, or before the label existed is a reason to look, not
# proof the deploy is wrong. Sourced by deploy/fly/deploy.sh and
# deploy/aws-terraform/deploy.sh; bash 3.2 compatible, no jq.

SCORER_REVISION_LABEL="org.opencontainers.image.revision"

# scorer_label_revision: read the revision label out of the JSON that
# `docker buildx imagetools inspect --format '{{json .Image}}'` prints, on
# stdin. Prints the value, or nothing when the image has no such label. For a
# multi-platform index the JSON holds one config per platform; the first label
# wins, since every platform of one build carries the same commit.
scorer_label_revision() {
  sed -n 's/.*"org\.opencontainers\.image\.revision": *"\([^"]*\)".*/\1/p' | head -n 1
}

# scorer_revision_check <image-revision> <repo-root> <image-name>
#
# Prints a WARN block (to stdout; callers route it to stderr) when the image's
# revision is empty, unknown to the checkout, or older than the checkout's
# scorer/ tree. Prints nothing when scorer/ is identical. Always returns 0.
#
# The comparison is against the WORKING TREE, not just HEAD, so uncommitted
# scorer/ edits count as changes the image cannot contain.
scorer_revision_check() {
  local image_rev="$1" root="$2" image="$3" head changed untracked files

  if [ -z "$image_rev" ]; then
    echo "WARN: $image carries no $SCORER_REVISION_LABEL label, so nothing"
    echo "      says which commit it was built from or whether it is older"
    echo "      than scorer/ here. Rebuild it with the label:"
    scorer_revision_rebuild_hint "$image"
    return 0
  fi

  if ! head="$(git -C "$root" rev-parse --short=12 HEAD 2>/dev/null)"; then
    echo "NOTE: $image was built from $image_rev; this is not a git checkout,"
    echo "      so it cannot be compared with scorer/ here."
    return 0
  fi

  if ! git -C "$root" cat-file -e "${image_rev}^{commit}" 2>/dev/null; then
    echo "WARN: $image was built from $image_rev, a commit this checkout"
    echo "      ($head) does not have, so it cannot tell whether scorer/ has"
    echo "      changed since. Fetch, or rebuild the image from this checkout:"
    scorer_revision_rebuild_hint "$image"
    return 0
  fi

  # Untracked, non-ignored files count too: the Dockerfile COPYs scorer/src
  # and the entrypoints whole, so a new file there is code the image lacks.
  # Ignored paths (the private scorer/rubric/) are left out.
  changed="$(git -C "$root" diff --name-only "$image_rev" -- scorer/ 2>/dev/null || true)"
  untracked="$(git -C "$root" ls-files --others --exclude-standard -- scorer/ 2>/dev/null || true)"
  if [ -z "$changed" ] && [ -z "$untracked" ]; then
    return 0
  fi

  files="$(printf '%s\n%s\n' "$changed" "$untracked" | grep -c . || true)"
  echo "WARN: $image is older than the scorer code being deployed."
  echo "      It was built from ${image_rev:0:12}; this checkout is $head, and"
  echo "      $files file(s) under scorer/ differ. The box and every fork's"
  echo "      scoring CI will run the old scorer until it is rebuilt and pushed:"
  scorer_revision_rebuild_hint "$image"
  return 0
}

# True when imagetools' {{json .Image}} printed a platform map
# ({"linux/amd64": {...}, ...}) rather than one image config: its top-level
# keys are platforms, and a config's top-level keys never contain a slash.
scorer_json_is_platform_map() {
  case "$(printf '%s\n' "$1" | sed -n 2p)" in
    *'/'*'": {'*) return 0 ;;
  esac
  return 1
}

# A digest-pinned reference (repo@sha256:...) is not a valid --tag, so the
# hint builds a tag in that repository and says SCORE_IMAGE must follow it.
# The build-rev script stamps HEAD only while scorer/ matches it.
scorer_revision_rebuild_hint() {
  local target="$1"
  case "$target" in
    *@*)
      target="${target%@*}"
      case "${target##*/}" in *:*) ;; *) target="$target:latest" ;; esac
      ;;
  esac
  echo "        docker buildx build --platform linux/amd64 --provenance=false --sbom=false \\"
  echo "          --build-arg SCORER_BUILD_REV=\$(scripts/scorer-build-rev.sh) -t $target --output type=registry,oci-mediatypes=false scorer/"
  echo "      (from a committed scorer/; a private-rubric image also needs --build-arg RUBRIC_DIR=rubric)"
  if [ "$target" != "$1" ]; then
    echo "      $1 is pinned by digest: after the push, point SCORE_IMAGE at $target."
  fi
}
