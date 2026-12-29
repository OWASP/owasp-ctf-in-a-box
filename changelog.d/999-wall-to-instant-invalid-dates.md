- **Fixed: reject impossible calendar dates and out-of-range times in `wallToInstant` (#999).**
  Dates and times that `Date.UTC` would silently roll over (such as
  `2026-02-29T12:00`, `2026-04-31T12:00`, month `13`, or hour `25`) now return
  `null` from `wallToInstant` and `incomplete` from `readWallInput` instead of
  converting to a different date or time.
