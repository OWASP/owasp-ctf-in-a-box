// The team's scoring picture on the profile page: rank, net points, and each
// member's own contribution — the answer to "who has done what", which the
// roster chips in TeamCard deliberately don't carry (they're membership
// controls, not a scoreboard).
//
// Presentational Server Component: the profile page builds the standing and
// member entries from the SAME leaderboard pipeline the public board uses
// (getLeaderboard → withModuleContributions → withTeamStandings →
// withHintPenalties, see profile/team-standing.ts — defaultFold's order minus
// withModuleSeries, which builds chart series and adds no points), so this
// panel can never disagree with the team's public
// row. A member with no scores yet still gets a row — a full roster with an
// honest zero beats a list that silently omits teammates.

import { adjustmentLabel } from "@/lib/leaderboard/adjustment-label";
import { hintPriceTag } from "@/lib/hint-defaults";
import { Avatar } from "@/components/leaderboard-chrome";
import type { LeaderboardEntry, TeamStanding } from "@/lib/leaderboard/types";
import { moduleVerb } from "@/components/progress/progress-row";

/** Each module's own noun for a completed item, from the shared vocabulary
 *  every progress surface reads, so two modules never both read "solved". */
function memberSummary(entry: LeaderboardEntry | null): string | null {
  if (!entry?.modules) return null;
  const parts = Object.entries(entry.modules)
    .filter(([, p]) => p && p.completed > 0)
    .map(([id, p]) => `${p!.completed} ${moduleVerb(id)}`);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** Gross points before row-level hint penalties and team-only adjustments, or
 *  null when a 0 floor hides how much was actually earned. */
function grossPoints(row: {
  points: number;
  patched?: number;
  hintPenalty?: number;
  adjustment?: number;
  modules?: LeaderboardEntry["modules"];
}): number | null {
  const penalty = row.hintPenalty ?? 0;
  const adjustment = row.adjustment ?? 0;
  const preAdjust = row.points - adjustment;
  // When neither floor clamped, reversing penalty/adjustment is exact on every
  // board shape (including partial modules on upstash).
  if (row.points > 0 && preAdjust > 0) return preAdjust + penalty;
  if (row.points === 0 && penalty === 0 && adjustment === 0) return 0;
  // Otherwise a Math.max(0, ...) floor may have clamped; fall back to gross
  // module blocks only when they cover every completed source.
  const mods = Object.values(row.modules ?? {});
  const hasCompleteModules =
    mods.length > 0 && (Boolean(row.modules?.["secure-development"]) || !row.patched);
  if (hasCompleteModules) return mods.reduce((n, m) => n + (m?.points ?? 0), 0);
  return null;
}

export default function TeamProgress({
  standing,
  memberEntries,
  viewerId,
}: {
  standing: TeamStanding;
  /** One entry per roster member, in roster order; null when that member has
   *  no scored activity yet. */
  memberEntries: { playerId: string; name: string; image: string | null; entry: LeaderboardEntry | null }[];
  /** The signed-in player's id, for the "you" marker. */
  viewerId: string;
}) {
  const rows = [...memberEntries].sort((a, b) => (b.entry?.points ?? 0) - (a.entry?.points ?? 0));
  const memberSum = rows.reduce((n, r) => n + (r.entry?.points ?? 0), 0);
  // Compare gross solve points rather than net totals so team-only adjustments
  // and floored member hint penalties never fabricate or hide shared-solve dedupe.
  const memberGrosses = rows.map((r) => (r.entry ? grossPoints(r.entry) : 0));
  const teamGross = grossPoints(standing);
  const memberGrossSum = memberGrosses.every((g): g is number => g !== null)
    ? memberGrosses.reduce((n, g) => n + g, 0)
    : null;
  const showDedupeNote =
    rows.length > 1 && teamGross !== null && memberGrossSum !== null && memberGrossSum > teamGross;
  const hasTeamAdjustment = typeof standing.adjustment === "number" && standing.adjustment !== 0;

  return (
    <section
      aria-label="Team progress"
      className="ds-card rounded-lg border border-white/[0.06] bg-[#16162a] p-5"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-400">
          Team progress
        </h2>
        <p className="font-mono text-sm tabular-nums">
          {standing.rank > 0 && <span className="text-[#14b8a6]">#{standing.rank}</span>}
          <span className="ml-2 font-bold text-white">
            {standing.points.toLocaleString("en-US")} pts
          </span>
          {typeof standing.hintPenalty === "number" && standing.hintPenalty > 0 && (
            <span className="ml-2 text-xs text-[#d4a017]">{hintPriceTag(standing.hintPenalty)} on hints</span>
          )}
          {typeof standing.adjustment === "number" && standing.adjustment !== 0 && (
            <span className="ml-2 text-xs text-[#d4a017]">{adjustmentLabel(standing.adjustment)}</span>
          )}
        </p>
      </div>

      <ul className="mt-4 flex flex-col">
        {rows.map(({ playerId, name, image, entry }) => (
          <li
            key={playerId}
            className="flex items-center gap-3 border-b border-white/[0.04] py-2 last:border-b-0"
          >
            <Avatar name={name} image={image} size={28} />
            <div className="min-w-0 flex-1">
              <p className="truncate font-mono text-sm text-white">
                <bdi>{name}</bdi>
                {playerId === viewerId && (
                  <span className="ml-2 text-[10px] uppercase tracking-wide text-[#2563eb]">you</span>
                )}
                {playerId === standing.captain && (
                  <span className="ml-2 text-[10px] uppercase tracking-wide text-[#d4a017]">captain</span>
                )}
              </p>
              {memberSummary(entry) && (
                <p className="truncate text-xs text-muted">{memberSummary(entry)}</p>
              )}
            </div>
            <p className="flex-none font-mono text-sm font-semibold tabular-nums text-white">
              {(entry?.points ?? 0).toLocaleString("en-US")}
              <span className="ml-1 text-xs font-normal text-muted">pts</span>
            </p>
          </li>
        ))}
      </ul>

      {/* Team totals fold the UNION of members' solves — a flag two members
          both solve banks once. Said out loud, because the alternative is a
          captain adding up the member column and reporting a scoring bug. */}
      {showDedupeNote && memberGrossSum !== null && teamGross !== null && (
        <p className="mt-3 text-xs leading-relaxed text-muted">
          {memberGrossSum !== memberSum || hasTeamAdjustment ? (
            <>
              Members&rsquo; solve points add up to {memberGrossSum.toLocaleString("en-US")} (vs.{" "}
              {teamGross.toLocaleString("en-US")} for the team before hints/adjustments) — the team
              banks each solve once, so shared solves don&rsquo;t double-count.
            </>
          ) : (
            <>
              Members&rsquo; points add up to {memberSum.toLocaleString("en-US")} — the team banks
              each solve once, so shared solves don&rsquo;t double-count.
            </>
          )}
        </p>
      )}
    </section>
  );
}
