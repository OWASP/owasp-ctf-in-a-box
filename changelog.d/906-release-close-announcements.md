- **Added: Discord posts for scheduled Jeopardy releases and the scoring close (#906).**
  `/admin` → Event → Discord announcements has two new switches, both off by
  default. **Scheduled Jeopardy releases** posts one message per wave when
  challenges with a release time go live, naming each one with its category
  and points; a story step still locked behind an earlier step is counted,
  never named. Releases that passed before the switch was on, or while the
  event was not live, are never posted. **Scoring closed** posts "Scoring is
  closed" with a leaderboard link when the scheduled end passes; a manual
  freeze is never reported as a close. A box with the release switch off does
  no extra work.
