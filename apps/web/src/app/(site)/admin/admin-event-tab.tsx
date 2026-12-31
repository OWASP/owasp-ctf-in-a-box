"use client";

// The Event tab: the control-plane settings that belong to the platform
// itself rather than to any one module — the scoring freeze, team
// registration, the scheduling windows, demo seeding, and the master reset.
// The hint policy used to live here too; admin-redesign.md's Event/Hints/
// Admins split moved it to its own destination (admin-hints-tab.tsx) — see
// that file's header for why it is a destination of its own rather than a
// module's.
//
// Presentational: every piece of state it reads (`settings`, `pending`,
// `resetInfo`) and every mutation it triggers (`applyField`, `setConfirm`,
// `doReset`, `doSeed`) is owned by `admin-controls.tsx` and passed in, so the
// shell stays the single writer of settings state across all tabs. Every
// write here belongs to one row — a switch or a field — so all of them go
// through `applyField` and report beside that row (admin-redesign.md
// § Controls); there is no panel-wide `apply` left on this tab.

import { useEffect, useState } from "react";
import type { AdminSettings } from "@/lib/admin-store";
import { launchState, outsideScoringWindow, outsideWindow, serverFloorNow } from "@/lib/schedule-window";
import { TEAM_MAX_MEMBERS, TEAM_MAX_MEMBERS_MAX } from "@/lib/team-limits";
import { PROVIDER_LABEL, PROVIDER_SWITCH_FIELD, type SignInProviderId } from "@/lib/sign-in-providers";
import { DEFAULT_EVENT_IDENTITY, EVENT_IDENTITY_MAX, type EventIdentityKey } from "@/lib/event-identity";
import { DEFAULT_EVENT_TIME_ZONE, instantToWall, readWallInput, resolveTimeZone, zoneLabel } from "@/lib/event-time";
import AdminEventControls from "@/components/admin-event-controls";
import AdminNumberField, { FieldStatusLine, type FieldStatus } from "@/components/admin-number-field";
import AdminSwitch from "@/components/admin-switch";
import AdminSelectField from "@/components/admin-select-field";
import { DISPLAY_THEME_OPTIONS, displayThemePatch } from "@/lib/display-theme";
import { deleteAllAccountsConfirm } from "./admin-danger-actions";
import { FREEZE_HELP, freezeConfirm } from "./freeze-copy";
import { IdentityField } from "./admin-module-identity";
import AdminEventImages from "./admin-event-images";
import AdminEventAnnouncements from "./admin-event-announcements";
import { withDeprecation } from "./module-deprecation";
import { moduleToggleConfirm, moduleToggleState, type ModuleToggleChoice } from "./module-toggle";
import type { CommitNumber, ConfirmState } from "./types";

/** The Identity section's rows, in spec order. Exported for the test that
 *  pins key/label/maxLength against the contract in lib/event-identity.ts. */
export const EVENT_IDENTITY_ROWS: readonly {
  key: EventIdentityKey;
  label: string;
  help: string;
  placeholder: string;
  maxLength: number;
}[] = [
  {
    key: "eventName",
    label: "Event name",
    help: `Page titles, the header, the leaderboard and this panel's reset confirmation. Blank restores “${DEFAULT_EVENT_IDENTITY.eventName}”.`,
    placeholder: DEFAULT_EVENT_IDENTITY.eventName,
    maxLength: EVENT_IDENTITY_MAX.eventName,
  },
  {
    key: "eventLocation",
    label: "Location",
    help: "Shown beside the dates on the landing page and in the page description. Blank hides it.",
    placeholder: "Not shown",
    maxLength: EVENT_IDENTITY_MAX.eventLocation,
  },
  {
    key: "eventTimeZone",
    label: "Timezone",
    help: "The IANA zone every date and time is shown in, e.g. America/Argentina/Buenos_Aires — the landing page's dates, the phase line, the score chart and the schedule inputs below. Blank means UTC.",
    placeholder: "UTC",
    maxLength: EVENT_IDENTITY_MAX.eventTimeZone,
  },
  {
    key: "eventContact",
    label: "Contact e-mail",
    help: "The organizers' inbox; the privacy and terms pages render it as a mailto: link. Blank hides it.",
    placeholder: "Not shown",
    maxLength: EVENT_IDENTITY_MAX.eventContact,
  },
  {
    key: "eventDiscord",
    label: "Discord invite",
    help: "An https:// invite; the header, hero, rules, FAQ and 404 link to it. Blank hides every Discord mention.",
    placeholder: "No Discord link",
    maxLength: EVENT_IDENTITY_MAX.eventDiscord,
  },
  {
    key: "eventLogoUrl",
    label: "Logo link",
    help: "An https:// page the landing page's event logo opens in a new tab (the logo itself is uploaded below). Blank leaves the logo unlinked.",
    placeholder: "Logo not linked",
    maxLength: EVENT_IDENTITY_MAX.eventLogoUrl,
  },
];

