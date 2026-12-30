- **Fixed: pushing again while a pull request is being scored no longer leaves
  both pushes unscored (#994).** The new push cancels the first run, and the
  cooldown then refused the new push too. The cooldown now starts only after a
  run that posted a result, so a run that was cancelled, failed or could not
  pull the scorer image does not start one. Whatever made a run fail still has
  to be fixed. Setting the cooldown to `0` now also lifts one that is already
  running. The scorer's run log no longer shows how many challenges are
  patched; the PR comment does. Run `./setup/ctf-setup.sh upgrade` to bring
  existing forks to scoring workflow version 5.
