#!/usr/bin/env bash
#
# Prints the value for the scorer image's SCORER_BUILD_REV build arg:
#   --build-arg SCORER_BUILD_REV=$(scripts/scorer-build-rev.sh)
#
# HEAD, but only when scorer/ matches it. The deploy scripts trust the label
# to say which scorer code the image holds (scripts/lib/scorer-revision.sh),
# and HEAD does not say that while scorer/ has uncommitted or untracked
# changes: the image would carry them under a commit that lacks them. Then
# this prints nothing, so the image has no label and every deploy warns that
# its age is unknown. Ignored paths (the private scorer/rubric/) are left out.
#
# Always exits 0 with diagnostics on stderr: it runs inside $(...), where a
# failure would not stop the build anyway.
set -u

if ! root="$(git rev-parse --show-toplevel 2>/dev/null)"; then
  echo "scorer-build-rev: not a git checkout — building with no revision label." >&2
  exit 0
fi
if ! status="$(git -C "$root" status --porcelain --untracked-files=all -- scorer/ 2>/dev/null)"; then
  echo "scorer-build-rev: could not read scorer/'s git status — building with no revision label." >&2
  exit 0
fi
if [ -n "$status" ]; then
  echo "scorer-build-rev: scorer/ has uncommitted changes, so HEAD does not describe this build." >&2
  echo "  Building with no revision label; deploys will warn that its age is unknown." >&2
  echo "  Commit or stash the scorer/ changes, then rebuild, to stamp it." >&2
  exit 0
fi
git -C "$root" rev-parse HEAD
