- **Fixed: scores keep arriving after the GitHub App is reinstalled (#1004).**
  `sync` finds the App's new installation at its next polls. Before, it kept
  using the old one and no score reached the board until it was restarted. An
  installation pinned with `GITHUB_APP_INSTALLATION_ID` still has to be
  updated by hand.
