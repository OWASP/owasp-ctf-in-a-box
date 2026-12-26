// Shared vocabulary for the projector board's recent-solves feed.
// Dependency-free on purpose, like activity-keys.ts and classic-keys.ts: the
// display component imports the types and labels without pulling in
// `server-only` or Upstash.

/** Newest-first sorted set of recent solve ids (score = solve epoch ms). */
export const RECENT_SOLVES_KEY = "ctf:feed:recent-solves";

/** Hash of solve id -> the stored event. Split from the sorted set so an event
 *  can be identified (and therefore deduplicated) by team + item while its
 *  payload carries the team id and incarnation whose display name is resolved
 *  at read time. */
export const RECENT_SOLVES_DATA_KEY = "ctf:feed:recent-solves:data";

/** Set of solve ids already announced in the current event run. Separate from
 *  the 50-entry sorted set so evicting an older line from the display window
 *  never lets a teammate's later solve of the same item announce it again.
 *  Under `ctf:feed:*` and cleared atomically with the generation bump on
 *  master reset. */
export const RECENT_SOLVES_SEEN_KEY = "ctf:feed:recent-solves:seen";

/** The reset-generation fence for the feed. A writer captures this before a
 *  solve is scored and its Lua write only lands while the value is unchanged,
 *  so a solve in flight across a master reset cannot repopulate the fresh
 *  event. Lives outside `ctf:feed:*` so the reset's prefix sweep cannot delete
 *  the value the atomic reset script is about to advance. */
export const RECENT_SOLVES_GENERATION_KEY = "ctf:admin:feed-generation";

/** How many events the sorted set (and its data hash) retains. The response
 *  only returns `RECENT_SOLVES_LIMIT`. Bounded on every write. */
export const RECENT_SOLVES_MAX = 50;

/** How many lines the projector shows. */
export const RECENT_SOLVES_LIMIT = 5;

export type RecentSolveModule = "classic" | "quiz" | "secure-development";

/** What the public route and the projector receive. Deliberately has nowhere
 *  to put a player id, a login, an internal challenge id, an app id, a team
 *  slug, or an activity type: the server builds it field by field from the
 *  stored event plus the current team name and public challenge metadata. */
export type RecentSolveItem = {
  team: string;
  title: string;
  module: RecentSolveModule;
  points: number;
  /** Solve time, ISO. */
  at: string;
};

export const RECENT_SOLVE_MODULE_LABELS: Record<RecentSolveModule, string> = {
  classic: "Classic",
  quiz: "Quiz",
  "secure-development": "Secure Dev",
};
