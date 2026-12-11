- **Fixed: Secure Development scoring on public forks (#883).** GitHub blocks
  `pull_request_target` on public repositories without an Actions policy, so
  contestant PRs scored nothing after launch. `ctf-setup.sh org` now creates
  the policy and `doctor` fails without it. On an event that is already
  provisioned, run `ctf-setup.sh org` before launch; after launch, run it and
  have each affected PR push again.
