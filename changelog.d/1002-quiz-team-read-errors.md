- **Fixed: quiz team totals no longer drop a member whose read failed (#1002).**
  When one member's team-answers read came back with an error, that member was
  counted as having answered nothing, so the team's quiz points came out lower
  than they were and the admin metrics still looked healthy. The read now fails
  loudly instead, the same way the classic team totals read already does.

  The admin metrics endpoint reports that failure rather than answering with the
  lower number. The live team leaderboard logs it and leaves quiz points out of
  its totals until the read succeeds, so a team's displayed total can be lower
  than its real one while the read is failing.
