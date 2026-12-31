import "server-only";
import { errorLabel } from "@/lib/error-label";
import { classicSolvesKey } from "@/lib/classic-keys";
import { quizAnswersKey } from "@/lib/quiz-keys";
import { getEnabledModuleIds } from "@/lib/enabled-modules";
import { upstashPipeline } from "@/lib/upstash";
import type { LeaderboardData, PlayerSeries, SeriesPoint, TeamSeries } from "./types";

/**
 * Puts the app-side modules onto the chart.
 *
 * The chart used to plot the SOURCE's history alone — secure-development
 * scoring events from the scorer — while quiz and classic points were
 * stamped on afterwards as aggregate totals with no timeline. On a
 * multi-module event that made the picture contradict the numbers under it: a
 * contestant with 202 points had a line sitting at 2, and the only thing
 * stopping it reading as a defect was a caption admitting what it left out
 * (issue #415).
 *
 * The timeline was always there to be read. Both modules record
 * `{points, at}` per item — quiz per question, classic per challenge —
 * so this reads those hashes and turns them into the events the chart wants.
 * The aggregate counters the totals come from (`ctf:quiz:points` and friends)
 * cannot serve here: they carry no `at`.
 *
 * GROSS, deliberately. Hint spend is stored as points, not as timed reveals
 * (`ctf:hints:spent` keeps the price so historical pricing survives a price
 * change), so there is no instant to subtract it at and a netted line would be
 * invented. The row keeps showing net with its −N marker — the same split
 * every module block already uses: gross in the parts, net on the row.
 *
 * TOP-TEN ONLY (issue #446). Only the final top-`SERIES_TOP_N` entries and
 * teams get a line — the cap the mock source and the display board already
 * use — so this stage reads and emits only what those lines need, not every
 * player id on the board. The fold asks the scorer for every history, and the
 * ten are picked here whether or not an app-side module is on: the scorer
 * ranks its own points alone and cannot know who they are. It runs after
 * hint penalties and organizer score adjustments, because either can move a
 * row across the top-ten boundary.
 */

/** One scoring event, before it is folded into a cumulative series.
 *
 *  `moduleId` is part of the event's identity, not decoration. The three
 *  modules key their hashes in separate namespaces and accept the same id
 *  shape, so a quiz question and a classic challenge can both be called
 *  `sqli-1` while being entirely different items. The team fold dedupes by
 *  item, and the team TOTALS dedupe per module separately — so an id shared
 *  across two modules has to count twice there and must count twice here, or
 *  the line ends below the number in the team's own row. */
type Earned = { moduleId: string; itemId: string; points: number; at: string };

/** How many rows per view get a charted line (issue #446). The chart plots
 *  the series it is handed, so this is both the read cap and the payload
 *  cap — the same top-ten the mock source and the display board already use. */
export const SERIES_TOP_N = 10;

/** `{points, at}` as the three stores write it. Anything malformed is dropped
 *  rather than thrown on: a hand-edited hash, a half-written record or an
 *  unparseable `at` must cost the chart one point, never the whole board. */
function parseEarned(raw: unknown): { points: number; at: string } | null {
  if (typeof raw !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const { points, at } = parsed as Record<string, unknown>;
  if (typeof points !== "number" || !Number.isFinite(points)) return null;
  if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) return null;
  return { points, at };
}

/** HGETALL replies arrive flat: [field, value, field, value, …]. */
function readEvents(moduleId: string, reply: { result?: unknown; error?: string } | undefined): Earned[] {
  // `.error` is checked because upstashPipeline does NOT throw on a per-command
  // failure — it returns the error positionally, and reading `.result` past it
  // turns a NOAUTH into "this contestant scored nothing".
  if (!reply || reply.error) return [];
  const flat = Array.isArray(reply.result) ? (reply.result as unknown[]) : [];
  const events: Earned[] = [];
  for (let i = 0; i < flat.length; i += 2) {
    const itemId = flat[i];
    const earned = parseEarned(flat[i + 1]);
    if (typeof itemId === "string" && earned) events.push({ moduleId, itemId, ...earned });
  }
  return events;
}

