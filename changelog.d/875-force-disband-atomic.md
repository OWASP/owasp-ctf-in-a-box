- **Fixed: the admin Disband team action can no longer strand players on a
  deleted team (#875).** It read the team's members and deleted the team in
  two separate steps, without checking either for a Redis error, so a failed
  read or a player joining in between left players on a team that no longer
  existed, and the action still reported success. It is now one atomic step:
  a Redis error refuses the disband with nothing changed.
