- **Fixed: fence `ctf:activity:log` writes against `resetAt` (#969).**
  Both the web app and sync worker now append activity entries via an atomic Lua
  `EVAL` that checks `ctf:admin:settings`'s `resetAt` epoch, dropping in-flight
  entries timed before a master reset while preserving the fail-open contract.
