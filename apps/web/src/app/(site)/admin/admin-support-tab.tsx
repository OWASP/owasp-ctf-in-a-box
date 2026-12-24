"use client";

// Live-event support: act on ONE contestant or ONE team (issue #168).
//
// Before this, the only destructive control in the panel was the master reset,
// so an organizer facing a single stuck contestant chose between doing nothing
// and wiping the event. This tab is the missing middle.
//
// Find first, then act. The organizer searches by name (GET
// /api/admin/players), picks a row, and every action after that carries the
// chosen row's player id, never a typed name. Every destructive control stays
// disabled until that player's lookup has returned, because the whole failure
// mode this tab has to avoid is an organizer resetting the wrong person while
// a room waits. Seeing the score you are about to delete is the guard.
//
// Self-contained state, same reasoning as admin-admins-tab: this talks to its
// own endpoints with their own shapes, and folding it into the shell's shared
// settings `apply` would make that helper mean two different things.

import { useEffect, useRef, useState } from "react";
import type { ConfirmState } from "./types";
import AdminAdjustments, { SupportResultLine, type SupportResult } from "./admin-adjustments";
import AdminHeldScores from "./admin-held-scores";
import { unlinkGithubBlockReason } from "@/lib/unlink-github";
import { USERNAME_MAX } from "@/lib/username-rules";
import { adminTime } from "@/lib/event-time";

/** The shape `GET /api/admin/ops/user` answers with — mirrors `UserDetail` in
 *  lib/admin-ops-store.ts (a value import would drag `server-only` into the
 *  client bundle). Exported so the pure builders below can be tested against
 *  a hand-built record. */
export type UserDetail = {
  id: string;
  name: string;
  team: { slug: string; name: string; captain: string | null; isCaptain: boolean; joinedAt: string | null } | null;
  firstTeamAt: string | null;
  quiz: { answered: number; points: number; attempts: number };
  classic: { solved: number; points: number; attempts: number };
  secureDev: { solves: number };
  hints: { bought: number; spent: number };
  /** Null when the player has no link, and when Secure Development is off. */
  github: { login: string; linkedAt: number | null } | null;
  /** A `github` account row with or without a link; false when Secure
   *  Development is off. */
  githubAccount: boolean;
  known: boolean;
  /** Mirrors the store's flags so Unlink GitHub can be disabled before confirm.
   *  Null when the lookup could not read them. */
  hasUsername: boolean | null;
  hasPassword: boolean | null;
};

/** One search result: what `GET /api/admin/players` answers per player. */
export type PlayerRow = { id: string; name: string; image: string | null };

/** The search request for what the organizer typed. */
export function playerSearchUrl(query: string): string {
  return `/api/admin/players?q=${encodeURIComponent(query.trim())}`;
}

/** The GitHub login a search could name (an optional leading @), whose held
 *  Secure Development scores Support shows next to the matching players; a
 *  query that cannot be a login names none. */
export function githubLoginOf(query: string): string | undefined {
  const login = query.trim().replace(/^@/, "").toLowerCase();
  return /^[a-z\d](?:[a-z\d]|-(?=[a-z\d])){0,38}$/.test(login) ? login : undefined;
}

/** What an empty search says. A query that could be a GitHub login also
 *  points at the held scores listed below it: a PR author who never linked a
 *  kit account has no player to match, only held scores. */
export function noMatchText(heldLogin: string | undefined): string {
  return heldLogin
    ? `No kit account matches that name. Secure Development scores held for @${heldLogin}, if any, are listed below.`
    : "No player matches that name.";
}

/** Numbers requests so only the newest one's answer is applied. */
export type RequestSequence = { next: () => number; isLatest: (n: number) => boolean };

export function requestSequence(): RequestSequence {
  let latest = 0;
  return { next: () => ++latest, isLatest: (n) => n === latest };
}

/** Runs `request` as the newest in `seq`. A request started after it makes
 *  this one stale, so its answer (or its failure) comes back as
 *  `{ current: false }` and the caller leaves the screen to the newer one. */
export async function latestOnly<T>(
  seq: RequestSequence,
  request: () => Promise<T>,
): Promise<{ current: false } | { current: true; ok: true; value: T } | { current: true; ok: false }> {
  const n = seq.next();
  try {
    const value = await request();
    return seq.isLatest(n) ? { current: true, ok: true, value } : { current: false };
  } catch {
    return seq.isLatest(n) ? { current: true, ok: false } : { current: false };
  }
}

/** A search goes out only with something to search for and no request in
 *  flight; the Enter key and the button share this rule. */
export function canSearch(query: string, pending: boolean): boolean {
  return !pending && query.trim() !== "";
}