/** Events for every player id, per enabled module, in ONE pipeline. The same read
 *  the team totals already make (`getTeamQuizTotalsBatch` and its siblings) —
 *  this keeps the events instead of folding them into a total. */
async function readModuleEvents(playerIds: readonly string[]): Promise<Map<string, Earned[]>> {
  const byPlayer = new Map<string, Earned[]>();
  if (playerIds.length === 0) return byPlayer;

  const live = await getEnabledModuleIds();
  const sources: { moduleId: string; keyFn: (playerId: string) => string }[] = [];
  if (live.has("quiz")) sources.push({ moduleId: "quiz", keyFn: quizAnswersKey });
  if (live.has("classic")) sources.push({ moduleId: "classic", keyFn: classicSolvesKey });
  if (sources.length === 0) return byPlayer;

  const commands = sources.flatMap(({ keyFn }) => playerIds.map((playerId) => ["HGETALL", keyFn(playerId)]));
  let replies: { result?: unknown; error?: string }[];
  try {
    replies = await upstashPipeline(commands);
  } catch (err) {
    // The chart loses its module events; the board keeps its numbers. Failing
    // the whole page over a cosmetic overlay would be the wrong direction.
    console.error("module series unavailable:", errorLabel(err));
    return byPlayer;
  }

  sources.forEach(({ moduleId }, moduleIndex) => {
    playerIds.forEach((playerId, playerIndex) => {
      const events = readEvents(moduleId, replies[moduleIndex * playerIds.length + playerIndex]);
      if (events.length === 0) return;
      const existing = byPlayer.get(playerId);
      if (existing) existing.push(...events);
      else byPlayer.set(playerId, [...events]);
    });
  });
  return byPlayer;
}

/** Merges scoring events into an existing cumulative series.
 *
 *  The source's series is already cumulative — each point is a running total,
 *  not a delta — so its steps are turned back into deltas before the module
 *  events join them, and the whole lot is re-accumulated in time order.
 *  Appending module points to the end instead would draw a line that disagrees
 *  with itself in the middle, where the tooltip reads the step under it. */
function mergeCumulative(existing: readonly SeriesPoint[], earned: readonly Earned[]): SeriesPoint[] {
  const deltas: { t: number; points: number }[] = [];

  let previous = 0;
  for (const point of [...existing].sort((a, b) => Date.parse(a.t) - Date.parse(b.t))) {
    const at = Date.parse(point.t);
    if (!Number.isFinite(at)) continue;
    deltas.push({ t: at, points: point.score - previous });
    previous = point.score;
  }
  for (const event of earned) deltas.push({ t: Date.parse(event.at), points: event.points });

  deltas.sort((a, b) => a.t - b.t);

  const series: SeriesPoint[] = [];
  let running = 0;
  for (const delta of deltas) {
    running += delta.points;
    const t = new Date(delta.t).toISOString();
    // Two events at one instant are one step, not two: the chart draws a step
    // per point, and a pair sharing an x renders as a vertical artefact.
    const last = series[series.length - 1];
    if (last && last.t === t) last.score = running;
    else series.push({ t, score: running });
  }
  return series;
}

/** Union of a team's members' events, deduped by item keeping the EARLIEST.
 *
 *  The rule the team totals already use (`foldTeamAnswers` keeps the earliest
 *  correct answer for a question more than one member holds). Summing members'
 *  events instead would re-introduce the double-count those totals avoid, and
 *  the line would end above the number in the team's own row. */
function foldTeamEvents(members: readonly string[], byPlayer: Map<string, Earned[]>): Earned[] {
  return earliestPerItem(members.flatMap((member) => byPlayer.get(member.toLowerCase()) ?? []));
}

