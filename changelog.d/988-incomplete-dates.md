- **Fixed: a half-typed date no longer clears an admin schedule or changes a
  release time (#988).** Leaving **Scoring opens** or another schedule field
  with a part missing puts the stored time back and says so, instead of saving
  it as blank, which un-launched a running event. In a Jeopardy challenge,
  typing a new year into **Release at** keeps that year instead of storing
  19xx, and **Save changes** waits until the date is complete or empty.
