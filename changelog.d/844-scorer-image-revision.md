- **Added: the deploy scripts warn when the scorer image is older than the code (#844).**
  The scorer image now carries the commit it was built from
  (`--build-arg SCORER_BUILD_REV=$(scripts/scorer-build-rev.sh)`, in every build
  command in the docs). `deploy/fly/deploy.sh` and
  `deploy/aws-terraform/deploy.sh` read it from the image they mirror and
  print a warning naming both commits when `scorer/` has changed since, and
  one saying the image's age is unknown when it has no such label. The
  revision is HEAD only while `scorer/` matches it; a build from uncommitted
  `scorer/` changes gets no label. The deploy still runs; rebuild and push
  `SCORE_IMAGE` when it warns. Images built before this release carry no label
  and warn until rebuilt.
