- **Fixed: sync refuses a score whose target is not its repo's (#871).** A
  score comment is credited only to the target of the repo it was posted in.
  One naming another target, which happens when a scoring workflow is copied
  into a repo with `<TARGET>` unchanged, now counts as dropped, and `/admin`'s
  last drop reads `scores target <x>, not <y>`: fix that repo's workflow and
  re-run the affected PRs. A score held for an unlinked author that was
  misfiled this way before upgrading is dropped when it would be released,
  never scored.
