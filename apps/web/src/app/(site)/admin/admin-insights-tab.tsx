"use client";

// Event engagement metrics (issue #169).
//
// Loaded when this becomes the active destination, not on mount: this is an
// O(contestants) fold over Redis, and an organizer opening the sidebar to
// reach Support should not pay for it. While the event phase is live it then
// recomputes every 30 s (use-live-poll.ts — half Overview's cadence, because
// of that fold), with the stamp saying how old the read is; the Refresh
// button is the same code path for an organizer who won't wait.
//
// Everything here comes from data the box already stores. There is no
// collection step and nothing is fetched from a contestant's fork; see
// metrics-store.ts for why fork-reported engagement would be forgeable by the
// contestants it measures.

import { useCallback, useState } from "react";
import AdminLiveStamp from "./admin-live-stamp";
import { moduleLabel } from "./vocabulary";
import { adminTime } from "@/lib/event-time";
import { SLOW_POLL_MS, useLivePoll } from "./use-live-poll";

type ChallengeStat = {
  module: "quiz" | "classic";
  id: string;
  /** The organizer's own name for it. Null when the catalogue no longer holds
   *  it — a challenge deleted after it was solved keeps its metrics — so every
   *  render falls back to the id (metrics-store.ts, audit F7). */
  title: string | null;
  solves: number;
  attempts: number;
  solveRate: number | null;
  avgAttemptsToSolve: number | null;
  medianSecondsToSolve: number | null;
  timeMeasure: "open" | "first-miss" | null;
  solvedAfterHint: number;
};

type EventMetrics = {
  generatedAt: string;
  funnel: { onATeam: number; everOnATeam: number; attempted: number; scored: number; stuck: number };
  challenges: ChallengeStat[];
  timeline: { at: string; solves: number }[];
  bucketMinutes: number;
  teams: { slug: string; name: string; size: number; points: number }[];
  modules: { quiz: number; classic: number; secureDevelopment: number };
  hints: {
    buyers: number;
    totalSpend: number;
    boughtBeforeSolving: number;
    boughtAfterSolving: number;
    byLevel?: {
      level: number;
      buyers: number;
      totalSpend: number;
      boughtBeforeSolving: number;
      boughtAfterSolving: number;
    }[];
  };
  caveats: string[];
};

type HintLevelStat = NonNullable<EventMetrics["hints"]["byLevel"]>[number];

/** The per-rung Jeopardy hint table. Split out so the static-render suite can
 *  pin the row shape without driving the metrics fetch. */
