- **Added: recent-solves feed on the projector leaderboard (#542).** The
  `?display=1` projector view now shows the five newest team solves beneath
  the top ten, refreshed every 15 seconds via `GET /api/board/recent-solves`
  (launch-locked like `/api/board/items`). Fresh solves from Classic, Quiz,
  and Secure Development are recorded fail-open, team names are resolved at
  display time so renames appear immediately, and hidden, disabled,
  disbanded-team, or story-locked entries are omitted. Master reset clears the
  feed.
