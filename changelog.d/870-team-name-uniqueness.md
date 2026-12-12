- **Fixed: team names stay unique when a team renames (#870).** A renamed
  team's new name is now reserved, so no other team can rename to it or be
  created with it, and its old name is free for a new team to take. A team
  renamed before this upgrade keeps its current name unprotected until it
  renames again; nothing needs to be done otherwise.
