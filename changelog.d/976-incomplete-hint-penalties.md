- **Fixed: reject incomplete hint penalty records in standings CSV exports (#976).**
  The team standings CSV download (`GET /api/admin/metrics?format=teams-csv`) now
  returns `503` when the hint-spend hash is missing, truncated, or contains an
  invalid entry instead of exporting inflated net points. The live leaderboard
  keeps its existing fail-open behavior.