export function HintsByLevelTable({ byLevel }: { byLevel: HintLevelStat[] }) {
  if (byLevel.length === 0) return null;
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-sm font-semibold text-white">Hints by level</h3>
      <p className="text-sm text-muted">
        Jeopardy ladders sell in order; later rungs are only bought after the ones before them.
      </p>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="text-xs uppercase tracking-wide text-muted">
            <tr>
              <th className="py-1 pr-4 font-medium">Level</th>
              <th className="py-1 pr-4 font-medium">Buyers</th>
              <th className="py-1 pr-4 font-medium">Points spent</th>
              <th className="py-1 pr-4 font-medium">Before solving</th>
              <th className="py-1 font-medium">After solving</th>
            </tr>
          </thead>
          <tbody className="tabular-nums text-white">
            {byLevel.map((level) => (
              <tr key={level.level} className="border-t border-white/[0.06]">
                <td className="py-1 pr-4">{level.level}</td>
                <td className="py-1 pr-4">{level.buyers}</td>
                <td className="py-1 pr-4">{level.totalSpend}</td>
                <td className="py-1 pr-4">{level.boughtBeforeSolving}</td>
                <td className="py-1">{level.boughtAfterSolving}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Figure({ label, value, hint }: { label: string; value: number; hint?: string }) {
  return (
    <div className="rounded-md border border-white/[0.06] bg-white/[0.02] p-3">
      <p className="font-mono text-xl tabular-nums text-white">{value}</p>
      <p className="text-xs uppercase tracking-wide text-muted">{label}</p>
      {hint && <p className="mt-1 text-sm leading-tight text-muted">{hint}</p>}
    </div>
  );
}

const pct = (v: number | null) => (v === null ? "—" : `${Math.round(v * 100)}%`);

/** Compact duration. An em dash for null, which here means "not knowable" —
 *  items earned before the first-attempt timestamp existed carry no start. */
function duration(seconds: number | null): string {
  if (seconds === null) return "—";
  if (seconds < 90) return `${seconds}s`;
  if (seconds < 5400) return `${Math.round(seconds / 60)}m`;
  return `${(seconds / 3600).toFixed(1)}h`;
}

/** The median-time cell: plain when measured from first opening the
 *  challenge, starred when measured from the first wrong flag (no open was
 *  recorded), and "—" when unknown — never "0s" for a row whose solvers were
 *  all right on their first submission. The caption under the table explains
 *  the star. */
export function medianTimeCell(seconds: number | null, measure: "open" | "first-miss" | null): string {
  if (seconds === null || measure === null) return "—";
  return measure === "first-miss" ? `${duration(seconds)}*` : duration(seconds);
}

/** The sparkline's time axis: first, middle and last bucket, as "HH:MM" UTC —
 *  prefixed with "MM-DD" when the buckets span more than one calendar day,
 *  because "22:50 … 01:10" on its own reads backwards. Sliced from the stored
 *  ISO strings, never a clock read, so the server render and hydration agree.
 *  `null` for fewer than two buckets: one tick is not an axis. Exported for
 *  direct testing — the section only renders after a fetch. */
export function axisLabels(timeline: readonly { at: string }[]): { start: string; mid: string; end: string } | null {
  if (timeline.length < 2) return null;
  const first = timeline[0].at;
  const last = timeline[timeline.length - 1].at;
  const spansDays = first.slice(0, 10) !== last.slice(0, 10);
  const label = (iso: string) => (spansDays ? `${iso.slice(5, 10)} ${iso.slice(11, 16)}` : iso.slice(11, 16));
  return {
    start: label(first),
    mid: label(timeline[Math.floor((timeline.length - 1) / 2)].at),
    end: label(last),
  };
}

/** A bucket's tooltip: its date, its whole range and its count, in UTC like
 *  the rest of this panel. Sliced from the stored ISO strings, like the axis.
 *  The end carries its own date when the bucket crosses midnight, or
 *  "23:00–00:00" would not say which night. */
export function bucketTitle(b: { at: string; solves: number }, minutes: number): string {
  const end = new Date(Date.parse(b.at) + minutes * 60_000).toISOString();
  const endLabel = end.slice(0, 10) === b.at.slice(0, 10) ? end.slice(11, 16) : `${end.slice(5, 10)} ${end.slice(11, 16)}`;
  return `${b.at.slice(5, 10)} ${b.at.slice(11, 16)}–${endLabel} UTC · ${b.solves} solve${b.solves === 1 ? "" : "s"}`;
}

/** A bar's height against the busiest bucket. An empty bucket draws nothing,
 *  so a quiet stretch reads as a gap; a non-empty one never drops below a
 *  sliver, so one solve stays visible beside a tall peak. */
export function bucketHeight(solves: number, peak: number): string {
  if (!solves || !peak) return "0%";
  return `${Math.max(6, Math.round((solves / peak) * 100))}%`;
}

const WIDTH_WORDS: Record<number, string> = { 10: "Ten-minute", 30: "Thirty-minute", 60: "One-hour", 120: "Two-hour", 240: "Four-hour", 360: "Six-hour", 720: "Twelve-hour" };

/** The caption's name for the bucket width the server chose. */
export function bucketWidthLabel(minutes: number): string {
  return WIDTH_WORDS[minutes] ?? (minutes % 60 === 0 ? `${minutes / 60}-hour` : `${minutes}-minute`);
}

/** Solves over time: one bar per bucket from the first solve to the last.
 *  The bars carry their figures in a `title`, which needs a pointer, so the
 *  same lines sit in a disclosure list a keyboard or screen reader reaches
 *  without hovering. Only buckets with solves are listed: a hundred
 *  "0 solves" rows would bury the ones that matter. Exported for direct
 *  testing, since the tab only renders it after a fetch. */
export function SolvesChart({
  timeline,
  bucketMinutes,
}: {
  timeline: readonly { at: string; solves: number }[];
  bucketMinutes: number;
}) {
  const peak = timeline.reduce((max, b) => Math.max(max, b.solves), 0);
  const axis = axisLabels(timeline);
  const busy = timeline.filter((b) => b.solves > 0);
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-sm font-semibold text-white">Solves over time</h3>
      <div
        className="flex h-16 items-end gap-px"
        role="img"
        aria-label={`${bucketWidthLabel(bucketMinutes)} solves${axis ? `, ${axis.start} to ${axis.end} UTC` : ""}, busiest bucket ${peak}`}
      >
        {/* Every bucket from the first solve to the last, empty ones
            included, stretched across the full width: the axis below
            is then real time, and a quiet stretch is a visible gap. */}
        {timeline.map((b) => (
          <div key={b.at} title={bucketTitle(b, bucketMinutes)} className="flex h-full min-w-0 flex-1 items-end">
            <div style={{ height: bucketHeight(b.solves, peak) }} className="w-full rounded-sm bg-[#2563eb]/70" />
          </div>
        ))}
      </div>
      {/* The axis. Without it the bars say "when did the room go
          quiet" only relative to each other; with it, at what time. */}
      {axis && (
        <div aria-hidden="true" className="flex justify-between border-t border-white/[0.06] pt-1 font-mono text-xs tabular-nums text-muted">
          <span>{axis.start}</span>
          <span>{axis.mid}</span>
          <span>{axis.end} UTC</span>
        </div>
      )}
      <p className="text-sm text-muted">
        {bucketWidthLabel(bucketMinutes)} buckets, quiz and Jeopardy; the tallest bar is{" "}
        {peak} solve{peak === 1 ? "" : "s"}. Attempt rows carry a first and a last time but not one per
        try, so this is solves, not submissions.
      </p>
      <details className="text-sm text-muted">
        <summary className="cursor-pointer">
          Buckets with solves ({busy.length})
        </summary>
        <ul className="mt-1 flex flex-col gap-0.5 font-mono text-xs tabular-nums">
          {busy.map((b) => (
            <li key={b.at}>{bucketTitle(b, bucketMinutes)}</li>
          ))}
        </ul>
      </details>
    </section>
  );
}

// During a rolling update the old metrics endpoint can return JSON with a 200.
export function standingsFilename(response: Pick<Response, "status" | "headers">): string | null {
  const type = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (response.status !== 200 || type !== "text/csv") return null;
  const disposition = response.headers.get("Content-Disposition");
  return disposition?.match(/^attachment;\s*filename="(team-standings-\d{4}-\d{2}-\d{2}\.csv)"$/i)?.[1] ?? null;
}

export default function AdminInsightsTab({
  visible = false,
  live = false,
}: {
  /** This is the active destination — gates the first load and the loop.
   *  Optional so a static render (the tests) fetches nothing. */
  visible?: boolean;
  /** The event phase is live (components/phase.ts) — gates the loop. */
  live?: boolean;
}) {
  const [metrics, setMetrics] = useState<EventMetrics | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [downloadingStandings, setDownloadingStandings] = useState(false);
  const [standingsError, setStandingsError] = useState(false);

  async function downloadStandings() {
    setDownloadingStandings(true);
    setStandingsError(false);
    try {
      const response = await fetch("/api/admin/metrics?format=teams-csv");
      const filename = standingsFilename(response);
      if (!filename) {
        setStandingsError(true);
        return;
      }

      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch {
      setStandingsError(true);
    } finally {
      setDownloadingStandings(false);
    }
  }

  // Resolves to whether the metrics on screen were replaced: a failed read
  // keeps the previous figures AND leaves the stamp's age alone, so the
  // screen never calls stale numbers freshly updated.
  // An aborted request (the loop withdrew it — see use-live-poll.ts) touches
  // nothing but `pending`.
  const load = useCallback(async (signal: AbortSignal): Promise<boolean> => {
    setPending(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/metrics", { signal });
      const data = (await res.json().catch(() => ({}))) as EventMetrics & { error?: string };
      if (signal.aborted) return false;
      if (!res.ok) {
        setError(data.error ?? "Could not compute metrics");
        return false;
      }
      setMetrics(data);
      return true;
    } catch {
      if (!signal.aborted) setError("Could not compute metrics");
      return false;
    } finally {
      setPending(false);
    }
  }, []);
  const { updatedAt, refresh } = useLivePoll({ visible, live, intervalMs: SLOW_POLL_MS, load });

  // The timeline's tallest bucket sets the bar scale. A sparkline of absolute
  // counts with no reference is unreadable; relative height is the whole
  // signal here ("did the room go quiet, and when").

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-3">
        {/* Primary (filled) only while nothing is on screen yet — once the
            metrics are showing and recomputing themselves, the button is the
            secondary "now, please". */}
        <button
          type="button"
          disabled={pending}
          onClick={() => void refresh()}
          className={
            metrics
              ? "flex-none rounded-md border border-white/10 px-3 py-1.5 text-sm text-zinc-300 transition-colors hover:border-[#2563eb]/60 hover:text-white disabled:opacity-50"
              : "flex-none rounded-md bg-[#2563eb] px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-[#1d4ed8] disabled:opacity-50"
          }
        >
          {pending ? "Computing…" : metrics ? "Refresh" : "Compute metrics"}
        </button>
        {metrics && (
          <>
            <a
              href="/api/admin/metrics?format=csv"
              className="flex-none rounded-md border border-white/10 px-3 py-1.5 text-sm text-zinc-300 transition-colors hover:border-[#2563eb]/60 hover:text-white"
            >
              Download challenges CSV
            </a>
            <span className="text-sm text-muted">
              as of {adminTime(metrics.generatedAt, "UTC", { year: true })}
            </span>
          </>
        )}
        <button
          type="button"
          onClick={() => void downloadStandings()}
          disabled={downloadingStandings}
          className="flex-none rounded-md border border-white/10 px-3 py-1.5 text-sm text-zinc-300 transition-colors hover:border-[#2563eb]/60 hover:text-white disabled:opacity-50"
        >
          {downloadingStandings ? "Downloading…" : "Download team standings CSV"}
        </button>
        <AdminLiveStamp updatedAt={updatedAt} live={live} intervalMs={SLOW_POLL_MS} />
      </div>
      {standingsError && <p role="alert" className="text-sm text-red-300">Could not download team standings. Please try again.</p>}

      {!metrics && !error && (
        <p className="text-sm text-muted">
          Reads the event&rsquo;s own stored data — nothing is collected from contestants&rsquo; forks. On a
          large event this takes a moment.
        </p>
      )}

      {error && <p className="text-sm text-[#e53e3e]">{error}</p>}

      {metrics && (
        <>
          <section className="flex flex-col gap-2">
            <h3 className="text-sm font-semibold text-white">Participation</h3>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
              <Figure label="On a team" value={metrics.funnel.onATeam} />
              <Figure
                label="Ever on a team"
                value={metrics.funnel.everOnATeam}
                hint="includes contestants who since left"
              />
              <Figure label="Submitted" value={metrics.funnel.attempted} />
              <Figure label="Scored" value={metrics.funnel.scored} />
              <Figure
                label="Stuck"
                value={metrics.funnel.stuck}
                hint="submitted, never scored"
              />
            </div>
          </section>

          {metrics.timeline.length > 0 && (
            <SolvesChart timeline={metrics.timeline} bucketMinutes={metrics.bucketMinutes} />
          )}

          <section className="flex flex-col gap-2">
            <h3 className="text-sm font-semibold text-white">
              Hardest first{" "}
              <span className="font-normal text-muted">— fewest solves at the top</span>
            </h3>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[32rem] text-sm">
                <thead className="text-muted">
                  <tr className="border-b border-white/[0.06] text-left">
                    <th className="py-1 pr-2 font-medium">Challenge</th>
                    <th className="py-1 pr-2 font-medium">Module</th>
                    <th className="py-1 pr-2 text-right font-medium">Solves</th>
                    <th className="py-1 pr-2 text-right font-medium">Attempts</th>
                    <th className="py-1 pr-2 text-right font-medium">Rate</th>
                    <th className="py-1 pr-2 text-right font-medium">Avg tries</th>
                    <th className="py-1 text-right font-medium">Median time</th>
                  </tr>
                </thead>
                <tbody className="font-mono tabular-nums text-zinc-300">
                  {metrics.challenges.slice(0, 40).map((c) => (
                    <tr key={`${c.module}:${c.id}`} className="border-b border-white/[0.03]">
                      {/* Title over id, both present. The title is what an
                          organizer reads out; the id is what a support
                          question or a store key names, and is all there is
                          for a challenge deleted since it was solved. */}
                      <td className="py-1 pr-2 font-sans text-white">
                        {c.title ?? c.id}
                        {c.title && <span className="block font-mono text-xs text-muted">{c.id}</span>}
                      </td>
                      <td className="py-1 pr-2 font-sans text-muted">{moduleLabel(c.module)}</td>
                      <td className="py-1 pr-2 text-right">{c.solves}</td>
                      <td className="py-1 pr-2 text-right">{c.attempts}</td>
                      <td className="py-1 pr-2 text-right">{pct(c.solveRate)}</td>
                      <td className="py-1 pr-2 text-right">
                        {c.avgAttemptsToSolve === null ? "—" : c.avgAttemptsToSolve.toFixed(1)}
                      </td>
                      <td className="py-1 text-right">{medianTimeCell(c.medianSecondsToSolve, c.timeMeasure)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="text-sm text-muted">
              Median time runs from a player first opening the challenge to solving it. * marks a figure from
              their first wrong flag instead, for solves with no open recorded; — means every solver got it on
              their first submission, so there is no time to show.
            </p>
            {metrics.challenges.length > 40 && (
              <p className="text-sm text-muted">
                Showing 40 of {metrics.challenges.length}. The CSV has every row.
              </p>
            )}
          </section>

          <section className="flex flex-col gap-2">
            <h3 className="text-sm font-semibold text-white">Where attention went</h3>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
              <Figure label="Quiz scorers" value={metrics.modules.quiz} />
              <Figure label="Jeopardy scorers" value={metrics.modules.classic} />
              <Figure label="Secure Development scorers" value={metrics.modules.secureDevelopment} />
              <Figure label="Hint buyers" value={metrics.hints.buyers} />
              <Figure label="Points spent on hints" value={metrics.hints.totalSpend} />
              <Figure
                label="Hints that could help"
                value={metrics.hints.boughtBeforeSolving}
                hint={`bought before solving; ${metrics.hints.boughtAfterSolving} came after and bought nothing`}
              />
            </div>
          </section>

          <HintsByLevelTable byLevel={metrics.hints.byLevel ?? []} />

          <section className="flex flex-col gap-1 border-t border-white/[0.06] pt-4">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">
              What these numbers do not measure
            </h3>
            <ul className="flex list-disc flex-col gap-1 pl-4 text-sm leading-relaxed text-muted">
              {metrics.caveats.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          </section>
        </>
      )}
    </div>
  );
}
