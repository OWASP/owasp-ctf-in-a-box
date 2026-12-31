"use client";

// Display mode — the projector surface (DESIGN.md: "legible from the back of
// a room"). Reached from the leaderboard's Display button (?display=1): no
// nav, no search, no chrome — the top ten as a wall of type, plus the phase
// answer projected where the whole room reads it.
//
// Refreshes itself with router.refresh() every 30 seconds: the board is a
// Server Component's data, so a refresh re-reads the standings without a full
// reload — the cadence poll-mode scores land at anyway. The recent-solves
// feed is a separate public route and polls faster (15 s), so app-side solves
// do not wait for the standings fold. Neither interval is motion:
// reduced-motion governs animation, and the feed simply stacks with no
// animation at all.

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import DisplayClock from "@/components/display-clock";
import type { SponsorLogoSize } from "@/lib/sponsors-keys";
import { LIGHT_DISPLAY, type DisplayTheme } from "@/lib/display-theme";
import {
  RECENT_SOLVE_MODULE_LABELS,
  type RecentSolveItem,
} from "@/lib/recent-solves-keys";
import {
  createRecentSolvesPoller,
  RECENT_SOLVES_POLL_INTERVAL_MS,
} from "@/lib/display-board-poll";

type DisplayRow = {
  key: string;
  rank: number;
  name: string;
  points: number;
  /** Items completed — the figure the individual board breaks points ties
   *  on. Absent on team rows: a team's count isn't computed here. */
  solved?: number;
};

/** A sponsor's projector-surface credit: just enough to render a logo (or a
 *  name, when there is none) — no url, since this is a display nobody
 *  clicks. `logoSrc` points at the public logo route (issue #405); `w`/`h`
 *  are the stored intrinsic dimensions, so the row lays out without a
 *  layout shift while a logo loads. */
type DisplaySponsor = {
  key: string;
  name: string;
  logoSrc: string | null;
  w?: number;
  h?: number;
  /** JPEG carries no alpha channel — the `brightness-0 invert` treatment
   *  below assumes a transparent PNG/WebP and turns an opaque JPEG's own
   *  background into an equally opaque white rectangle, erasing the logo
   *  inside it. Skip the filter for that one format rather than silently
   *  breaking it; see the render site below. */
  logoType?: "image/png" | "image/webp" | "image/jpeg";
};

// Same podium vocabulary as the leaderboard rank chips — rank 3 is the
// palette teal, not a literal bronze, so the wall display and the board a
// contestant checks on their phone agree on what third place looks like.
const PODIUM: Record<number, string> = { 1: "#d4a017", 2: "#a1a1aa", 3: "#14b8a6" };

/** Projector-scale sizing for the sponsor credit row, keyed by the SAME
 *  organizer setting the landing strip reads (`sponsorLogoSize`) — one knob,
 *  so a logo an organizer sized up in /admin is sized up on the wall too.
 *  The values are not the strip's: this surface is metres from its audience,
 *  and the old fixed 2.2vh (~24px on a 1080p projector) read as a fleck.
 *  `/sponsors` is deliberately still untouched by the setting — it is a page
 *  you read at arm's length with its own layout. */
const LOGO_SIZE_CLASSES: Record<SponsorLogoSize, string> = {
  sm: "h-[4vh]",
  md: "h-[5.5vh]",
  lg: "h-[7vh]",
};

/** The name-only fallback (a sponsor with no logo) tracks the same setting,
 *  so a credit row mixing logos and names stays visually level. */
const LOGO_FALLBACK_TEXT_CLASSES: Record<SponsorLogoSize, string> = {
  sm: "text-[1.4vh]",
  md: "text-[1.8vh]",
  lg: "text-[2.2vh]",
};

/**
 * Format an ISO timestamp deterministically in UTC as HH:mm:ss for projector display.
 * Avoids browser/system timezone variance so wall clocks and projector snapshots stay consistent.
 */