/** The lookup request for a chosen player. */
export function lookupUrl(id: string): string {
  return `/api/admin/ops/user?id=${encodeURIComponent(id)}`;
}

/** The JSON body of every per-player action: the chosen player's id plus the
 *  action's own fields. The id is the only way a player is named to the
 *  server, so a display name can never select the wrong account. */
export function playerActionBody(detail: Pick<UserDetail, "id">, extra: Record<string, unknown>): string {
  return JSON.stringify({ id: detail.id, ...extra });
}

/** The figures the contestant card shows, in reading order — every module
 *  the reset below touches (quiz, classic) plus Secure Development and
 *  hints. Pure, so a test can pin the figures without a lookup having
 *  returned. Exported for direct testing. */
export function contestantStats(detail: UserDetail): { label: string; value: number }[] {
  return [
    { label: "Quiz pts", value: detail.quiz.points },
    { label: "Jeopardy pts", value: detail.classic.points },
    { label: "Quiz answered", value: detail.quiz.answered },
    { label: "Jeopardy solved", value: detail.classic.solved },
    { label: "Secure Development solves", value: detail.secureDev.solves },
    { label: "Attempts", value: detail.quiz.attempts + detail.classic.attempts },
    { label: "Hints bought", value: detail.hints.bought },
    { label: "Hints spend", value: detail.hints.spent },
  ];
}

/** The reset-progress confirmation, with the total the reset will actually
 *  remove: quiz AND classic points — `resetUserProgress` clears both
 *  (admin-ops-store.ts). The Secure Development warning is separate because
 *  it is the part the organizer has to act on, and it only applies when there
 *  are such solves. Exported for direct testing. */
export function resetProgressConfirm(detail: UserDetail): {
  title: string;
  requireType: string;
  confirmLabel: string;
  body: string;
  warning: string | null;
} {
  const total = detail.quiz.points + detail.classic.points;
  return {
    title: `Reset ${detail.name}'s progress?`,
    requireType: detail.name,
    confirmLabel: "Reset progress",
    body: `${playerIdLine(detail.id)} Clears their quiz answers, classic solves, attempts and hints — ${total} points in total. Their account and team stay.`,
    warning:
      detail.secureDev.solves > 0
        ? `Their ${detail.secureDev.solves} Secure Development solves are re-ingested from PR comments and will come back if that PR is scored again.`
        : null,
  };
}

/** Display names are not unique, so every destructive confirmation names the
 *  player's id too: it is what the action is sent with, and the only thing
 *  that tells two same-named accounts apart. */
export function playerIdLine(id: string): string {
  return `Player id ${id}.`;
}

/** The delete-contestant confirmation's title, typed name and id line.
 *  Exported for direct testing. */
export function deleteContestantConfirm(detail: Pick<UserDetail, "id" | "name">): {
  title: string;
  requireType: string;
  idLine: string;
  body: string;
} {
  return {
    title: `Delete ${detail.name}?`,
    requireType: detail.name,
    idLine: playerIdLine(detail.id),
    body: "This deletes their account, progress and team membership. Their GitHub login cannot be linked to another account until the next master reset.",
  };
}

/** The reset-password confirmation, shown before a code is issued. */
export function resetCodeConfirm(detail: Pick<UserDetail, "id" | "name">): {
  title: string;
  confirmLabel: string;
  body: string;
} {
  return {
    title: `Reset ${detail.name}'s password?`,
    confirmLabel: "Issue reset code",
    body: `${playerIdLine(detail.id)} This issues a one-time code. Issuing another code replaces it.`,
  };
}

/** The unlink-GitHub confirmation. */
export function unlinkGithubConfirm(detail: Pick<UserDetail, "id" | "name" | "github">): {
  title: string;
  confirmLabel: string;
  body: string;
} {
  return {
    title: `Unlink GitHub from ${detail.name}?`,
    confirmLabel: "Unlink GitHub",
    body: detail.github
      ? `${playerIdLine(detail.id)} Removes the link to ${detail.github.login}. They can link a GitHub account again from their profile.`
      : `${playerIdLine(detail.id)} Removes the GitHub account a refused link left on their kit account. They can link a GitHub account again from their profile.`,
  };
}

/** Whether the card offers Unlink GitHub: a recorded link, or a GitHub
 *  account row a refused link left behind with no link. */
export function canUnlinkGithub(detail: Pick<UserDetail, "github" | "githubAccount">): boolean {
  return detail.github !== null || detail.githubAccount;
}

/** The card's GitHub line, or null when there is no link to show. */
export function githubLoginLine(detail: Pick<UserDetail, "github">): string | null {
  return detail.github ? `GitHub login ${detail.github.login}` : null;
}

/** The one place a reset code is shown. It is held in component state only
 *  and is not requested again: closing the dialog loses it. */