function earliestPerItem(events: readonly Earned[]): Earned[] {
  const earliest = new Map<string, Earned>();
  for (const event of events) {
    // Keyed by MODULE and item. Ids are unique within a module's namespace
    // and nowhere else, so folding on the id alone would silently merge a
    // quiz question with a same-named classic challenge and drop one of
    // them from the team's line.
    const key = `${event.moduleId}\u0000${event.itemId}`;
    const held = earliest.get(key);
    if (!held || Date.parse(event.at) < Date.parse(held.at)) earliest.set(key, event);
  }
  return [...earliest.values()];
}

export async function withModuleSeries(data: LeaderboardData): Promise<LeaderboardData> {
  // Only the final top-`SERIES_TOP_N` rows per view are charted (issue #446),
  // so only their events are read and only their lines are emitted: without
  // the cap a 200-contestant box computes ~270 histories for every
  // /leaderboard RSC payload while the chart draws a hairball of 200 lines
  // its own legend is written against (ranks 9-10 fold into one muted
  // "Other"). Player lines come from the top-ten entries; team lines need
  // their members' events — including members who hold no entry of their own
  // — so the read set is the charted entries plus the charted teams'
  // rosters, nothing else.
  //
  // The read set holds each player id as stored, not lowercased: each
  // module's hash is keyed on the id as written, so a lowercased read of a
  // record stored under another case would find an empty hash and drop that
  // contestant's app-side points from the chart. Kit ids are lowercase, so
  // the two agree in practice; the series join case-insensitively, so an id
  // stored under two cases is one contestant with one line.
  const chartedEntries = data.entries.filter((e) => e.rank <= SERIES_TOP_N);
  const chartedTeams = data.teams.filter((t) => t.rank <= SERIES_TOP_N);
  const spellings = new Set<string>();
  for (const entry of chartedEntries) spellings.add(entry.playerId);
  for (const team of chartedTeams) for (const member of team.members) spellings.add(member);
  if (spellings.size === 0) return data;

  const seriesByPlayer = new Map((data.series ?? []).map((s) => [s.playerId.toLowerCase(), s]));
  const teamSeriesBySlug = new Map((data.teamSeries ?? []).map((s) => [s.slug, s]));

  const bySpelling = await readModuleEvents([...spellings]);
  if (bySpelling.size === 0) {
    // Nothing to merge: the charted rows keep the source's own lines.
    return {
      ...data,
      series: data.series && chartedEntries.flatMap((e) => seriesByPlayer.get(e.playerId.toLowerCase()) ?? []),
      teamSeries: data.teamSeries && chartedTeams.flatMap((t) => teamSeriesBySlug.get(t.slug) ?? []),
    };
  }

  const display = new Map<string, string>();
  const gathered = new Map<string, Earned[]>();
  for (const spelling of spellings) {
    const playerId = spelling.toLowerCase();
    if (!display.has(playerId)) display.set(playerId, spelling);
    gathered.set(playerId, [...(gathered.get(playerId) ?? []), ...(bySpelling.get(spelling) ?? [])]);
  }
  // The same item under two spellings of one player id is one solve, kept at the
  // earlier time — the rule a team's union applies across its members.
  const byPlayer = new Map([...gathered].map(([playerId, events]) => [playerId, earliestPerItem(events)]));

  const series: PlayerSeries[] = chartedEntries.map((entry) => {
    const playerId = entry.playerId.toLowerCase();
    const existing = seriesByPlayer.get(playerId);
    return {
      playerId: existing?.playerId ?? display.get(playerId) ?? playerId,
      name: entry.name,
      image: entry.image,
      points: mergeCumulative(existing?.points ?? [], byPlayer.get(playerId) ?? []),
    };
  });

  const teamSeries: TeamSeries[] = chartedTeams.map((team) => {
    const existing = teamSeriesBySlug.get(team.slug);
    return {
      slug: team.slug,
      name: existing?.name ?? team.name,
      points: mergeCumulative(existing?.points ?? [], foldTeamEvents(team.members, byPlayer)),
    };
  });

  return { ...data, series, teamSeries };
}