export function formatSolveTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export default function DisplayBoard({
  rows,
  eventName,
  phaseLabel,
  sponsors = [],
  logoSize,
  eventLogo = null,
  scoringStartsAt = null,
  scoringEndsAt = null,
  qr = null,
  displayTheme = "dark",
  recentSolves = [],
}: {
  rows: DisplayRow[];
  eventName: string;
  phaseLabel: string | null;
  /** The public recent-solves projection. The server seeds it and the
   *  component keeps it fresh from `/api/board/recent-solves`; an empty list
   *  renders no section at all. */
  recentSolves?: RecentSolveItem[];
  /** The event's uploaded logo (#529), shown beside the name on the wall
   *  (#543 P1). Null: no logo stored, or the read failed — name only. */
  eventLogo?: { src: string; w: number; h: number } | null;
  /** The scoring window, for the clock (#543 P2). */
  scoringStartsAt?: string | null;
  scoringEndsAt?: string | null;
  /** Empty on a box with no sponsors configured — the credit row renders
   *  nothing at all in that case, same "render iff non-empty" rule the other
   *  three sponsor surfaces follow. */
  sponsors?: DisplaySponsor[];
  /** The organizer's `sponsorLogoSize`. Absent (an older caller, or a box
   *  with nothing stored) means the medium preset, matching the strip's own
   *  fallback direction. */
  logoSize?: SponsorLogoSize;
  /** A QR code of the event URL (#592), encoded on the server (lib/qr-code.ts)
   *  and drawn here as one path; null when the organizer turned it off. */
  qr?: { size: number; path: string; url: string } | null;
  /** The organizer's `displayTheme` (#665). Absent or "dark" renders the
   *  board exactly as before; "light" is the high-contrast projector variant. */
  displayTheme?: DisplayTheme;
}) {
  const router = useRouter();
  const light = displayTheme === "light";
  const canvasClass = light ? LIGHT_DISPLAY.canvas : "bg-[#1a1a2e]";
  const textClass = light ? LIGHT_DISPLAY.text : "text-white";
  const quietClass = light ? LIGHT_DISPLAY.quiet : "text-[#8f8f9b]";
  const solvedClass = light ? LIGHT_DISPLAY.solved : "text-[#22c55e]";
  const exitClass = light ? `${LIGHT_DISPLAY.link} underline underline-offset-2` : "ds-link";
  const rankColor = (rank: number) =>
    light ? (LIGHT_DISPLAY.podium[rank] ?? LIGHT_DISPLAY.rankDefault) : (PODIUM[rank] ?? "#8f8f9b");
  const logoFilter = light ? LIGHT_DISPLAY.logoFilter : "brightness-0 invert";
  // The recent-solves feed has two dark-board greys of its own.
  const feedHeadingClass = light ? LIGHT_DISPLAY.quiet : "text-[#a1a1aa]";
  const feedTitleClass = light ? LIGHT_DISPLAY.text : "text-[#d4d4d8]";
  const feedRuleClass = light ? LIGHT_DISPLAY.rule : "border-white/[0.06]";
  const logoClasses = LOGO_SIZE_CLASSES[logoSize ?? "md"];
  const fallbackTextClasses = LOGO_FALLBACK_TEXT_CLASSES[logoSize ?? "md"];
  // `null` until the first successful poll, so the server-seeded feed renders
  // immediately and a router.refresh() prop still wins on a cold start. Once
  // polling has answered, that (fresher) snapshot stays until the next poll;
  // the route reads the same source, so there is nothing for the prop to say
  // that the poll does not say sooner.
  const [polled, setPolled] = useState<RecentSolveItem[] | null>(null);
  const recent = polled ?? recentSolves;

  useEffect(() => {
    const id = setInterval(() => router.refresh(), 30_000);
    return () => clearInterval(id);
  }, [router]);

  useEffect(() => {
    const poller = createRecentSolvesPoller({
      fetchImpl: (input, init) => fetch(input, init),
      onUpdate: setPolled,
    });
    const id = setInterval(() => void poller.poll(), RECENT_SOLVES_POLL_INTERVAL_MS);
    return () => {
      poller.stop();
      clearInterval(id);
    };
  }, []);

  return (
    <div className={`fixed inset-0 z-50 flex flex-col ${canvasClass} px-[4vw] py-[3vh]`}>
      <div className="flex items-baseline justify-between gap-6">
        <div className="flex min-w-0 items-center gap-[1.5vw]">
          {eventLogo && (
            // Native <img>, as for the sponsor credits below: next/image would
            // re-fetch our own image route through its optimizer. A failed
            // load (the route's 503, unreadable bytes) hides the element so
            // the wall never shows a broken-image icon — the name stays. Keyed
            // by src: a replaced logo remounts and is shown again.
            // eslint-disable-next-line @next/next/no-img-element
            <img
              key={eventLogo.src}
              onError={(e) => {
                e.currentTarget.hidden = true;
              }}
              src={eventLogo.src}
              alt={`${eventName} logo`}
              width={eventLogo.w}
              height={eventLogo.h}
              decoding="async"
              className={`h-[6vh] w-auto max-w-[20vw] object-contain${light ? ` ${LIGHT_DISPLAY.logoPlate}` : ""}`}
            />
          )}
          <h1 className={`truncate font-display text-[3.5vh] font-black tracking-tight ${textClass}`}>
            {eventName}
          </h1>
        </div>
        <div className="flex items-baseline gap-6">
          <DisplayClock startsAt={scoringStartsAt} endsAt={scoringEndsAt} textClass={textClass} />
          {phaseLabel && (
            <span className={`font-mono text-[2vh] uppercase tracking-widest ${quietClass}`}>
              {phaseLabel}
            </span>
          )}
          <Link href="/leaderboard" className={`${exitClass} font-mono text-[1.6vh]`}>
            exit
          </Link>
        </div>
      </div>

      <ol
        className={`flex min-h-0 flex-1 flex-col justify-evenly overflow-hidden ${recent.length > 0 ? "mt-[1.5vh]" : "mt-[3vh]"}`}
      >
        {rows.map((row) => (
          <li key={row.key} className="flex items-baseline gap-[2vw]">
            <span
              className={`w-[6vw] flex-none text-right font-display font-black tabular-nums ${recent.length > 0 ? "text-[3.2vh] leading-tight" : "text-[4.2vh]"}`}
              style={{ color: rankColor(row.rank) }}
            >
              {row.rank}
            </span>
            <span
              className={`min-w-0 flex-1 truncate font-display font-bold ${textClass} ${recent.length > 0 ? "text-[3.2vh] leading-tight" : "text-[4.2vh]"}`}
            >
              <bdi>{row.name}</bdi>
            </span>
            {row.solved !== undefined && (
              <span
                className={`flex-none font-mono tabular-nums ${solvedClass} ${recent.length > 0 ? "text-[1.6vh]" : "text-[2vh]"}`}
              >
                {row.solved} solved
              </span>
            )}
            <span
              className={`w-[14vw] flex-none text-right font-mono font-bold tabular-nums ${textClass} ${recent.length > 0 ? "text-[3.2vh] leading-tight" : "text-[4.2vh]"}`}
            >
              {row.points.toLocaleString("en-US")}
            </span>
          </li>
        ))}
      </ol>

      {recent.length > 0 && (
        <section className="mt-[2vh] flex-none" aria-label="Recent solves">
          <div className="flex items-baseline justify-between gap-[2vw]">
            <h2 className={`font-mono text-[1.5vh] uppercase tracking-widest ${feedHeadingClass}`}>
              Recent solves
            </h2>
            <span className={`font-mono text-[1.3vh] uppercase tracking-widest ${quietClass}`}>
              live
            </span>
          </div>
          <ul className="mt-[1vh] grid gap-[0.65vh]">
            {recent.map((solve, i) => (
              <li
                key={`${solve.at}:${solve.team}:${solve.title}:${i}`}
                className={`flex items-baseline gap-[1.2vw] border-t ${feedRuleClass} pt-[0.65vh] font-mono text-[1.7vh]`}
              >
                <time dateTime={solve.at} className={`w-[5vw] flex-none text-right tabular-nums ${quietClass}`}>
                  {formatSolveTime(solve.at)}
                </time>
                <span className={`w-[17vw] flex-none truncate font-bold ${textClass}`}>
                  {solve.team}
                </span>
                <span className={`flex-none ${quietClass}`}>solved</span>
                <span className={`min-w-0 flex-1 truncate ${feedTitleClass}`}>{solve.title}</span>
                <span className={`w-[6vw] flex-none text-right tabular-nums ${solvedClass}`}>
                  +{solve.points.toLocaleString("en-US")}
                </span>
                <span className={`w-[8vw] flex-none text-right uppercase tracking-widest ${quietClass}`}>
                  {RECENT_SOLVE_MODULE_LABELS[solve.module]}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="mt-[2vh] flex items-center justify-between gap-[2vw]">
        {sponsors.length > 0 ? (
          /* The dim is dark-board styling. On white it would composite the quiet
              text (#52525b) down to ~3.6:1, under AA, so the light board draws the
              credit row at full strength (the logos are already black). */
          <div className={`flex min-w-0 flex-1 flex-wrap items-center gap-[1.5vw]${light ? "" : " opacity-70"}`}>
            {sponsors.map((sponsor) =>
              sponsor.logoSrc ? (
                // Native <img>, not next/image: this is a logo credit row on
                // a self-contained overlay, not a page asset worth Next's
                // optimizer — the same call sponsor-strip.tsx makes.
                <img
                  key={sponsor.key}
                  src={sponsor.logoSrc}
                  alt={`${sponsor.name} logo`}
                  width={sponsor.w}
                  height={sponsor.h}
                  className={
                    sponsor.logoType === "image/jpeg"
                      ? `${logoClasses} w-auto object-contain`
                      : `${logoClasses} w-auto object-contain ${logoFilter}`
                  }
                />
              ) : (
                <span key={sponsor.key} className={`font-mono ${fallbackTextClasses} ${quietClass}`}>
                  {sponsor.name}
                </span>
              ),
            )}
          </div>
        ) : (
          <span />
        )}
        <div className="flex flex-none items-end gap-[1.5vw]">
          {/* Not `text-[#8f8f9b]/60` — that composites to 2.86:1 (issue #316),
              and this is a projector surface read from across a room. */}
          <p className={`text-right font-mono text-[1.4vh] ${light ? LIGHT_DISPLAY.quiet : "text-muted"}`}>
            board 30s · feed 15s
          </p>
          {qr && (
            // Below the standings, never over them. Dark modules on a white
            // card: phones read dark-on-light, and the path already carries
            // the four-module quiet zone the white fills. crispEdges keeps
            // module edges sharp at any projector scale.
            <figure className="flex flex-col items-center gap-[0.6vh]">
              <svg
                role="img"
                aria-label={`QR code: ${qr.url}`}
                viewBox={`0 0 ${qr.size} ${qr.size}`}
                shapeRendering="crispEdges"
                className="h-[16vh] w-[16vh] rounded-md bg-white"
              >
                <path d={qr.path} fill="#1a1a2e" />
              </svg>
              <figcaption className={`max-w-[22vw] truncate font-mono text-[1.6vh] ${textClass}`}>{qr.url}</figcaption>
            </figure>
          )}
        </div>
      </div>
    </div>
  );
}
