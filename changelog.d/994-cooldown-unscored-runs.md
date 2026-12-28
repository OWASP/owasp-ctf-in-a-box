- **Fixed: pushing again while a pull request is being scored no longer leaves
  both pushes unscored (#994).** The new push cancels the first run, and the
  cooldown then refused the new push too. The cooldown now starts only after a
  run that gave a result, so a push after a cancelled or failed run, or one
  that could not pull the scorer image, is scored. Run
  `./setup/ctf-setup.sh upgrade` to bring existing forks to scoring workflow
  version 5.
