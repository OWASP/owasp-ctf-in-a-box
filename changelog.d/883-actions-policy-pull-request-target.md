- **Fixed: Secure Development scoring on public forks (#883).** GitHub blocks
  `pull_request_target` on public repositories without an Actions policy, so
  contestant PRs scored nothing after launch. `./setup/ctf-setup.sh org` now
  creates the policy, and `doctor` fails without it or when another policy
  blocks the event. **Breaking:** an event that is already provisioned does not
  get the policy from `upgrade`: run `./setup/ctf-setup.sh org` before launch.
  After launch, run it and have each affected PR push again.