export function ResetCodeDialog({
  code,
  expiresAt,
  onClose,
}: {
  code: string;
  expiresAt: string;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div
      role="dialog"
      aria-label="Password reset code"
      className="flex flex-col gap-2 rounded-md border border-[#d4a017]/40 bg-[#d4a017]/10 p-3"
    >
      <p className="font-mono text-lg tracking-wider text-white">{code}</p>
      <p className="text-sm text-zinc-300">Expires at {adminTime(expiresAt, "UTC", { year: true })}</p>
      <p className="text-sm text-zinc-300">Hand this to the player in person. It works once, for 15 minutes.</p>
      <div className="flex gap-2">
        <button
          type="button"
          className={BTN}
          onClick={() => {
            void navigator.clipboard
              ?.writeText(code)
              .then(() => setCopied(true))
              .catch(() => setCopied(false));
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
        <button type="button" className={DANGER} onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}

/** The remove-from-team confirmation's title and id line. Exported for
 *  direct testing. */
export function removeFromTeamConfirm(detail: Pick<UserDetail, "id" | "name" | "team">): {
  title: string;
  idLine: string;
} {
  return { title: `Remove ${detail.name} from ${detail.team?.name}?`, idLine: playerIdLine(detail.id) };
}

/** The two things the contestant card says about their team, built purely so
 *  they are provable: the card itself sits behind a lookup and never appears
 *  in a static render (see this file's test header).
 *
 *  `joined` states UTC. Every other timestamp on this tab does — the line
 *  directly beneath this one says so — and a bare "2026-09-03 01:45" beside it
 *  invites the reader to assume local (audit F21).
 *
 *  `actionSlug` is the slug the card already holds. The team actions further
 *  down took it hand-typed, so the commonest ticket on this tab ("the captain
 *  vanished") began by retyping a slug from the line above. Null for a
 *  contestant on no team, which is what hides the control. Exported for direct
 *  testing. */
/** The player card's team control: Add for a teamless player, Move for
 *  one already on a team. Works whatever the registration state. */
export function addToTeamLabel(team: { slug: string } | null): "Add to team" | "Move to team" {
  return team ? "Move to team" : "Add to team";
}

/** The notice after an add or move, naming the team they came from. */
export function addToTeamNotice(data: { name: string; from: string | null }, slug: string): string {
  return data.from ? `Moved ${data.name} from ${data.from} to ${slug}.` : `Added ${data.name} to ${slug}.`;
}

export function teamCardSummary(detail: UserDetail): { joined: string | null; actionSlug: string | null } {
  return {
    joined: detail.team?.joinedAt ? `joined ${adminTime(detail.team.joinedAt, "UTC", { year: true })}` : null,
    actionSlug: detail.team?.slug ?? null,
  };
}

const FIELD =
  "w-full rounded-md border border-white/10 bg-white/[0.03] px-3 py-1.5 text-sm text-white placeholder:text-muted focus-visible:border-[#d4a017]/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#d4a017]";
// Both action styles carry a DESIGNED disabled state, not an opacity fade.
// Every control on this tab is disabled at rest (nothing is actionable until
// a lookup returns or both team fields are filled), so the disabled state is
// the one an organizer sees on arrival — and the old pair sent opposite
// signals for the same gating: a solid-blue "Transfer captaincy" that looked
// live next to a faded "Disband team" that looked dead (issue #200, 3.2).
// Same treatment as team-card.tsx's PAIRED_ACTION_CLASS, the #195 fix.
const BTN =
  "flex-none rounded-md bg-[#2563eb] px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-[#1d4ed8] " +
  "disabled:cursor-not-allowed disabled:border disabled:border-white/10 disabled:bg-transparent disabled:text-zinc-500";
const DANGER =
  "flex-none rounded-md border border-[#e53e3e]/50 px-3 py-1.5 text-sm text-[#e53e3e] transition-colors hover:bg-[#e53e3e]/10 " +
  "disabled:cursor-not-allowed disabled:border-white/10 disabled:bg-transparent disabled:text-zinc-500";

function Stat({ label, value }: { label: string; value: string | number }) {
  return (
    <div>
      <p className="text-xs uppercase tracking-wide text-muted">{label}</p>
      <p className="font-mono text-sm tabular-nums text-white">{value}</p>
    </div>
  );
}

/** The player's full id as secondary text. The whole UUID, not a prefix: a
 *  shortened id is not guaranteed to tell two accounts apart. */
function PlayerId({ id }: { id: string }) {
  return <bdi className="break-all font-mono text-xs text-muted">{id}</bdi>;
}

/** One search result's label: avatar, name, and the id that tells two
 *  same-named players apart. Exported for direct testing. */
export function PlayerResultLabel({ player }: { player: PlayerRow }) {
  return (
    <>
      {player.image && (
        // eslint-disable-next-line @next/next/no-img-element -- a GitHub avatar URL, not a local asset to optimize
        <img src={player.image} alt="" width={20} height={20} className="h-5 w-5 rounded-full" />
      )}
      <span className="flex min-w-0 flex-col">
        <bdi className="font-mono">{player.name}</bdi>
        <PlayerId id={player.id} />
      </span>
    </>
  );
}

/** The card's heading: the chosen player's name with their full id beneath.
 *  Exported for direct testing. */
export function PlayerIdentity({ detail }: { detail: Pick<UserDetail, "id" | "name"> }) {
  return (
    <span className="flex min-w-0 flex-col">
      <bdi className="font-mono text-white">{detail.name}</bdi>
      <PlayerId id={detail.id} />
    </span>
  );
}

export default function AdminSupportTab({
  setConfirm,
}: {
  setConfirm: (c: ConfirmState | null) => void;
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<PlayerRow[] | null>(null);
  const [heldLogin, setHeldLogin] = useState<string | undefined>(undefined);
  /** Bumped by every search, so searching the same login again re-reads its
   *  held scores (after a failed read, say) instead of keeping the old view. */
  const [searchGen, setSearchGen] = useState(0);
  const [detail, setDetail] = useState<UserDetail | null>(null);
  /** Set when a reload of the player on the card fails. The card and its
   *  notice stay; this is the only sign the figures were not re-read. */
  const [cardStale, setCardStale] = useState(false);
  /** The id on the card right now. An action closes over the player it
   *  changed; this is how that callback tells they are still the one shown. */
  const shownId = useRef<string | undefined>(undefined);
  useEffect(() => {
    shownId.current = detail?.id;
  }, [detail?.id]);
  const [pending, setPending] = useState(false);
  /** The latest action's outcome. Starting another action, or picking a
   *  different player, replaces it. A refresh of the same player does not. */
  const [result, setResult] = useState<SupportResult | null>(null);
  /** Bumped when an action starts or another player is picked. A request
   *  reports only while this is still the value it started with, so a slow
   *  answer cannot replace the outcome of whatever the organizer did next. */
  const actionGen = useRef(0);
  const [lookupSeq] = useState(requestSequence);

  const [teamSlug, setTeamSlug] = useState("");
  /** The team-actions slug field, so the contestant card can hand it the
   *  slug it already knows and put the cursor there (audit F21). */
  const teamSlugRef = useRef<HTMLInputElement>(null);
  const [addSlug, setAddSlug] = useState("");
  const [addOverride, setAddOverride] = useState(false);
  const [renameTo, setRenameTo] = useState("");
  const [resetCode, setResetCode] = useState<{ code: string; expiresAt: string } | null>(null);

  function beginAction(): number {
    actionGen.current += 1;
    return actionGen.current;
  }

  function reportCurrent(gen: number, next: SupportResult) {
    if (actionGen.current === gen) setResult(next);
  }

  /** Runs a request and records the outcome against `id`, beside that control.
   *  `after` re-reads the contestant when one is on screen, so the panel never
   *  shows a score that an action on this very tab just deleted. */
  async function run(
    id: string,
    fn: () => Promise<Response>,
    describe: (data: Record<string, unknown>) => string,
    after?: () => Promise<void>,
  ) {
    const gen = beginAction();
    setPending(true);
    setResult(null);
    try {
      const res = await fn();
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        reportCurrent(gen, { id, tone: "err", text: typeof data.error === "string" ? data.error : "Request failed" });
        return;
      }
      // describe stores the reset code. A newer action owns the notice, so a
      // stale answer must not store that code or report. The mutation has
      // already landed, so after still reconciles, and each callback leaves
      // a player who has since been replaced on screen.
      if (actionGen.current !== gen) {
        if (after) await after();
        return;
      }
      reportCurrent(gen, { id, tone: "ok", text: describe(data) });
      if (after) await after();
    } catch {
      reportCurrent(gen, { id, tone: "err", text: "Request failed" });
    } finally {
      setPending(false);
    }
  }

  async function search() {
    if (!canSearch(query, pending)) return;
    const gen = beginAction();
    setPending(true);
    setResult(null);
    // The previous answer goes with the previous query: a stale empty result
    // would otherwise say the new login matches no account before it is read.
    setResults(null);
    setHeldLogin(githubLoginOf(query));
    setSearchGen((n) => n + 1);
    try {
      const res = await fetch(playerSearchUrl(query));
      const data = (await res.json().catch(() => ({}))) as { players?: PlayerRow[]; error?: string };
      if (!res.ok || !Array.isArray(data.players)) {
        reportCurrent(gen, { id: "search", tone: "err", text: data.error ?? "Search failed" });
        setResults(null);
        return;
      }
      setResults(data.players);
    } catch {
      reportCurrent(gen, { id: "search", tone: "err", text: "Search failed" });
      setResults(null);
    } finally {
      setPending(false);
    }
  }

  async function lookup(id: string) {
    if (id !== detail?.id) {
      actionGen.current += 1;
      setResetCode(null);
      setResult(null);
    }
    const gen = actionGen.current;
    setPending(true);
    const out = await latestOnly(lookupSeq, async () => {
      const res = await fetch(lookupUrl(id));
      const data = (await res.json().catch(() => ({}))) as UserDetail & { error?: string };
      return { ok: res.ok, data };
    });
    // A newer lookup owns the card, the error line and the pending flag.
    if (!out.current) return;
    if (!out.ok || !out.value.ok) {
      reportCurrent(gen, { id: "lookup", tone: "err", text: (out.ok && out.value.data.error) || "Lookup failed" });
      setDetail(null);
    } else {
      setDetail(out.value.data);
      setRenameTo(out.value.data.name);
      setCardStale(false);
    }
    setPending(false);
  }

  const refresh = async () => {
    const id = detail?.id;
    if (!id || shownId.current !== id) return;
    const out = await latestOnly(lookupSeq, async () => {
      const res = await fetch(lookupUrl(id));
      const data = (await res.json()) as UserDetail & { error?: string };
      return { ok: res.ok, data };
    });
    // A newer lookup, or a different player now on the card, owns the screen.
    if (!out.current || shownId.current !== id) return;
    if (!out.ok || !out.value.ok) {
      setCardStale(true);
      return;
    }
    setDetail(out.value.data);
    setRenameTo(out.value.data.name);
    setCardStale(false);
  };

  /** Warnings the server returns (the Secure Development re-ingest caveat)
   *  ride along with the success notice — they are the part an organizer has
   *  to act on, so they must not be swallowed by a cheerful "done". */
  const withWarnings = (base: string, data: Record<string, unknown>) => {
    const warnings = Array.isArray(data.warnings) ? (data.warnings as string[]) : [];
    return warnings.length ? `${base} — ${warnings.join(" ")}` : base;
  };

  const unlinkBlock =
    detail && canUnlinkGithub(detail) ? unlinkGithubBlockReason(detail.hasUsername, detail.hasPassword) : null;

  return (
    <div className="flex flex-col gap-6">
      <section className="flex flex-col gap-3">
        <div>
          <h3 className="text-sm font-semibold text-white">Find a contestant</h3>
          <p className="text-sm text-muted">
            Search by name, then pick the player. Every control below stays disabled until you have picked one.
          </p>
        </div>
        <div className="flex gap-2">
          <input
            id="support-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void search();
            }}
            placeholder="Name or GitHub login"
            aria-label="Name or GitHub login"
            className={FIELD}
          />
          <button type="button" disabled={!canSearch(query, pending)} onClick={() => void search()} className={BTN}>
            Search
          </button>
          <SupportResultLine result={result} id="search" />
          <SupportResultLine result={result} id="lookup" />
          {result?.id === "delete" && result.tone === "ok" && <SupportResultLine result={result} id="delete" />}
        </div>
        {results && results.length === 0 && <p className="text-sm text-muted">{noMatchText(heldLogin)}</p>}
        {results && results.length > 0 && (
          <ul className="flex flex-col gap-1" aria-label="Matching players">
            {results.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  disabled={pending}
                  aria-pressed={detail?.id === p.id}
                  onClick={() => void lookup(p.id)}
                  className="flex w-full items-center gap-2 rounded-md border border-white/10 px-2.5 py-1.5 text-left text-sm text-zinc-300 transition-colors hover:border-[#2563eb]/60 hover:text-white aria-pressed:border-[#2563eb]/60 aria-pressed:text-white disabled:opacity-40"
                >
                  <PlayerResultLabel player={p} />
                </button>
              </li>
            ))}
          </ul>
        )}
        {heldLogin && <AdminHeldScores key={`${heldLogin}:${searchGen}`} login={heldLogin} />}
      </section>

      {detail && (
        <section className="flex flex-col gap-3 rounded-md border border-white/[0.06] bg-white/[0.02] p-4">
          <div className="flex items-center justify-between gap-2">
            <PlayerIdentity detail={detail} />
            {!detail.known && (
              <span className="rounded border border-[#d4a017]/40 bg-[#d4a017]/10 px-1.5 py-0.5 text-xs uppercase tracking-wide text-[#d4a017]">
                no data yet
              </span>
            )}
          </div>
          {cardStale && (
            <p className="text-sm text-muted" role="status">
              Couldn&apos;t reload this player, so these values may be out of date. Pick the player again to refresh.
            </p>
          )}

          <p className="text-sm text-zinc-400">
            {detail.team ? (
              <>
                Team <bdi className="font-mono text-white">{detail.team.name}</bdi>
                <span className="text-muted"> ({detail.team.slug})</span>
                {detail.team.isCaptain && <span className="text-[#d4a017]"> — captain</span>}
              </>
            ) : (
              "On no team."
            )}
            {teamCardSummary(detail).joined && (
              <span className="text-muted"> — {teamCardSummary(detail).joined}</span>
            )}
          </p>

          {/* The card already holds the slug; the team actions below took it
              hand-typed. The common ticket ("the captain vanished") started
              with retyping a slug from the line directly above (audit F21).
              This fills that field and puts the cursor in it, and deliberately
              stops there: Disband and Transfer keep their confirmations where
              they are rather than gaining a second trigger on a card whose
              subject is a person, not a team. */}
          {detail.team && (
            <p>
              <button
                type="button"
                disabled={pending}
                onClick={() => {
                  const slug = teamCardSummary(detail).actionSlug;
                  if (!slug) return;
                  setTeamSlug(slug);
                  teamSlugRef.current?.focus();
                }}
                className="rounded-md border border-white/10 px-2.5 py-1 text-sm text-zinc-300 transition-colors hover:border-[#2563eb]/60 hover:text-white disabled:opacity-40"
              >
                Team actions for {detail.team.slug}
              </button>
            </p>
          )}

          {detail.firstTeamAt && (
            <p className="text-sm text-muted">
              First on a team {adminTime(detail.firstTeamAt, "UTC", { year: true })}
              {detail.team?.joinedAt && detail.firstTeamAt !== detail.team.joinedAt && " (has switched teams since)"}
            </p>
          )}

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
            {contestantStats(detail).map((s) => (
              <Stat key={s.label} label={s.label} value={s.value} />
            ))}
          </div>

          {githubLoginLine(detail) && (
            <p className="text-sm text-zinc-400">
              GitHub login <bdi className="font-mono text-white">{detail.github?.login}</bdi>
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2 border-t border-white/[0.06] pt-3">
            <label htmlFor="support-rename" className="text-sm text-zinc-400">
              Username
            </label>
            <input
              id="support-rename"
              maxLength={USERNAME_MAX}
              value={renameTo}
              onChange={(e) => setRenameTo(e.target.value)}
              className="w-48 rounded-md border border-white/10 bg-white/[0.03] px-2 py-1 font-mono text-sm text-white focus-visible:border-[#d4a017]/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#d4a017]"
            />
            <button
              type="button"
              disabled={pending || !renameTo.trim()}
              className={BTN}
              onClick={() => {
                void (async () => {
                  const gen = beginAction();
                  setPending(true);
                  setResult(null);
                  try {
                    const res = await fetch("/api/admin/ops/user", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: playerActionBody(detail, { action: "rename", username: renameTo }),
                    });
                    const data = (await res.json().catch(() => ({}))) as { error?: string; to?: string };
                    if (!res.ok) {
                      reportCurrent(gen, { id: "rename", tone: "err", text: data.error ?? "Rename failed" });
                      return;
                    }
                    reportCurrent(gen, { id: "rename", tone: "ok", text: `Renamed to ${data.to ?? renameTo.trim()}.` });
                    await refresh();
                  } catch {
                    reportCurrent(gen, { id: "rename", tone: "err", text: "Rename failed" });
                  } finally {
                    setPending(false);
                  }
                })();
              }}
            >
              Save
            </button>
            <SupportResultLine result={result} id="rename" />
          </div>

          {resetCode && (
            <ResetCodeDialog code={resetCode.code} expiresAt={resetCode.expiresAt} onClose={() => setResetCode(null)} />
          )}

          <div className="flex flex-wrap gap-2 border-t border-white/[0.06] pt-3">
            <button
              type="button"
              disabled={pending}
              className={DANGER}
              onClick={() => {
                const c = resetCodeConfirm(detail);
                setConfirm({
                  title: c.title,
                  danger: true,
                  confirmLabel: c.confirmLabel,
                  body: c.body,
                  onConfirm: () => {
                    // A new issue voids the code on screen whether or not its
                    // answer arrives, so the old one is never left to hand over.
                    setResetCode(null);
                    return run(
                      "reset-code",
                      () =>
                        fetch("/api/admin/ops/user", {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: playerActionBody(detail, { action: "reset-code" }),
                        }),
                      (data) => {
                        if (typeof data.code === "string" && typeof data.expiresAt === "string") {
                          setResetCode({ code: data.code, expiresAt: data.expiresAt });
                        }
                        return `Issued a reset code for ${detail.name}.`;
                      },
                    );
                  },
                });
              }}
            >
              Reset password
            </button>
            <SupportResultLine result={result} id="reset-code" />

            {/* Own row, like Remove from team: the reload can drop the button,
                and the result has to stay with it rather than beside Reset password. */}
            {(canUnlinkGithub(detail) || result?.id === "unlink") && (
              <div className="flex w-full flex-wrap items-center gap-2">
                {canUnlinkGithub(detail) && (
                  <button
                    type="button"
                    disabled={pending || unlinkBlock !== null}
                    className={DANGER}
                    onClick={() => {
                      if (unlinkBlock) return;
                      const c = unlinkGithubConfirm(detail);
                      setConfirm({
                        title: c.title,
                        danger: true,
                        confirmLabel: c.confirmLabel,
                        body: c.body,
                        onConfirm: () =>
                          run(
                            "unlink",
                            () =>
                              fetch("/api/admin/ops/user", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: playerActionBody(detail, { action: "unlink-github" }),
                              }),
                            () => `Unlinked GitHub from ${detail.name}.`,
                            refresh,
                          ),
                      });
                    }}
                  >
                    Unlink GitHub
                  </button>
                )}
                {unlinkBlock && <p className="text-sm text-muted">{unlinkBlock}</p>}
                <SupportResultLine result={result} id="unlink" />
              </div>
            )}
          </div>

          <div className="flex flex-wrap gap-2 border-t border-white/[0.06] pt-3">
            <button
              type="button"
              disabled={pending}
              className={DANGER}
              onClick={() => {
                const c = resetProgressConfirm(detail);
                setConfirm({
                  title: c.title,
                  danger: true,
                  requireType: c.requireType,
                  confirmLabel: c.confirmLabel,
                  body: (
                    <>
                      {c.body}
                      {c.warning && (
                        <>
                          {" "}
                          <strong>{c.warning}</strong> Close the PR or freeze scoring to make this stick.
                        </>
                      )}
                    </>
                  ),
                  onConfirm: () =>
                    run(
                      "reset",
                      () =>
                        fetch("/api/admin/ops/user", {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: playerActionBody(detail, { action: "reset" }),
                        }),
                      (data) => withWarnings(`Reset ${detail.name}.`, data),
                      refresh,
                    ),
                });
              }}
            >
              Reset progress
            </button>
            <SupportResultLine result={result} id="reset" />

            <button
              type="button"
              disabled={pending}
              className={DANGER}
              onClick={() => {
                const c = deleteContestantConfirm(detail);
                setConfirm({
                  title: c.title,
                  danger: true,
                  requireType: c.requireType,
                  confirmLabel: "Delete contestant",
                  body: (
                    <>
                      {c.idLine} {c.body}
                      {detail.team?.isCaptain && (
                        <>
                          {" "}
                          <strong>
                            They captain &ldquo;<bdi>{detail.team.name}</bdi>&rdquo; — transfer the captaincy or disband that team first.
                          </strong>
                        </>
                      )}
                    </>
                  ),
                  onConfirm: () => {
                    const deletedId = detail.id;
                    return run(
                      "delete",
                      () =>
                        fetch("/api/admin/ops/user", {
                          method: "DELETE",
                          headers: { "Content-Type": "application/json" },
                          body: playerActionBody(detail, {}),
                        }),
                      (data) => withWarnings(`Deleted ${detail.name}.`, data),
                      async () => {
                        setDetail((current) => (current?.id === deletedId ? null : current));
                        setResults((rows) => rows?.filter((player) => player.id !== deletedId) ?? null);
                      },
                    );
                  },
                });
              }}
            >
              Delete contestant
            </button>
            {result?.id === "delete" && result.tone === "err" && <SupportResultLine result={result} id="delete" />}

            {/* Own row: refresh drops the button once the player has no team,
                and the result has to stay without sliding next to Delete. */}
            {((detail.team && !detail.team.isCaptain) || result?.id === "remove-member") && (
              <div className="flex w-full flex-wrap items-center gap-2">
                {detail.team && !detail.team.isCaptain && (
                  <button
                    type="button"
                    disabled={pending}
                    className={DANGER}
                    onClick={() => {
                      const c = removeFromTeamConfirm(detail);
                      setConfirm({
                        title: c.title,
                        danger: true,
                        confirmLabel: "Remove from team",
                        body: <>{c.idLine} Their progress is kept — only the membership goes.</>,
                        onConfirm: () =>
                          run(
                            "remove-member",
                            () =>
                              fetch("/api/admin/ops/team", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: playerActionBody(detail, { slug: detail.team?.slug, action: "remove-member" }),
                              }),
                            () => `Removed ${detail.name} from ${detail.team?.slug}.`,
                            refresh,
                          ),
                      });
                    }}
                  >
                    Remove from team
                  </button>
                )}
                <SupportResultLine result={result} id="remove-member" />
              </div>
            )}
          </div>

          {/* The way back for a player who left after registration
              closed (they can't rejoin on their own), and a move between
              teams. Same atomic checks as a join; the cap applies unless
              overridden. */}
          <div className="flex flex-wrap items-center gap-2 border-t border-white/[0.06] pt-3">
            <label htmlFor="support-add-slug" className="text-sm text-zinc-400">
              {addToTeamLabel(detail.team)}
            </label>
            <input
              id="support-add-slug"
              value={addSlug}
              onChange={(e) => setAddSlug(e.target.value)}
              placeholder="team slug"
              className="w-40 rounded-md border border-white/10 bg-white/[0.03] px-2 py-1 font-mono text-sm text-white focus-visible:border-[#d4a017]/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#d4a017]"
            />
            <label className="flex items-center gap-1.5 text-sm text-zinc-400">
              <input type="checkbox" checked={addOverride} onChange={(e) => setAddOverride(e.target.checked)} />
              over the team-size cap
            </label>
            <button
              type="button"
              disabled={pending || !addSlug.trim()}
              className={BTN}
              onClick={() => {
                const slug = addSlug.trim();
                void run(
                  "add-member",
                  () =>
                    fetch("/api/admin/ops/team", {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: playerActionBody(detail, { slug, action: "add-member", overrideCap: addOverride }),
                    }),
                  (data) =>
                    addToTeamNotice(
                      { name: typeof data.name === "string" ? data.name : detail.name, from: typeof data.from === "string" ? data.from : null },
                      slug,
                    ),
                  async () => {
                    if (shownId.current !== detail.id) return;
                    setAddSlug("");
                    setAddOverride(false);
                    await refresh();
                  },
                );
              }}
            >
              {addToTeamLabel(detail.team)}
            </button>
            <SupportResultLine result={result} id="add-member" />
          </div>
        </section>
      )}

      <section className="flex flex-col gap-3 border-t border-white/[0.06] pt-5">
        <div>
          <h3 className="text-sm font-semibold text-white">Team actions</h3>
          <p className="text-sm text-muted">
            The captain-only controls, for when the captain is unreachable — a captainless team
            cannot rename, remove anyone, regenerate its code, or disband on its own. To hand a
            team over, find the new captain above first.
          </p>
        </div>

        <div className="flex flex-col gap-2 sm:flex-row">
          <input
            id="support-team-slug"
            ref={teamSlugRef}
            value={teamSlug}
            onChange={(e) => setTeamSlug(e.target.value)}
            placeholder="team-slug"
            aria-label="Team slug"
            className={FIELD}
          />
        </div>

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={pending || !teamSlug.trim() || !detail}
            className={BTN}
            onClick={() => {
              if (!detail) return;
              setConfirm({
                title: `Make ${detail.name} captain of ${teamSlug.trim()}?`,
                confirmLabel: "Transfer captaincy",
                body: <>{playerIdLine(detail.id)} They must already be a member of that team.</>,
                onConfirm: () =>
                  run(
                    "transfer",
                    () =>
                      fetch("/api/admin/ops/team", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: playerActionBody(detail, { slug: teamSlug.trim(), action: "transfer-captain" }),
                      }),
                    () => `${detail.name} now captains ${teamSlug.trim()}.`,
                    refresh,
                  ),
              });
            }}
          >
            {detail ? `Make ${detail.name} captain` : "Transfer captaincy"}
          </button>
          <SupportResultLine result={result} id="transfer" />

          <button
            type="button"
            disabled={pending || !teamSlug.trim()}
            className={DANGER}
            onClick={() =>
              setConfirm({
                title: `Disband ${teamSlug.trim()}?`,
                danger: true,
                requireType: teamSlug.trim(),
                confirmLabel: "Disband team",
                body: (
                  <>
                    Every member is released and the join code stops working. Nobody&rsquo;s points are
                    deleted — solves are per contestant, so the players keep what they earned and can
                    regroup.
                  </>
                ),
                onConfirm: () =>
                  run(
                    "disband",
                    () =>
                      fetch("/api/admin/ops/team", {
                        method: "DELETE",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ slug: teamSlug.trim() }),
                      }),
                    (data) => `Disbanded ${teamSlug.trim()} (${String(data.members ?? 0)} released).`,
                    refresh,
                  ),
              })
            }
          >
            Disband team
          </button>
          <SupportResultLine result={result} id="disband" />
        </div>
      </section>

      <AdminAdjustments result={result} report={setResult} actionGenRef={actionGen} />
    </div>
  );
}
