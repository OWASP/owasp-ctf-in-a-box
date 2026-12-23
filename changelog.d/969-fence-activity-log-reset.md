### Security & Operations
- Fence `ctf:activity:log` writes in both the web app and sync worker against `ctf:admin:settings`'s `resetAt` epoch via an atomic Lua `EVAL`, dropping any in-flight activity entry timed before a master reset while preserving the fail-open contract (#969).
