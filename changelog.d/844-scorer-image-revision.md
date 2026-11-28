- **Added: the deploy scripts warn when the scorer image is older than the code (#844).**
  The scorer image now carries the commit it was built from
  (`--build-arg SCORER_BUILD_REV=$(git rev-parse HEAD)`, in every build
  command in the docs). `deploy/fly/deploy.sh` and
  `deploy/aws-terraform/deploy.sh` read it from the image they mirror and
  print a warning naming both commits when `scorer/` has changed since, or
  when the image has no such label. The deploy still runs; rebuild and push
  `SCORE_IMAGE` when it warns. Images built before this release carry no label
  and warn until rebuilt.