// datetime-local <-> ISO. The <input type="datetime-local"> value is a naive
// wall-clock string, read on the EVENT's clock (#547) — not the organizer's
// laptop — and stored as the absolute ISO instant. Empty clears (null).
const toZoneInput = (iso: string | null, zone: string): string => instantToWall(iso, zone);

/** A schedule field's decision on blur: nothing changed, a date to store (null
 *  when the field was emptied), or one that can't be read, with the sentence
 *  the field shows while it goes back to `stored`. Exported for direct
 *  testing. */
export function scheduleCommit(
  input: { value: string; validity: { badInput: boolean } },
  stored: string,
  zone: string,
): { kind: "noop" } | { kind: "post"; iso: string | null } | { kind: "snapback"; message: string } {
  const read = readWallInput(input, zone);
  if (read.kind === "incomplete") {
    const kept = stored ? `kept ${stored.replace("T", " ")}` : "left blank";
    return { kind: "snapback", message: `Not a complete date and time — ${kept}.` };
  }
  if (input.value === stored) return { kind: "noop" };
  return { kind: "post", iso: read.kind === "instant" ? read.iso : null };
}

/** The Timezone row's suggestions, filled after mount: the server's and the
 *  browser's Intl zone lists can differ, and a datalist rendered on both
 *  would not hydrate. */
function TimeZoneOptions({ id }: { id: string }) {
  const [zones, setZones] = useState<string[]>([]);
  useEffect(() => {
    const timeout = setTimeout(() => setZones(["UTC", ...Intl.supportedValuesOf("timeZone")]), 0);
    return () => clearTimeout(timeout);
  }, []);
  return (
    <datalist id={id}>
      {zones.map((z) => (
        <option key={z} value={z} />
      ))}
    </datalist>
  );
}

/** Exported for direct testing. */
export function ScheduleField({
  label,
  value,
  zone,
  disabled,
  status,
  onCommit,
}: {
  label: string;
  /** The event's zone (#547): what the input reads and writes in. */
  zone: string;
  value: string | null;
  disabled: boolean;
  /** The shell's save status for this field (UX audit F2), shown under it. */
  status: FieldStatus;
  /** Resolves to whether the server accepted the value. On refusal the draft
   *  snaps back to the stored value — the sync effect below only fires when
   *  the STORED value changes, which a rejection never does. */
  onCommit: (iso: string | null) => Promise<boolean>;
}) {
  // The datetime-local value is the VIEWER's wall clock, which the server
  // cannot know: seeding the input from toLocalInput() during render made the
  // server (UTC on the box) and the browser (viewer tz) disagree and threw a
  // hydration error (#418) on every /admin load. So SSR renders the field
  // empty and the real value lands after mount — the same
  // render-nothing-until-mounted contract event-countdown uses. The effect
  // also re-syncs when the applied value changes (another field's POST
  // returning fresh settings), which the old one-shot useState never did.
  const [input, setInput] = useState("");
  const [refusal, setRefusal] = useState<string | null>(null);
  useEffect(() => {
    // Deferred so this reads as subscribing to the applied value rather than
    // a render-time computation — satisfies react-hooks/set-state-in-effect.
    const timeout = setTimeout(() => {
      setInput(toZoneInput(value, zone));
      // The refusal quotes the stored time, which is not the one shown now.
      setRefusal(null);
    }, 0);
    return () => clearTimeout(timeout);
  }, [value, zone]);
  const canonical = toZoneInput(value, zone);
  const rejected = refusal !== null || status.state === "rejected";
  const line =
    refusal ?? (status.state === "pending" ? "Saving…" : status.state === "saved" ? "Saved" : status.state === "rejected" ? status.message : null);
  const statusId = `schedule-${label.toLowerCase().replace(/\s+/g, "-")}-status`;
  return (
    <div className="flex flex-col gap-1">
      <label className="flex items-center justify-between gap-3">
        <span className="text-sm text-muted">{label}</span>
        <input
          type="datetime-local"
          value={input}
          disabled={disabled}
          aria-invalid={rejected ? true : undefined}
          aria-describedby={line ? statusId : undefined}
          onChange={(e) => setInput(e.target.value)}
          onBlur={(e) => {
            const decision = scheduleCommit(e.currentTarget, canonical, zone);
            setRefusal(decision.kind === "snapback" ? decision.message : null);
            if (decision.kind === "noop") return;
            if (decision.kind === "snapback") {
              // Set on the element too: over a blank stored value React sees
              // "" before and after, and would leave the partial date there.
              e.currentTarget.value = canonical;
              setInput(canonical);
              return;
            }
            void onCommit(decision.iso).then((ok) => {
              if (!ok) setInput(canonical);
            });
          }}
          className="flex-none rounded-md border border-white/10 bg-white/[0.03] px-2 py-1 text-sm text-white focus-visible:border-[#d4a017]/70 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#d4a017]"
        />
      </label>
      {line && (
        <p
          id={statusId}
          role={rejected ? "alert" : undefined}
          className={`text-right text-sm ${rejected ? "text-[#e53e3e]" : status.state === "saved" ? "text-[#22c55e]" : "text-muted"}`}
        >
          {line}
        </p>
      )}
    </div>
  );
}

