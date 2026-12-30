- **Fixed: quiz team totals no longer drop a member whose read failed (#1002).**
  When one member's team-answers read came back with an error, that member was
  counted as having answered nothing, so the team's quiz points came out lower
  than they were and the admin metrics still looked healthy. The read now fails
  loudly instead, the same way the classic team totals read already does, so a
  wrong number is never shown as if it were right.
