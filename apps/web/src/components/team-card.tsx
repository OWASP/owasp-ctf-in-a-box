"use client";

// Team join/create/leave control on the profile page. All writes go through
// the /api/team route handlers, which authenticate the session and enforce
// the team-size cap server-side (see src/lib/team-store.ts) — this component
// is display + dispatch only.

import { useRouter } from "next/navigation";
import { useState, type ComponentProps } from "react";
import { displayNameOf } from "@/lib/display-name";
import type { TeamInfo } from "@/lib/team-store";

type TeamActionResponse = { error?: string; code?: string; needsConfirm?: boolean };

/** The server refused an exit only because registration has closed and the
 *  exit was not confirmed yet; `message` is its warning. */
export class NeedsConfirmError extends Error {}

export async function postTeam(path: string, body?: Record<string, string | boolean>): Promise<TeamActionResponse> {
  const res = await fetch(`/api/team${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const data = (await res.json().catch(() => ({}))) as TeamActionResponse;
  if (res.status === 409 && data.needsConfirm) throw new NeedsConfirmError(data.error ?? "Confirm to continue");
  if (!res.ok) throw new Error(data.error ?? "Request failed");
  return data;
}

/** A Leave or Remove the server wants confirmed: its warning, and the request
 *  to resend with `confirm: true`. */
export type PendingExit = { message: string; label: string; path: string; body: Record<string, string> };

/** Sends a Leave or Remove. A refusal that only wants confirmation comes back
 *  as the request kept for the player, not as an error; any other refusal
 *  throws as `postTeam` does. */
export async function requestExit(
  path: string,
  body: Record<string, string>,
  label: string,
): Promise<{ done: TeamActionResponse } | { confirm: PendingExit }> {
  try {
    return { done: await postTeam(path, body) };
  } catch (err) {
    if (err instanceof NeedsConfirmError) return { confirm: { message: err.message, label, path, body } };
    throw err;
  }
}

/** Confirm on the warning: the kept request again, with `confirm: true`. */
export function confirmExit(exit: PendingExit): Promise<TeamActionResponse> {
  return postTeam(exit.path, { ...exit.body, confirm: true });
}

/** The after-close warning on Leave and Remove, with the choice kept by the
 *  player: confirm (the same request again, with `confirm: true`) or cancel. */
export function ExitConfirm({
  message,
  confirmLabel,
  pending,
  onConfirm,
  onCancel,
}: {
  message: string;
  confirmLabel: string;
  pending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div role="alert" className="mt-2 flex flex-col gap-2 rounded-md border border-[#e53e3e]/40 bg-[#e53e3e]/[0.06] px-3 py-2">
      <p className="text-xs text-zinc-200">{message}</p>
      <div className="flex items-center gap-2">
        <button
          type="button"
          disabled={pending}
          onClick={onConfirm}
          className="rounded-md border border-[#e53e3e]/50 px-3 py-1.5 text-xs text-[#e53e3e] hover:bg-[#e53e3e]/10 disabled:opacity-50"
        >
          {confirmLabel}
        </button>
        <button
          type="button"
          disabled={pending}
          onClick={onCancel}
          className="rounded-md border border-white/10 px-3 py-1.5 text-xs text-zinc-300 hover:text-white disabled:opacity-50"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

/** The two captain buttons that sit BESIDE an input — Rename and Transfer.
 *
 *  They are disabled until their field has a value, which means **disabled is
 *  their resting state**: an organizer opening the team card sees them before
 *  they see the input. Sharing the generic button style meant they arrived at
 *  50% opacity on top of an already-dim `text-zinc-300`, and stopped reading
 *  as controls at all — the reported symptom was "there is no rename option",
 *  from someone looking straight at it.
 *
 *  So a disabled state here keeps its border and stays legible: dimmer than
 *  live, still obviously a button, with a cursor that says why it will not
 *  respond. The neighbouring buttons (Regenerate, Disband) are only disabled
 *  while a request is in flight, so they never spend their idle life looking
 *  like this and are deliberately left alone.
 *
 *  Same family of bug as the OWASP badges in #156: a control that is only
 *  discoverable once you already know it is there is not discoverable. */
const PAIRED_ACTION_CLASS =
  "flex-none rounded-md border border-white/20 bg-white/[0.04] px-3 py-1.5 text-xs text-zinc-200 " +
  "transition-colors hover:border-[#2563eb]/60 hover:bg-white/[0.06] hover:text-white " +
  "disabled:cursor-not-allowed disabled:border-white/10 disabled:bg-transparent disabled:text-zinc-500";

/** The label each member shows under on the roster, the remove confirmation
 *  and the transfer selector: their display name, with a short id suffix when
 *  another member shows the same label (ignoring case), so a captain can tell
 *  who they are removing or handing the team to. A suffix can itself collide
 *  with another member's plain name, so a member whose label still collides is
 *  suffixed too, and a suffixed one lengthens its id prefix, until every label
 *  is distinct. Ids are unique, so this ends at the latest on full ids. */
export function rosterLabels(members: readonly string[], memberNames: Readonly<Record<string, string>>): Map<string, string> {
  const base = new Map(members.map((m) => [m, memberNames[m] ?? displayNameOf({ id: m })]));
  const prefix = new Map<string, number>();
  const labelOf = (m: string) => {
    const n = prefix.get(m);
    return n === undefined ? base.get(m)! : `${base.get(m)!} (${m.slice(0, n)})`;
  };
  const maxLen = Math.max(0, ...members.map((m) => m.length));
  for (let step = 0; step <= maxLen; step++) {
    const groups = new Map<string, string[]>();
    for (const m of base.keys()) {
      const key = labelOf(m).toLowerCase();
      groups.set(key, [...(groups.get(key) ?? []), m]);
    }
    const clashing = [...groups.values()].filter((g) => g.length > 1);
    if (clashing.length === 0) break;
    for (const group of clashing) {
      const plain = group.filter((m) => !prefix.has(m));
      // A name sharing a label with a suffixed member yields to it; only when
      // every clash is between plain names do they all take a suffix.
      const toChange = plain.length > 0 && plain.length < group.length ? plain : group;
      for (const m of toChange) prefix.set(m, prefix.has(m) ? Math.min(prefix.get(m)! + 4, m.length) : Math.min(8, m.length));
    }
  }
  return new Map(members.map((m) => [m, labelOf(m)]));
}

/** Keyed by team, so a card never carries one team's code, inputs or open
 *  confirmation to the next: the profile page keeps it mounted throughout. */
export default function TeamCard(props: ComponentProps<typeof TeamCardBody>) {
  return <TeamCardBody key={props.team?.slug ?? ""} {...props} />;
}

function TeamCardBody({
  team,
  writesEnabled,
  maxMembers,
  isCaptain,
  captain,
  memberNames = {},
  joinCode,
  registrationOpen = true,
  secureDevEnabled = false,
}: {
  team: TeamInfo | null;
  writesEnabled: boolean;
  maxMembers: number;
  /** True when the signed-in viewer is this team's captain. Always false
   *  outside live mode — there's no captain concept for the mock cookie. */
  isCaptain: boolean;
  /** The team's captain player id, when known (live mode only). Used to keep
   *  the captain out of "remove"/"transfer to" target lists. */
  captain: string | null;
  /** Display name per member player id. A member missing from it shows the
   *  id fallback; the ids themselves are what the team routes take. */
  memberNames?: Record<string, string>;
  /** The team's current join code, when known (live mode only). Shown so any
   *  member — captain included — can share it to recruit teammates. */
  joinCode: string | null;
  /** Resolved on the server (effectiveRegistrationOpen). When closed, the
   *  teamless branch explains instead of rendering forms the routes would
   *  refuse — the same read-and-explain the /join/<code> page does. Defaults
   *  open, matching the routes' own fail-open settings read. */
  registrationOpen?: boolean;
  /** The event runs Secure Development, whose PR scores are recorded for
   *  their author with or without a team and count for the team they join;
   *  the teamless copy says so only then, and names no module otherwise. */
  secureDevEnabled?: boolean;
}) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [joinValue, setJoinValue] = useState("");
  const [createValue, setCreateValue] = useState("");
  const [renameValue, setRenameValue] = useState("");
  const [transferTarget, setTransferTarget] = useState("");
  const [confirmingDisband, setConfirmingDisband] = useState(false);
  // The newest join code seen, from a refresh or from regenerating it here,
  // and the codes it replaced. A slow refresh can still carry a replaced code,
  // and a failed read carries none: neither changes what is shown.
  const [newest, setNewest] = useState<{ code: string | null; replaced: (string | null)[] }>({ code: joinCode, replaced: [] });
  const showCode = (code: string) => setNewest((last) => ({ code, replaced: [...last.replaced, last.code] }));
  if (joinCode !== null && joinCode !== newest.code && !newest.replaced.includes(joinCode)) showCode(joinCode);
  // An exit the server wants confirmed (registration closed): the warning,
  // and the request to resend with `confirm: true`.
  const [exitConfirm, setExitConfirm] = useState<PendingExit | null>(null);

  const run = async (fn: () => Promise<TeamActionResponse>) => {
    setPending(true);
    setError(null);
    setExitConfirm(null);
    try {
      const result = await fn();
      if (result.code) showCode(result.code);
      setJoinValue("");
      setCreateValue("");
      router.refresh();
    } catch (err) {
      if (err instanceof NeedsConfirmError) return;
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setPending(false);
    }
  };

  /** Leave or Remove: sent as usual; if the server asks for confirmation,
   *  the warning is shown and the same request waits for the player. */
  const exit = (path: string, body: Record<string, string>, label: string) =>
    run(async () => {
      const outcome = await requestExit(path, body, label);
      if ("done" in outcome) return outcome.done;
      setExitConfirm(outcome.confirm);
      throw new NeedsConfirmError(outcome.confirm.message);
    });

  const displayCode = newest.code;
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const otherMembers = (team?.members ?? []).filter((member) => member !== captain);
  const labels = rosterLabels(team?.members ?? [], memberNames);
  const nameOf = (member: string) => labels.get(member) ?? memberNames[member] ?? displayNameOf({ id: member });

  return (
    <div className="ds-card rounded-lg border border-white/[0.06] bg-[#16162a] p-5">
      <div className="flex items-center justify-between">
        <h2 className="text-sm font-semibold uppercase tracking-wider text-zinc-400">Team</h2>
        {!writesEnabled && (
          <span className="rounded border border-[#d4a017]/40 bg-[#d4a017]/10 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-[#d4a017]">
            mock mode
          </span>
        )}
      </div>

      {team ? (
        <div className="mt-3 flex flex-col gap-3">
          <div className="flex items-center justify-between">
            <div className="min-w-0">
              <p className="truncate font-mono text-white"><bdi>{team.name}</bdi></p>
              {team.slug !== team.name && (
                <p className="truncate text-xs text-muted">slug: {team.slug}</p>
              )}
            </div>
            <button
              type="button"
              disabled={pending}
              onClick={() => exit("/leave", {}, "Leave anyway")}
              className="flex-none rounded-md border border-white/10 px-3 py-1.5 text-xs text-zinc-300 transition-colors hover:border-[#e53e3e]/50 hover:text-white disabled:opacity-50"
            >
              Leave team
            </button>
          </div>

          {displayCode && (
            <div className="flex flex-col gap-2 rounded-md border border-[#2563eb]/30 bg-white/[0.06] px-3 py-2">
              <div>
                <p className="text-[10px] uppercase tracking-wide text-muted">Share this join code</p>
                <p className="font-mono text-lg tracking-widest text-white">{displayCode}</p>
              </div>
              {/* The same code as a link (issue #45), so a captain can paste
                  one thing into chat instead of spelling six characters across
                  a noisy room. Built from window.location.origin rather than a
                  configured URL: whatever host the captain is actually using
                  is the host their teammates can reach. */}
              <button
                type="button"
                onClick={() => {
                  const url = `${window.location.origin}/join/${encodeURIComponent(displayCode)}`;
                  void navigator.clipboard?.writeText(url).then(
                    () => setCopiedCode(displayCode),
                    () => setCopiedCode(null),
                  );
                }}
                className="self-start rounded border border-white/10 px-2 py-1 font-mono text-[11px] text-zinc-300 transition-colors hover:border-[#2563eb]/60 hover:text-white"
              >
                {copiedCode === displayCode ? "Link copied" : "Copy invite link"}
              </button>
            </div>
          )}

          {team.members.length > 0 && (
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2">
                {team.members.map((member) => (
                  <span
                    key={member}
                    className="flex items-center gap-1.5 rounded-full border border-white/10 bg-[#12121e] px-2.5 py-1 font-mono text-xs text-zinc-300"
                  >
                    <bdi>{nameOf(member)}</bdi>
                    {member === captain && <span className="text-[10px] uppercase text-[#d4a017]">captain</span>}
                    {isCaptain && member !== captain && (
                      <button
                        type="button"
                        disabled={pending}
                        onClick={() => exit("/remove", { slug: team.slug, member }, `Remove ${nameOf(member)} anyway`)}
                        className="text-[#e53e3e] hover:text-white disabled:opacity-50"
                        aria-label={`Remove ${nameOf(member)}`}
                      >
                        ×
                      </button>
                    )}
                  </span>
                ))}
                <span className="text-xs text-muted">
                  {team.members.length} / {maxMembers} players
                </span>
              </div>
              {/* Play solo makes an ordinary team of one: it has a join
                  code and room for more, so say that rather than leave
                  "1 / 4 players" reading like a half-empty team. Shown only
                  while registration is open, since the join route refuses
                  new members once it closes. */}
              {team.members.length === 1 && registrationOpen && (
                <p className="text-xs text-muted">
                  You&rsquo;re on your own team. Share the join code if someone wants to join you.
                </p>
              )}
            </div>
          )}

          {isCaptain && (
            <div className="flex flex-col gap-3 rounded-md border border-white/10 bg-white/[0.02] p-3">
              <p className="text-[10px] uppercase tracking-wide text-muted">Captain controls</p>

              <div className="flex gap-2">
                <input
                  value={renameValue}
                  onChange={(e) => setRenameValue(e.target.value)}
                  placeholder="New team name"
                  className="w-full rounded-md border border-white/10 bg-white/[0.03] px-3 py-1.5 text-sm text-white placeholder:text-muted focus-visible:border-[#d4a017]/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#d4a017]"
                />
                <button
                  type="button"
                  disabled={pending || !renameValue.trim()}
                  onClick={() => run(() => postTeam("/rename", { slug: team.slug, name: renameValue }))}
                  className={PAIRED_ACTION_CLASS}
                >
                  Rename
                </button>
              </div>

              {otherMembers.length > 0 && (
                <div className="flex gap-2">
                  <select
                    value={transferTarget}
                    onChange={(e) => setTransferTarget(e.target.value)}
                    className="w-full rounded-md border border-white/10 bg-white/[0.03] px-3 py-1.5 text-sm text-white focus-visible:border-[#d4a017]/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#d4a017]"
                  >
                    <option value="">Transfer captain to…</option>
                    {otherMembers.map((member) => (
                      <option key={member} value={member}>
                        {nameOf(member)}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={pending || !transferTarget}
                    onClick={() => run(() => postTeam("/transfer", { slug: team.slug, to: transferTarget }))}
                    className={PAIRED_ACTION_CLASS}
                  >
                    Transfer
                  </button>
                </div>
              )}

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => run(() => postTeam("/regen-code", { slug: team.slug }))}
                  className="rounded-md border border-white/10 px-3 py-1.5 text-xs text-zinc-300 hover:border-[#2563eb]/60 hover:text-white disabled:opacity-50"
                >
                  Regenerate join code
                </button>

                {confirmingDisband ? (
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-zinc-300">Disband this team?</span>
                    <button
                      type="button"
                      disabled={pending}
                      onClick={() => run(() => postTeam("/disband", { slug: team.slug }))}
                      className="rounded-md border border-[#e53e3e]/50 px-3 py-1.5 text-xs text-[#e53e3e] hover:bg-[#e53e3e]/10 disabled:opacity-50"
                    >
                      Confirm disband
                    </button>
                    <button
                      type="button"
                      disabled={pending}
                      onClick={() => setConfirmingDisband(false)}
                      className="rounded-md border border-white/10 px-3 py-1.5 text-xs text-zinc-300 hover:text-white disabled:opacity-50"
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => setConfirmingDisband(true)}
                    className="rounded-md border border-[#e53e3e]/50 px-3 py-1.5 text-xs text-[#e53e3e] hover:bg-[#e53e3e]/10 disabled:opacity-50"
                  >
                    Disband team
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      ) : !registrationOpen ? (
        // Registration closed and the viewer has no team: forms would only
        // collect a refusal from the routes, so explain instead (issue #217).
        // The team requirement still holds — say both halves plainly.
        <div className="mt-3 flex flex-col gap-2">
          <p className="text-sm text-zinc-400">Team registration is closed for this event.</p>
          <p className="text-xs text-muted">
            {secureDevEnabled
              ? "A team is still required to compete: Secure Development PRs are kept and count for the team you join, everything else only while you're on one — find an organizer if you arrived after registration closed."
              : "A team is still required before anything you solve counts — find an organizer if you arrived after registration closed."}
          </p>
        </div>
      ) : (
        <div className="mt-3 flex flex-col gap-3">
          {/* Not "create or join a team to compete" any more: a team is now
              required before anything scores (issue #153), and the copy has to
              say so or a contestant reads this as an optional extra and
              wonders later why nothing counted. */}
          <p className="text-sm text-zinc-400">
            {secureDevEnabled
              ? "You need a team to compete. Secure Development PRs are kept and count for the team you join; everything else counts only while you're on one. Join one, create one, or play solo."
              : "You need a team before anything you solve counts. Join one, create one, or play solo."}
          </p>

          <div className="flex flex-col gap-1">
            <label htmlFor="team-join-code" className="text-[10px] uppercase tracking-wide text-muted">
              Join code
            </label>
            <div className="flex gap-2">
              <input
                id="team-join-code"
                value={joinValue}
                onChange={(e) => setJoinValue(e.target.value)}
                placeholder="Join code"
                className="w-full rounded-md border border-white/10 bg-white/[0.03] px-3 py-1.5 text-sm text-white placeholder:text-muted focus-visible:border-[#d4a017]/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#d4a017]"
              />
              <button
                type="button"
                disabled={pending || !joinValue.trim()}
                onClick={() => run(() => postTeam("/join", { code: joinValue }))}
                className="flex-none rounded-md bg-[#2563eb] px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-[#1d4ed8] disabled:opacity-50"
              >
                Join
              </button>
            </div>
          </div>

          <div className="flex flex-col gap-1">
            <label htmlFor="team-create-name" className="text-[10px] uppercase tracking-wide text-muted">
              Team name
            </label>
            <div className="flex gap-2">
              <input
                id="team-create-name"
                value={createValue}
                onChange={(e) => setCreateValue(e.target.value)}
                placeholder="Team name"
                className="w-full rounded-md border border-white/10 bg-white/[0.03] px-3 py-1.5 text-sm text-white placeholder:text-muted focus-visible:border-[#d4a017]/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#d4a017]"
              />
              <button
                type="button"
                disabled={pending || !createValue.trim()}
                onClick={() => run(() => postTeam("", { name: createValue }))}
                className="flex-none rounded-md bg-[#2563eb] px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-[#1d4ed8] disabled:opacity-50"
              >
                Create
              </button>
            </div>
          </div>

          {/* A solo player is a team of one — the kit has always said so, and
              now that a team is mandatory, saying it is not enough: without
              this the cheapest way to play alone is to invent a team name,
              which is a naming decision imposed on the one person who has
              explicitly opted out of having teammates. The server derives the
              name from their login; there is nothing to type. */}
          <div className="flex flex-col gap-1 border-t border-white/[0.06] pt-3">
            <p className="text-xs text-muted">
              Playing on your own? Play solo makes you a team of one, with its own join code, so a teammate can
              still join you later.
            </p>
            <button
              type="button"
              disabled={pending}
              onClick={() => run(() => postTeam("/solo"))}
              className="w-fit rounded-md border border-white/10 px-3 py-1.5 text-xs text-zinc-300 transition-colors hover:border-[#2563eb]/60 hover:text-white disabled:opacity-50"
            >
              Play solo
            </button>
          </div>
        </div>
      )}

      {/* role="alert" so a rejected create/join/leave is announced. This is
          the only feedback the action produces — the form does not move focus
          — so without it the button click was silent for a screen reader and
          the team simply never appeared. Matches join-team-invite.tsx, which
          already announces its own. */}
      {exitConfirm && (
        <ExitConfirm
          message={exitConfirm.message}
          confirmLabel={exitConfirm.label}
          pending={pending}
          onConfirm={() => run(() => confirmExit(exitConfirm))}
          onCancel={() => setExitConfirm(null)}
        />
      )}
      {error && (
        <p role="alert" className="mt-2 text-xs text-[#e53e3e]">
          {error}
        </p>
      )}
    </div>
  );
}