/** "2026-10-01 12:00 UTC" — a fixed format with the zone named, so the
 *  server render and the client's first paint agree (a locale-formatted time
 *  would not). Off UTC (#547) it reads on the event's clock with UTC beside
 *  it: "2026-10-01 09:00 GMT-3 (12:00 UTC)". */
function eventTimeLabel(iso: string, zone: string): string {
  const utc = `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
  const ms = Date.parse(iso);
  if (zone === DEFAULT_EVENT_TIME_ZONE || !Number.isFinite(ms)) return utc;
  return `${instantToWall(iso, zone).replace("T", " ")} ${zoneLabel(zone, ms)} (${iso.slice(11, 16)} UTC)`;
}

export type AdminEventTabProps = {
  /** This tab is the active destination; its Discord card polls only then. */
  visible?: boolean;
  settings: AdminSettings;
  pending: boolean;
  resetInfo: string | null;
  /** The resolved runtime name — what the reset modal asks the organizer to
   *  type. Resolved server-side by getSite(); a client bundle cannot read
   *  settings. */
  eventName: string;
  /** The providers whose keys are in .env, resolved server-side. */
  configuredSignInProviders: readonly SignInProviderId[];
  /** A write that belongs to one field or switch: reported into that row's
   *  status rather than the panel-wide error line (UX audit F2). */
  applyField: (key: string, patch: Record<string, unknown>, label: string) => Promise<boolean>;
  statusOf: (key: string) => FieldStatus;
  setConfirm: (c: ConfirmState) => void;
  doReset: (confirmValue: string) => Promise<void>;
  doSeed: () => Promise<void>;
  doClearDemo: () => Promise<void>;
  doDeleteAllAccounts: (confirmValue: string) => Promise<void>;
  teamMaxMembersInput: string;
  setTeamMaxMembersInput: (v: string) => void;
  commitNumber: CommitNumber;
  /** Every module the registry knows about, with the name an organizer would
   *  recognise and whether this event may toggle it (issue #175). Includes the
   *  DISABLED ones — a switch you cannot see is not a switch. */
  moduleChoices: readonly ModuleChoice[];
  /** The ids live right now: the runtime set, or the baked one when no
   *  override is stored. */
  liveModuleIds: readonly string[];
  /** The schedule readout's "now", in epoch ms. Stamped by the shell when the
   *  page mounted and again each time it applies a settings change — an
   *  event-time read, not a render-time one (see `settingsAt` in
   *  admin-controls.tsx). */
  nowMs: number;
};

/** The registry row a module switch renders from — see module-toggle.ts,
 *  which the module panels' own header switches share with this tab. */
type ModuleChoice = ModuleToggleChoice;

export default function AdminEventTab({
  visible = false,
  settings,
  pending,
  resetInfo,
  eventName,
  configuredSignInProviders,
  applyField,
  statusOf,
  setConfirm,
  doReset,
  doSeed,
  doClearDemo,
  doDeleteAllAccounts,
  teamMaxMembersInput,
  setTeamMaxMembersInput,
  commitNumber,
  moduleChoices,
  liveModuleIds,
  nowMs,
}: AdminEventTabProps) {
  const live = new Set(liveModuleIds);
  // Effective state for the schedule section's readout — the same
  // toggle-AND-window rule effectivePaused / effectiveRegistrationOpen apply
  // server-side, built on the shared outsideWindow. `nowMs` is the shell's
  // stamp of when these settings were applied (or the page mounted), which
  // is an acceptable "now": the readout re-computes on every settings
  // change, and an organizer parked on the tab across a boundary sees it on
  // their next change. Not `Date.now()` here — reading the clock during
  // render is the impure read react-hooks/purity rejects, and the value it
  // would give is the same one the stamp already holds.
  // The scoring window REQUIRES a start (#464: no start = not launched);
  // registration keeps outsideWindow's "absent bound = open".
  // The start is written on the SERVER's clock (Launch now's "now" sentinel).
  // A client clock behind it would show a just-launched event as "Scheduled",
  // so the latest server instant we know — the settings' own updatedAt — is a
  // floor on "now" (a start at or before the last save is already live).
  // Every readout below uses this one floored "now", so the Launch block and
  // the "Right now" line can never disagree.
  const effectiveNow = serverFloorNow(nowMs, settings.updatedAt);
  const launch = launchState(effectiveNow, settings.scoringStartsAt);
  // #547: the zone every time on this tab reads and writes in.
  const zone = resolveTimeZone(settings.eventIdentity.eventTimeZone);
  // Launch now under a Scoring closes already past would open nothing; the
  // server refuses it too — the panel says why before anyone clicks.
  const endMs = settings.scoringEndsAt ? Date.parse(settings.scoringEndsAt) : NaN;
  const scoringEndPassed = Number.isFinite(endMs) && endMs <= effectiveNow;
  const scoringLiveNow = !settings.paused && !outsideScoringWindow(effectiveNow, settings.scoringStartsAt, settings.scoringEndsAt);
  const registrationOpenNow =
    settings.teamRegistrationOpen && !outsideWindow(effectiveNow, settings.registrationStartsAt, settings.registrationEndsAt);
  // No "Event" heading inside the panel: the old flat layout needed an <h3> to
  // separate this group from the module sections below it, but the tab strip is
  // that heading now (the panel is labelled by its own tab via
  // aria-labelledby, and module panels carry no equivalent heading either), so
  // repeating it would just duplicate the tab's own label.
  return (
    <section className="flex flex-col gap-4">
      <section className="flex flex-col gap-3 border-b border-white/[0.06] pb-4">
        <div>
          <h3 className="text-white">Identity</h3>
          <p className="text-sm text-muted">How the event names itself. Changes show on the next page load; blank restores the default.</p>
        </div>
        {EVENT_IDENTITY_ROWS.map((row) => {
          const stored = settings.eventIdentity[row.key] ?? "";
          const status = statusOf(row.key);
          const hasLine = status.state !== "idle";
          const statusId = `identity-${row.key}-status`;
          const helpId = `identity-${row.key}-help`;
          // The help paragraph is always in the description — it's static
          // copy explaining the field, not a transient result — and the
          // status line joins in only while one is showing, same pattern
          // AdminSwitch/AdminNumberField use for their own status lines.
          const describedBy = hasLine ? `${helpId} ${statusId}` : helpId;
          return (
            <div key={row.key} className="flex flex-col gap-1">
              <label htmlFor={`identity-${row.key}`} className="text-sm text-white">{row.label}</label>
              <IdentityField
                key={`${row.key}-${stored}`}
                id={`identity-${row.key}`}
                patchKey={row.key}
                stored={stored}
                placeholder={row.placeholder}
                maxLength={row.maxLength}
                disabled={pending}
                multiline={false}
                apply={(patch) => applyField(row.key, patch, row.label)}
                ariaDescribedBy={describedBy}
                ariaInvalid={status.state === "rejected"}
                list={row.key === "eventTimeZone" ? "event-time-zones" : undefined}
              />
              {row.key === "eventTimeZone" && <TimeZoneOptions id="event-time-zones" />}
              <p id={helpId} className="text-xs text-muted">{row.help}</p>
              <FieldStatusLine id={statusId} status={status} />
            </div>
          );
        })}
        {/* The event's own images (#529) — identity too, but stored apart
            from the settings hash, so the section loads and saves itself. */}
        <AdminEventImages setConfirm={setConfirm} />
      </section>

      <section className="flex flex-col gap-3 border-b border-white/[0.06] pb-4">
        <div>
          <h3 className="text-white">Projector board</h3>
          <p className="text-sm text-muted">What the leaderboard&rsquo;s display mode (/leaderboard?display=1) shows beside the standings.</p>
        </div>
        <AdminSwitch
          id="event-display-qr"
          label="QR code on the projector board"
          help="A QR code of the event's address, with the address printed under it, in a corner below the standings, so anyone in the room can join from a phone. Uses the box's EVENT_URL; nothing is shown without one."
          checked={settings.displayQr}
          disabled={pending}
          status={statusOf("displayQr")}
          onChange={(next) => void applyField("displayQr", { displayQr: next }, "Projector QR code")}
        />
        <AdminSelectField
          id="event-display-theme"
          label="Projector theme"
          help="Dark is the kit's look. High-contrast light is a white board with near-black type, for a projector in a bright room; sponsor logos show as black silhouettes on it. Applies to the display mode only; contestants' pages stay dark."
          value={settings.displayTheme}
          options={DISPLAY_THEME_OPTIONS}
          disabled={pending}
          status={statusOf("displayTheme")}
          onChange={(next) => void applyField("displayTheme", displayThemePatch(next), "Projector theme")}
        />
      </section>

      <section className="flex flex-col gap-3 border-b border-white/[0.06] pb-4">
        <div>
          <h3 className="text-white">Sign-in</h3>
          <p className="text-sm text-muted">
            Username and password is always on. GitHub sign-in appears here once its client id and secret are in .env and the app has restarted. Switching it off also stops players whose only way in is GitHub; they can add a password from their profile first, or an organizer can help.
          </p>
        </div>
        {configuredSignInProviders.length === 0 ? (
          <p className="text-sm text-muted">
            GitHub sign-in is not configured. Add GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET to .env and restart.
          </p>
        ) : (
          configuredSignInProviders.map((id) => {
            const field = PROVIDER_SWITCH_FIELD[id];
            const label = `${PROVIDER_LABEL[id]} sign-in`;
            return (
              <AdminSwitch
                key={id}
                id={`event-sign-in-${id}`}
                label={label}
                help={
                  id === "github" && live.has("secure-development")
                    ? "Players can still link GitHub from their profile for Secure Development while this is off."
                    : undefined
                }
                checked={settings.signInProviders[id]}
                disabled={pending}
                status={statusOf(field)}
                onChange={(next) => void applyField(field, { [field]: next }, label)}
              />
            );
          })
        )}
      </section>

      {/* Discord announcements (#590) — also stored apart from the settings
          hash (its own keys, its own endpoints), so it self-contains like
          the images section above. */}
      <section className="flex flex-col gap-3 border-b border-white/[0.06] pb-4">
        <AdminEventAnnouncements setConfirm={setConfirm} timeZone={zone} visible={visible} />
      </section>

      <section className="flex flex-col gap-2 border-b border-white/[0.06] pb-4">
        <div>
          <h3 className="text-white">Modules</h3>
          <p className="text-sm text-muted">
            What this event serves. Switching one off hides its board and its nav link straight away —
            it deletes nothing, so switching it back on restores the same answers, solves and points.
          </p>
        </div>
        {moduleChoices.map((mod) => {
          const toggle = moduleToggleState(mod, live);
          // One status key per module row, not one for the whole
          // `enabledModules` write: "Saved" belongs beside the switch that
          // was flipped, not beside every module at once. The same key the
          // module's own panel header reports under.
          return (
            <AdminSwitch
              key={mod.id}
              id={`module-${mod.id}`}
              label={mod.label}
              help={withDeprecation(toggle.help, toggle.deprecated)}
              checked={toggle.on}
              disabled={pending || toggle.disabled}
              status={statusOf(`module:${mod.id}`)}
              onChange={(next) => {
                const c = moduleToggleConfirm(mod, next, live);
                setConfirm({
                  title: c.title,
                  body: withDeprecation(c.body, c.deprecated),
                  confirmLabel: c.confirmLabel,
                  onConfirm: () => applyField(`module:${mod.id}`, { enabledModules: c.ids }, mod.label),
                });
              }}
            />
          );
        })}
      </section>

      {/* Status keys are the stored setting keys, shared with Overview's
          Scoring and Registration switches (admin-overview-tab.tsx), so a
          flip made on either screen reports on both. */}
      <AdminSwitch
        id="event-paused"
        label="Freeze scoring"
        help={FREEZE_HELP}
        checked={settings.paused}
        disabled={pending}
        status={statusOf("paused")}
        onChange={(next) => {
          setConfirm({
            ...freezeConfirm(next),
            onConfirm: () => applyField("paused", { paused: next }, "Freeze scoring"),
          });
        }}
      />

      <AdminSwitch
        id="event-registration"
        label="Team registration open"
        help="Allow players to create or join teams."
        checked={settings.teamRegistrationOpen}
        disabled={pending}
        status={statusOf("teamRegistrationOpen")}
        onChange={(next) => {
          setConfirm({
            title: next ? "Open team registration?" : "Close team registration?",
            body: next
              ? "Players will be able to create and join teams."
              : "Players will no longer be able to create or join teams.",
            confirmLabel: next ? "Open" : "Close",
            onConfirm: () => applyField("teamRegistrationOpen", { teamRegistrationOpen: next }, "Team registration"),
          });
        }}
      />

      <AdminNumberField
        id="team-max-members"
        label="Players per team"
        help={
          <>
            Enforced when someone joins. Lowering it never removes anyone from a team that is already larger — those
            teams keep their players and simply cannot take another. Blank uses the default ({TEAM_MAX_MEMBERS}).
          </>
        }
        value={teamMaxMembersInput}
        placeholder={String(TEAM_MAX_MEMBERS)}
        min={1}
        max={TEAM_MAX_MEMBERS_MAX}
        disabled={pending}
        status={statusOf("teamMaxMembers")}
        onChange={setTeamMaxMembersInput}
        onBlur={(raw) => commitNumber("teamMaxMembers", raw, setTeamMaxMembersInput, "Players per team")}
      />

      {/* #464: every event needs an official launch. The launch IS the
          scoring start — Launch now writes it (on the server's clock), a
          future Scoring opens below schedules it, Un-launch clears it. */}
      <div className="flex flex-col gap-3 border-t border-white/[0.06] pt-4">
        <div>
          <span className="text-white">Launch</span>
          <span className="block text-sm text-muted">
            Until the event is launched, contestants see the landing page only and nothing scores.
            Admins can browse every board as a preview.
          </span>
        </div>
        <p className="text-sm leading-relaxed">
          <span className="uppercase tracking-wider text-muted">Status: </span>
          {launch.kind === "not-launched" && <span className="text-[#d4a017]">Not launched</span>}
          {launch.kind === "scheduled" && (
            <span className="text-[#2563eb]">Scheduled for {eventTimeLabel(launch.at, zone)}</span>
          )}
          {launch.kind === "live" && <span className="text-[#22c55e]">Live since {eventTimeLabel(launch.since, zone)}</span>}
          {settings.paused && (
            <span className="block text-muted">
              Scoring is frozen — unfreeze it above for anything to score, launched or not.
            </span>
          )}
        </p>
        <div className="flex flex-wrap gap-3">
          {launch.kind !== "live" && scoringEndPassed && (
            <p className="w-full text-sm text-[#d4a017]">
              Scoring closes has already passed — clear or move it in the schedule below before launching.
            </p>
          )}
          {launch.kind !== "live" && (
            <button
              type="button"
              className="self-start rounded-md border border-[#2563eb]/50 bg-[#2563eb]/15 px-3 py-1.5 text-sm font-medium text-white hover:bg-[#2563eb]/25 disabled:opacity-50"
              disabled={pending || scoringEndPassed}
              onClick={() =>
                setConfirm({
                  title: "Launch the event now?",
                  confirmLabel: "Launch now",
                  body: settings.paused
                    ? "Every board opens to contestants now, on the server's clock. Scoring is frozen, so nothing scores until you unfreeze it."
                    : "Every board opens to contestants and scoring starts immediately, on the server's clock.",
                  onConfirm: () => applyField("launch", { scoringStartsAt: "now" }, "Launch"),
                })
              }
            >
              Launch now
            </button>
          )}
          {launch.kind === "live" && (
            <button
              type="button"
              className="self-start rounded-md border border-[#e53e3e]/40 px-3 py-1.5 text-sm font-medium text-[#e53e3e] hover:bg-[#e53e3e]/10 disabled:opacity-50"
              disabled={pending}
              onClick={() =>
                setConfirm({
                  title: "Un-launch the event?",
                  confirmLabel: "Un-launch",
                  danger: true,
                  body: "Every module page locks again for contestants and nothing scores until you launch again. Solves already banked are kept.",
                  onConfirm: () => applyField("launch", { scoringStartsAt: null }, "Un-launch"),
                })
              }
            >
              Un-launch
            </button>
          )}
        </div>
        {/* Its own status key, so a Launch result shows HERE, not under the
            Scoring opens field below. */}
        <FieldStatusLine id="event-launch-status" status={statusOf("launch")} />
      </div>

      <div className="flex flex-col gap-3 border-t border-white/[0.06] pt-4">
        <div>
          <span className="text-white">Schedule (auto dates)</span>
          <span className="block text-sm text-muted">
            Times are in {zone} (the Timezone above), whatever your own clock says. <strong className="text-white">Scoring opens is required</strong>{" "}
            to launch: until it is set and has passed, the event is not launched
            and nothing scores. The other three are optional — leave one blank for
            no bound. Scoring auto-freezes outside its window; registration
            auto-closes outside its window — on top of the manual toggles above.
          </span>
        </div>
        {/* The EFFECTIVE state, computed from the same fields this section
            edits — manual toggle AND window, via the shared outsideWindow
            (the app's copy of the three-reader contract). Without it the
            organizer does that boolean in their head from four datetime
            fields plus two toggles, mid-event (issue #200, 3.3). Client
            render time is the "now"; it refreshes with every edit. */}
        <p className="text-sm leading-relaxed">
          <span className="uppercase tracking-wider text-muted">Right now: </span>
          <span className={scoringLiveNow ? "text-[#22c55e]" : "text-[#d4a017]"}>
            scoring{" "}
            {scoringLiveNow
              ? "is live"
              : settings.paused
                ? "is frozen (manual)"
                : !Number.isFinite(settings.scoringStartsAt ? Date.parse(settings.scoringStartsAt) : NaN)
                  ? "is closed (not launched — set a scoring start)"
                  : "is frozen (outside its window)"}
          </span>
          <span className="text-muted"> · </span>
          <span className={registrationOpenNow ? "text-[#22c55e]" : "text-[#d4a017]"}>
            registration {registrationOpenNow ? "is open" : settings.teamRegistrationOpen ? "is closed (outside its window)" : "is closed (manual)"}
          </span>
        </p>
        <ScheduleField
          key={`ss-${settings.scoringStartsAt ?? ""}`}
          label="Scoring opens"
          value={settings.scoringStartsAt}
          zone={zone}
          disabled={pending}
          status={statusOf("scoringStartsAt")}
          onCommit={(iso) => applyField("scoringStartsAt", { scoringStartsAt: iso }, "Scoring opens")}
        />
        <ScheduleField
          key={`se-${settings.scoringEndsAt ?? ""}`}
          label="Scoring closes"
          value={settings.scoringEndsAt}
          zone={zone}
          disabled={pending}
          status={statusOf("scoringEndsAt")}
          onCommit={(iso) => applyField("scoringEndsAt", { scoringEndsAt: iso }, "Scoring closes")}
        />
        <ScheduleField
          key={`rs-${settings.registrationStartsAt ?? ""}`}
          label="Registration opens"
          value={settings.registrationStartsAt}
          zone={zone}
          disabled={pending}
          status={statusOf("registrationStartsAt")}
          onCommit={(iso) => applyField("registrationStartsAt", { registrationStartsAt: iso }, "Registration opens")}
        />
        <ScheduleField
          key={`re-${settings.registrationEndsAt ?? ""}`}
          label="Registration closes"
          value={settings.registrationEndsAt}
          zone={zone}
          disabled={pending}
          status={statusOf("registrationEndsAt")}
          onCommit={(iso) => applyField("registrationEndsAt", { registrationEndsAt: iso }, "Registration closes")}
        />
      </div>

      {/* The archive is NOT in the danger zone below, and that is the point
          (audit F13). Half of it — Export — is the safest control on this
          screen: it reads, writes nothing, and is what an organizer runs
          BEFORE anything risky. Painting it the same red as a wipe taught the
          opposite. Import is the dangerous half, and it carries its own
          staged confirmations inside AdminEventControls, which is where that
          warning belongs. */}
      <details className="group flex flex-col gap-3 rounded-md border border-white/10 bg-white/[0.02] p-4">
        <summary className="flex cursor-pointer list-none items-center gap-2 text-sm font-medium text-white marker:content-none">
          <span className="text-muted transition-transform group-open:rotate-90" aria-hidden="true">
            ›
          </span>
          Event archive — export / import
        </summary>
        <p className="mt-2 text-sm text-muted">
          Export the whole event — Jeopardy and Quiz content plus event policy settings — as one JSON file. Export
          changes nothing; it is worth running before any of the actions below. Import replaces the event wholesale
          from a previously exported file, which runs the same wipe as the master reset, and asks twice before it does.
        </p>
        <div className="mt-3">
          <AdminEventControls showHeading={false} />
        </div>
      </details>

      {/* One section for every control that writes to or wipes the live
          event: the demo seed/clear pair and the master reset. Demo data used
          to sit in a card of its own ABOVE this one, which read as ordinary
          setup — it is not: Seed writes fake contestants, teams and solves
          into the running event, and Clear deletes rows again. The archive
          above stays out of here on purpose (see its own note). */}
      <div className="flex flex-col gap-4 rounded-md border border-[#e53e3e]/30 bg-[#e53e3e]/[0.04] p-4">
        <span className="text-[#e53e3e]">Danger zone</span>

        <div className="flex flex-col gap-3 border-b border-[#e53e3e]/20 pb-4">
          <div>
            <span className="text-white">Demo data</span>
            <span className="block text-sm text-muted">
              Populate the leaderboard with fake contestants, teams, and solves
              to preview the app. Injects real-challenge-id scores so points
              render. It writes to the live event like any other control here,
              which is why it sits in this section — Clear removes the rows it
              added, but the demo questions, challenges and categories Seed
              also wrote stay behind as authored content.
            </span>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={pending}
              onClick={() =>
                setConfirm({
                  title: "Seed demo data?",
                  confirmLabel: "Seed",
                  requireType: "SEED",
                  // Names the authored content it touches, not just the
                  // leaderboard rows: the seed also writes demo questions and
                  // challenges and ADDS to the category lists, which the old
                  // copy left unsaid while a replace was quietly deleting them
                  // (#344). "Adds to" is now literally true — the lists are
                  // unioned — and a master reset genuinely cannot undo it,
                  // since it preserves authored categories on purpose.
                  body:
                    "Adds fake contestants, teams, and solves to the leaderboard, plus demo questions and " +
                    "challenges in the enabled modules. Demo categories are added to your category lists and " +
                    "stay there after a master reset — remove those by hand.",
                  onConfirm: doSeed,
                })
              }
              className="self-start rounded-md border border-[#e53e3e]/40 px-3 py-1.5 text-sm font-medium text-[#e53e3e] hover:bg-[#e53e3e]/10 disabled:opacity-50"
            >
              Seed demo data
            </button>
            <button
              type="button"
              disabled={pending}
              onClick={() =>
                setConfirm({
                  title: "Clear demo data?",
                  confirmLabel: "Clear",
                  requireType: "CLEAR DEMO DATA",
                  // Sets expectations the same way the Seed body above does:
                  // names exactly what this removes (the fake progress) and
                  // what it deliberately doesn't (the demo questions/
                  // challenges/categories Seed also wrote — those are authored
                  // content now, same as a master reset leaves them).
                  body:
                    "Removes the fake contestants, teams, solves, and sponsors Seed added. Demo questions, " +
                    "challenges, and categories are left in place — remove those by hand from their own admin tab " +
                    "if you don't want them.",
                  onConfirm: doClearDemo,
                })
              }
              className="self-start rounded-md border border-[#e53e3e]/40 px-3 py-1.5 text-sm font-medium text-[#e53e3e] hover:bg-[#e53e3e]/10 disabled:opacity-50"
            >
              Clear demo data
            </button>
          </div>
        </div>

        <div className="flex flex-col gap-3">
          <div>
            <span className="text-white">Master reset</span>
            <span className="block text-sm text-muted">
              Wipes every contestant&apos;s <strong>progress</strong> — teams,
              points, solves, attempts and hint spend — freezes scoring, and
              cannot be undone. It <strong>keeps</strong> everything you
              authored: quiz questions and their answer key, Jeopardy
              challenges with their flags, hints and categories, and every
              setting on this screen. Export the archive
              above first if you want a way back.
            </span>
            <span className="block text-sm text-muted">
              Scores already ingested stay gone: a scored PR comment stays on
              GitHub, but the poller skips every comment from before the
              reset. A PR scored again after the reset counts as a fresh
              result — close the source PRs too if you don&rsquo;t want that.
            </span>
          </div>
          <button
            type="button"
            disabled={pending}
            onClick={() =>
              setConfirm({
                title: "Reset all event data?",
                danger: true,
                confirmLabel: "Wipe everything",
                requireType: eventName,
                body: (
                  <>
                    This permanently deletes every team, score, player record, and
                    hint purchase, and freezes scoring. Your authored content —
                    questions, challenges, flags, hints, categories — and every
                    setting except the launch are kept: the event returns to not
                    launched, so contestants see the landing page until you launch
                    again. This cannot be undone.
                  </>
                ),
                onConfirm: () => doReset(eventName),
              })
            }
            className="self-start rounded-md border border-[#e53e3e]/40 px-3 py-1.5 text-sm font-medium text-[#e53e3e] hover:bg-[#e53e3e]/10 disabled:opacity-50"
          >
            Reset event data…
          </button>
          {resetInfo && <p className="text-sm text-[#22c55e]">{resetInfo}</p>}
        </div>

        <div className="flex flex-col gap-3">
          <div>
            <span className="text-white">Delete all accounts</span>
            <span className="block text-sm text-muted">
              Removes every account, <strong>including yours</strong>, every admin
              grant and all progress. Authored content and settings stay. This
              panel is closed afterwards until someone claims it with a new claim
              code.
            </span>
          </div>
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              const c = deleteAllAccountsConfirm();
              setConfirm({ ...c, onConfirm: () => doDeleteAllAccounts(c.requireType) });
            }}
            className="self-start rounded-md border border-[#e53e3e]/40 px-3 py-1.5 text-sm font-medium text-[#e53e3e] hover:bg-[#e53e3e]/10 disabled:opacity-50"
          >
            Delete all accounts…
          </button>
        </div>
      </div>
    </section>
  );
}
