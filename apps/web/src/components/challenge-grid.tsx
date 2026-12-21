"use client";

// The challenge browser — a queue, not a card gallery (apps/web/DESIGN.md).
//
// 321 challenges across six targets is an information-density problem the old
// card-per-app-with-expansion layout hid rather than solved: 110 rows in a
// scroll box, no solved state, no way to scan for "what's worth attempting
// next". This is one flat list under sticky per-target headers, filtered four
// ways — target, OWASP category, solved state, text — with every row a check
// atom: green filled for patched, hollow for open.
//
// Solved state arrives as a server prop (the viewer's own patched challenge
// keys, read from their profile by the page); the hint layer keeps its split —
// which challenges HAVE hints is public and server-provided, the viewer's own
// purchases load client-side from GET /api/hints after mount so per-user data
// never lands in the shared static render.
//
// Without a live catalogue (no scorer reachable) the browser falls back to
// one summary card per target from the static counts — filters would have
// nothing to filter.

import { useEffect, useMemo, useRef, useState } from "react";
import HintButton from "@/components/hint-button";
import OwaspBadge from "@/components/owasp-badge";
import ProgressSummary from "@/components/progress-summary";
import { fillStyle } from "@/components/progress/progress-bar";
import type { AppId, AppMeta } from "@/lib/apps";
import { repoName } from "@/lib/apps";
import type { CatalogChallenge, ChallengeCatalog } from "@/lib/challenges";
import { authClient } from "@/lib/auth-client";
import { HINT_COST, hintPriceTag } from "@/lib/hint-defaults";
import { pointsTag } from "@/lib/points-label";

type PurchasedHints = Partial<Record<AppId, Record<string, string>>>;

type StateFilter = "all" | "open" | "solved";

function matchChallenge(c: CatalogChallenge, q: string): boolean {
  return (
    c.description.toLowerCase().includes(q) ||
    (c.owasp?.code.toLowerCase().includes(q) ?? false) ||
    (c.owasp?.label.toLowerCase().includes(q) ?? false)
  );
}

/** DOM id of one row's revealed hint text. Shared by the element and by the
 *  post-purchase focus move, so the two cannot drift apart. */
function hintTextId(app: AppId, id: string): string {
  return `hint-text-${app}-${id}`;
}

const SELECT =
  "rounded-md border border-white/10 bg-[#12121e] px-2.5 py-2 text-sm text-white focus-visible:border-[#d4a017]/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#d4a017]";

/** Link-affordance classes stripped from the no-`url` span below — an
 *  underline (`ds-link`) or a hover color change reads as clickable even
 *  though the element carries no `href` (#386 review). */
const LINK_ONLY_CLASSES = new Set(["ds-link", "hover:text-white"]);

/** A target's fork link, or plain repo-name text when no `GITHUB_ORG` is
 *  configured (`url` is `null`) — never a link to `https://github.com//DVWA`,
 *  and never styled to look like one either: the caller's `className` is
 *  built for the `<a>`, so the no-url `<span>` strips its link-only classes
 *  and falls back to `text-muted`. */
function RepoLink({ app, url, className }: { app: AppId; url: string | null | undefined; className: string }) {
  if (!url) {
    const spanClasses = className.split(" ").filter((c) => c && !LINK_ONLY_CLASSES.has(c));
    if (!spanClasses.includes("text-muted")) spanClasses.push("text-muted");
    return <span className={spanClasses.join(" ")}>{repoName(app)}</span>;
  }
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className={className}>
      {url.replace("https://github.com/", "")}
    </a>
  );
}

