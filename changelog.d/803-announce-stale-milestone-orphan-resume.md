- **Fixed: no Discord time check after the close, and no "resumed" for a pause that never posted (#803).**
  A remaining-time check carries the time left from the moment it was queued,
  and the retry backoff can hold a failed one for up to about 50 minutes; one
  still waiting when scoring closes is now dropped instead of posting a
  countdown to a closed window. Turning the pause switch off, or clearing the
  webhook, before a queued pause posts now also forgets the resume that pause
  owed, so a later unfreeze no longer announces "Scoring resumed" for a hold
  the channel never heard about. Launch, pause and resume posts were already
  kept in order.