export default function ChallengeGrid({
  apps,
  catalog,
  hints,
  solved = {},
  forkUrls = {},
}: {
  apps: AppMeta[];
  catalog: ChallengeCatalog["byApp"] | null;
  /** Challenge ids that have a hint, per app ({} when hints are unavailable). */
  hints: Partial<Record<AppId, string[]>>;
  /** The viewer's own patched challenge keys, per app — {} signed out or when
   *  the source carries no per-challenge results. */
  solved?: Partial<Record<AppId, string[]>>;
  /** Each target's fork link under the event's `GITHUB_ORG`, computed
   *  server-side by the page — `null`/absent (no configured org) renders
   *  plain repo-name text instead of a link. */
  forkUrls?: Partial<Record<AppId, string | null>>;
}) {
  const [query, setQuery] = useState("");
  const [target, setTarget] = useState<"all" | AppId>("all");
  const [category, setCategory] = useState("all");
  const [state, setState] = useState<StateFilter>("all");
  const q = query.trim().toLowerCase();

  // Per-target expansion. At rest the browser is a stack of target progress
  // cards, not a 321-row wall. Three rules decide whether a section's rows
  // show: a single-target event always shows them (an accordion of one is
  // pure friction), ANY active filter shows every matching section (a search
  // that lands behind a closed card reads as "no results"), and otherwise the
  // viewer's own toggle decides.
  const [open, setOpen] = useState<Partial<Record<AppId, boolean>>>({});
  const filtersActive = q !== "" || target !== "all" || category !== "all" || state !== "all";
  const forceOpen = apps.length === 1 || filtersActive;
  const sectionOpen = (id: AppId) => forceOpen || (open[id] ?? false);

  const hintsActive = Object.keys(hints).length > 0;
  const { data: session, isPending } = authClient.useSession();
  // Hydration guard, same race as auth-nav's: the session store can resolve
  // BEFORE React hydrates, making the first client render disagree with the
  // server's signed-out markup (HintButton renders a different control per
  // signedIn). Pin the first client render to signed-out; the session lands
  // one frame later.
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    // Deferred — subscribing to mount, not computing during render
    // (react-hooks/set-state-in-effect).
    const timeout = setTimeout(() => setMounted(true), 0);
    return () => clearTimeout(timeout);
  }, []);
  const signedIn = hintsActive && mounted && !isPending && !!session;
  const [purchased, setPurchased] = useState<PurchasedHints>({});
  const [hintCost, setHintCost] = useState(HINT_COST);
  const [spent, setSpent] = useState(0);

  useEffect(() => {
    if (!signedIn) return;
    let cancelled = false;
    fetch("/api/hints")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data?.enabled) return;
        setPurchased(data.purchased ?? {});
        // 0 is a real price (free hints), so only a missing cost falls back.
        setHintCost(typeof data.cost === "number" && Number.isFinite(data.cost) ? data.cost : HINT_COST);
        setSpent(Number(data.spent) || 0);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [signedIn]);

  // A successful reveal unmounts the HintButton the user just pressed and
  // renders the hint text in its place, so the focused element disappears and
  // the browser drops focus on <body> — the row this contestant was working
  // is gone from under them, on a list that runs to 110 rows. HintButton can
  // only manage focus within itself; this swap happens HERE, so the focus move
  // has to happen here too.
  //
  // Keyed by app+id rather than a ref: the revealed paragraph is rendered deep
  // inside the row map, and threading a ref down to one row of many is more
  // machinery than reading it back off the element that was just rendered.
  const justPurchased = useRef<string | null>(null);

  const onPurchased = (app: AppId, id: string, text: string, spentNow: number) => {
    justPurchased.current = hintTextId(app, id);
    setPurchased((prev) => ({ ...prev, [app]: { ...(prev[app] ?? {}), [id]: text } }));
    setSpent(spentNow);
  };

  useEffect(() => {
    const target = justPurchased.current;
    if (!target) return;
    justPurchased.current = null;
    document.getElementById(target)?.focus();
  }, [purchased]);

  const solvedSets = useMemo(() => {
    const out = new Map<AppId, Set<string>>();
    for (const [app, ids] of Object.entries(solved)) out.set(app as AppId, new Set(ids));
    return out;
  }, [solved]);
  const anySolvedData = solvedSets.size > 0;

  // Every OWASP code present on the ENABLED targets, for the category
  // filter. Walked through `apps`, not `Object.values(catalog)`: the scorer's
  // catalogue carries every target in its rubric, so a code that exists only
  // on a target the organizer unticked on /admin would otherwise be offered
  // and filter to nothing (#391).
  const categories = useMemo(() => {
    if (!catalog) return [];
    const codes = new Set<string>();
    for (const app of apps) for (const c of catalog[app.id] ?? []) if (c.owasp) codes.add(c.owasp.code);
    return [...codes].sort();
  }, [apps, catalog]);

  // ── No live catalogue: summary cards, no filters to offer. ──
  if (!catalog) {
    return (
      <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {apps.map((app) => (
          <li key={app.id}>
            <article className="ds-card flex h-full flex-col gap-2 rounded-lg border border-white/[0.06] bg-[#16162a] p-5">
              <div className="flex items-baseline justify-between">
                <h2 className="text-base font-bold text-white">{app.name}</h2>
                <span className="font-mono text-xs tabular-nums text-muted">{app.challengeCount}</span>
              </div>
              <p className="flex-1 text-sm leading-relaxed text-zinc-400">{app.blurb}</p>
              <p className="font-mono text-xs tabular-nums text-muted">
                {app.stars[0]}–{app.stars[1]} pts per challenge
              </p>
              <RepoLink app={app.id} url={forkUrls[app.id]} className="ds-link w-fit font-mono text-xs" />
            </article>
          </li>
        ))}
      </ul>
    );
  }

  // ── The queue. ──
  const sections = apps
    .map((app) => {
      const all = catalog[app.id] ?? [];
      const solvedHere = solvedSets.get(app.id) ?? new Set<string>();
      const rows = all.filter((c) => {
        if (target !== "all" && app.id !== target) return false;
        if (category !== "all" && c.owasp?.code !== category) return false;
        const isSolved = solvedHere.has(c.id);
        if (state === "open" && isSolved) return false;
        if (state === "solved" && !isSolved) return false;
        if (q !== "" && !matchChallenge(c, q) && !app.name.toLowerCase().includes(q)) return false;
        return true;
      });
      return {
        app,
        rows,
        total: all.length,
        solvedCount: all.filter((c) => solvedHere.has(c.id)).length,
        earnedPoints: all.reduce((n, c) => n + (solvedHere.has(c.id) ? c.points : 0), 0),
        maxPoints: all.reduce((n, c) => n + c.points, 0),
      };
    })
    .filter((s) => s.rows.length > 0);

  const shown = sections.reduce((n, s) => n + s.rows.length, 0);

  // The viewer's whole-board progress, computed over the FULL catalogue (not
  // the filtered rows) so narrowing the view never shrinks the totals.
  const overall = { solved: 0, total: 0, earned: 0, max: 0 };
  for (const app of apps) {
    const all = catalog[app.id] ?? [];
    const solvedHere = solvedSets.get(app.id) ?? new Set<string>();
    overall.total += all.length;
    for (const c of all) {
      overall.max += c.points;
      if (solvedHere.has(c.id)) {
        overall.solved += 1;
        overall.earned += c.points;
      }
    }
  }

  return (
    <div className="flex flex-col gap-5">
      {/* The viewer's whole-board progress — full-catalogue totals that never
          move when the filters below narrow the view. Only once solved data
          exists: signed out there is nothing personal to summarize. */}
      {anySolvedData && overall.total > 0 && (
        <div className="rounded-lg border border-white/[0.06] bg-[#16162a] px-4 py-3">
          <ProgressSummary
            done={overall.solved}
            total={overall.total}
            noun="patched"
            earned={overall.earned}
            available={overall.max}
          />
        </div>
      )}

      {/* Filter bar */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full sm:w-64">
          <svg
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted"
            width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
          >
            <circle cx="11" cy="11" r="7" />
            <path d="M21 21l-4-4" />
          </svg>
          <input
            type="search"
            id="challenge-search"
            name="challenge-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search challenges or OWASP codes"
            aria-label="Search challenges"
            className="w-full rounded-md border border-white/10 bg-white/[0.03] py-2 pl-9 pr-3 text-sm text-white placeholder:text-muted focus-visible:border-[#d4a017]/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#d4a017]"
          />
        </div>
        <label className="sr-only" htmlFor="filter-target">Target</label>
        <select id="filter-target" value={target} onChange={(e) => setTarget(e.target.value as "all" | AppId)} className={SELECT}>
          <option value="all">All targets</option>
          {apps.map((app) => (
            <option key={app.id} value={app.id}>{app.name}</option>
          ))}
        </select>
        <label className="sr-only" htmlFor="filter-owasp">OWASP category</label>
        <select id="filter-owasp" value={category} onChange={(e) => setCategory(e.target.value)} className={SELECT}>
          <option value="all">All categories</option>
          {categories.map((code) => (
            <option key={code} value={code}>{code}</option>
          ))}
        </select>
        {anySolvedData && (
          <div role="group" aria-label="Solved state" className="flex overflow-hidden rounded-md border border-white/10">
            {(["all", "open", "solved"] as StateFilter[]).map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setState(s)}
                aria-pressed={state === s}
                className={`px-3 py-2 text-xs font-medium capitalize transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[#d4a017] ${
                  state === s ? "bg-white/[0.1] text-white" : "text-zinc-400 hover:text-white"
                }`}
              >
                {s}
              </button>
            ))}
          </div>
        )}
        <span className="ml-auto font-mono text-xs tabular-nums text-muted">{shown} shown</span>
      </div>

      {spent > 0 && (
        <p className="-mt-2 font-mono text-xs tabular-nums text-[#d4a017]/80">
          💡 {hintPriceTag(spent)} spent on hints
        </p>
      )}

      {sections.length === 0 ? (
        <div className="rounded-lg border border-white/[0.06] bg-[#16162a] px-4 py-10 text-center">
          <p className="text-sm text-zinc-400">Nothing matches those filters.</p>
          <button
            type="button"
            onClick={() => {
              setQuery("");
              setTarget("all");
              setCategory("all");
              setState("all");
            }}
            className="ds-link mt-2 text-sm"
          >
            Clear the filters
          </button>
        </div>
      ) : (
        <div className="flex flex-col">
          {sections.map(({ app, rows, total, solvedCount, earnedPoints, maxPoints }) => {
            const isOpen = sectionOpen(app.id);
            return (
            <section key={app.id} className="mb-3 rounded-lg border border-white/[0.06] bg-[#16162a]">
              {/* The target header is the section's summary AND its toggle:
                  321 rows as one flat wall was the complaint, so at rest the
                  page is six progress cards and the rows live behind them. */}
              <div className="flex items-center gap-3 px-4 py-3">
                <button
                  type="button"
                  onClick={() => setOpen((prev) => ({ ...prev, [app.id]: !isOpen }))}
                  aria-expanded={isOpen}
                  disabled={forceOpen}
                  className="flex min-w-0 flex-1 items-center gap-3 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#d4a017] disabled:cursor-default"
                >
                  {!forceOpen && (
                    <svg
                      aria-hidden
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      className={`flex-none text-muted transition-transform ${isOpen ? "rotate-90" : ""}`}
                    >
                      <path d="m9 6 6 6-6 6" />
                    </svg>
                  )}
                  <h2 className="text-base font-bold text-white">{app.name}</h2>
                  {anySolvedData ? (
                    <span className="font-mono text-xs tabular-nums text-[#22c55e]">
                      {solvedCount}/{total} patched
                      <span className="text-muted">
                        {" "}
                        · {earnedPoints}/{maxPoints} pts
                      </span>
                    </span>
                  ) : (
                    <span className="font-mono text-xs tabular-nums text-muted">
                      {total} challenges · {maxPoints} pts
                    </span>
                  )}
                </button>
                {/* Outside the toggle — a link nested in a button is invalid
                    and unreachable by keyboard. */}
                <RepoLink
                  app={app.id}
                  url={forkUrls[app.id]}
                  className="ml-auto hidden flex-none font-mono text-xs text-muted transition-colors hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#d4a017] sm:inline"
                />
              </div>
              {/* The viewer's ground gained on this target, visible collapsed. */}
              {anySolvedData && (
                <div aria-hidden className="mx-4 mb-0 h-1 overflow-hidden rounded-full bg-white/[0.06]">
                  <div
                    className="h-full rounded-full bg-gradient-to-r from-[#2563eb] to-[#14b8a6]"
                    style={fillStyle(total > 0 ? (solvedCount / total) * 100 : 0, solvedCount)}
                  />
                </div>
              )}
              {isOpen && (
                <>
                {/* The repo link in the card's header row is `hidden
                    sm:inline` — there is no room for it beside the title at
                    320px — which left a phone with no route to the target's
                    code at all. The expanded panel has the width, so the link
                    lives here for the narrow layout and there for the wide
                    one, never both. */}
                <RepoLink
                  app={app.id}
                  url={forkUrls[app.id]}
                  className="ds-link mx-4 mb-1 mt-2 block w-fit font-mono text-xs sm:hidden"
                />
                <ul className="grid grid-cols-1 gap-x-8 px-4 pb-3 pt-2 md:grid-cols-2">
                  {rows.map((c) => {
                    const isSolved = solvedSets.get(app.id)?.has(c.id) ?? false;
                    const ownedText = purchased[app.id]?.[c.id];
                    const hasHint = hints[app.id]?.includes(c.id) ?? false;
                    return (
                      <li key={c.id} className="flex flex-col gap-1 border-b border-white/[0.04] py-2">
                        <div className="flex items-center gap-2.5">
                          <span
                            aria-hidden
                            className={`h-2 w-2 flex-none rounded-full ${
                              isSolved ? "bg-[#22c55e]" : "border border-[#8f8f9b]/50"
                            }`}
                          />
                          <span
                            className={`min-w-0 flex-1 truncate text-sm ${
                              isSolved ? "text-muted" : "text-zinc-300"
                            }`}
                            title={c.description}
                          >
                            {c.description}
                            {isSolved && <span className="sr-only"> (patched)</span>}
                          </span>
                          <span className="flex-none font-mono text-xs tabular-nums text-muted">
                            {pointsTag(c.points)}
                          </span>
                          {hasHint && !ownedText && (
                            <HintButton app={app.id} id={c.id} cost={hintCost} signedIn={signedIn} onPurchased={onPurchased} />
                          )}
                          {c.owasp && <OwaspBadge code={c.owasp.code} />}
                        </div>
                        {ownedText && (
                          <p
                            id={hintTextId(app.id, c.id)}
                            tabIndex={-1}
                            className="ml-[18px] rounded border-l-2 border-[#d4a017]/50 bg-[#d4a017]/[0.06] px-2 py-1 text-[11px] leading-relaxed text-[#d4a017]/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#d4a017]"
                          >
                            <span aria-hidden="true">💡</span>{" "}
                            <span className="sr-only">Hint: </span>
                            {ownedText}
                          </p>
                        )}
                      </li>
                    );
                  })}
                    </ul>
                </>
              )}
            </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
