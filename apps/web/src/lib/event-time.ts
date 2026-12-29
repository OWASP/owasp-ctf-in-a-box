// The event's time zone (#547): one IANA zone every date the event shows is
// formatted in — the hero's dates line, the phase line, the score chart's
// axis and the /admin schedule inputs. Storage never changes: bounds stay ISO
// instants, so the scorer and sync (which only compare instants) are
// untouched. Pure and client-safe — Intl only, no dependency, no
// `server-only` — because the admin Event tab converts its inputs in the
// browser.

export const DEFAULT_EVENT_TIME_ZONE = "UTC";

/** The zone as the organizer typed it, case-fixed ("utc" -> "UTC",
 *  "europe/madrid" -> "Europe/Madrid"), or null when this runtime does not
 *  know it. Not Intl's resolved ID: V8 resolves to legacy ICU names
 *  ("America/Argentina/Buenos_Aires" -> "America/Buenos_Aires"), and
 *  storing a spelling the organizer never typed reads as a bug. */
export function canonicalTimeZone(zone: string): string | null {
  if (!zone) return null;
  let resolved: string;
  try {
    resolved = new Intl.DateTimeFormat("en-US", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
  if (resolved === "UTC") return "UTC";
  // An offset ID ("+05:30") passes Intl but is not an IANA zone and carries
  // no daylight-saving rules — refused, so it never reaches the settings.
  if (resolved.startsWith("+") || resolved.startsWith("-")) return null;
  const lower = zone.toLowerCase();
  return Intl.supportedValuesOf("timeZone").find((z) => z.toLowerCase() === lower) ?? zone;
}

/** A stored zone, or UTC when it is absent or no longer recognised — a
 *  display read never throws over a bad setting. */
export function resolveTimeZone(zone: string | null | undefined): string {
  return (zone && canonicalTimeZone(zone)) || DEFAULT_EVENT_TIME_ZONE;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(zone: string, opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${zone}|${JSON.stringify(opts)}`;
  let f = formatters.get(key);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { ...opts, timeZone: zone });
    formatters.set(key, f);
  }
  return f;
}

function toMs(at: string | number | Date): number {
  return typeof at === "number" ? at : typeof at === "string" ? Date.parse(at) : at.getTime();
}

/** One instant on the event's wall clock, in en-US wording. */
export function formatInZone(at: string | number | Date, zone: string, opts: Intl.DateTimeFormatOptions): string {
  return formatter(zone, opts).format(toMs(at));
}

/** "UTC" for UTC, else the offset in force at that instant ("GMT-3"), so a
 *  daylight-saving zone is labelled right in both seasons. */
export function zoneLabel(zone: string, at: number): string {
  if (zone === "UTC" || zone === "Etc/UTC") return "UTC";
  const part = formatter(zone, { timeZoneName: "shortOffset" })
    .formatToParts(at)
    .find((p) => p.type === "timeZoneName");
  return part?.value ?? zone;
}

/** An admin-panel timestamp: the event's clock, to the second, with the
 *  offset named ("10-07 13:26:00 GMT-3"; `year` adds the year). Seconds
 *  because two solves inside one minute have to read apart, and the offset
 *  because an unlabelled time under a header in the event's zone reads as
 *  that zone. Intl with a fixed zone, never the viewer's clock, so the
 *  server render and hydration agree. An unparseable value comes back as
 *  given. */
export function adminTime(iso: string, zone: string, opts: { year?: boolean } = {}): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  const parts = formatter(zone, {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(ms);
  const p = (t: string) => parts.find((x) => x.type === t)?.value ?? "";
  const date = `${opts.year ? `${p("year")}-` : ""}${p("month")}-${p("day")}`;
  return `${date} ${p("hour")}:${p("minute")}:${p("second")} ${zoneLabel(zone, ms)}`;
}

type Wall = { y: number; mo: number; d: number; h: number; mi: number };

function wallAt(ms: number, zone: string): Wall {
  const parts = formatter(zone, {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(ms);
  const n = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { y: n("year"), mo: n("month"), d: n("day"), h: n("hour"), mi: n("minute") };
}

/** The zone's offset from UTC at an instant, in ms (GMT-3 -> -3h). */
function offsetAt(ms: number, zone: string): number {
  const w = wallAt(ms, zone);
  const floored = Math.floor(ms / 60_000) * 60_000;
  return Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi) - floored;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** An instant as a datetime-local value on the event's clock, or "". */
export function instantToWall(iso: string | null, zone: string): string {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const w = wallAt(ms, zone);
  return `${w.y}-${pad(w.mo)}-${pad(w.d)}T${pad(w.h)}:${pad(w.mi)}`;
}

// Year 1000 on: typing 2026 passes through 0002, 0020 and 0202, and Date.UTC
// reads a year under 100 as 19xx.
const WALL_RE = /^([1-9]\d{3})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

const DAY_MS = 86_400_000;

/** A datetime-local value read on the event's clock, as an ISO instant, or
 *  null, by the browser's own rule for a local time: a time the clock shows
 *  twice (the hour repeated when it goes back) is the EARLIER instant, and a
 *  time inside a spring-forward gap lands on the instant the clock shows an
 *  hour later. */
export function wallToInstant(wall: string, zone: string): string | null {
  const m = WALL_RE.exec(wall);
  if (!m) return null;
  const y = +m[1];
  const mo = +m[2];
  const d = +m[3];
  const h = +m[4];
  const mi = +m[5];
  const s = m[6] ? +m[6] : 0;
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  if (!Number.isFinite(guess)) return null;
  // Date.UTC silently rolls over impossible dates/times (e.g. 2026-02-30 ->
  // 2026-03-02, 25:00 -> next day 01:00). Verify the raw components match;
  // real spring-forward gaps still represent valid calendar times and pass.
  const check = new Date(guess);
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() !== mo - 1 ||
    check.getUTCDate() !== d ||
    check.getUTCHours() !== h ||
    check.getUTCMinutes() !== mi ||
    check.getUTCSeconds() !== s
  ) {
    return null;
  }
  // One candidate per offset in force around the typed time: a day either
  // side reaches both sides of a transition in every zone, whichever side of
  // UTC it sits. Taking the offset at `guess` alone finds only one of a
  // repeated hour's two instants, and which one depends on the zone.
  const candidates = [guess - DAY_MS, guess, guess + DAY_MS].map((t) => guess - offsetAt(t, zone));
  const typed = `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}`;
  const exact = candidates.filter((ms) => instantToWall(new Date(ms).toISOString(), zone) === typed);
  const pick = exact.length > 0 ? Math.min(...exact) : Math.max(...candidates);
  return new Date(pick).toISOString();
}

/** What a datetime-local input holds, read on the event's clock. A date with
 *  a part missing reports an empty `value`, the same as an emptied field, and
 *  only `badInput` tells them apart. Empty clears a setting, so a half-typed
 *  date must never read as empty. */
export function readWallInput(
  input: { value: string; validity: { badInput: boolean } },
  zone: string,
): { kind: "empty" } | { kind: "incomplete" } | { kind: "instant"; iso: string } {
  if (input.validity.badInput) return { kind: "incomplete" };
  if (input.value === "") return { kind: "empty" };
  const iso = wallToInstant(input.value, zone);
  return iso === null ? { kind: "incomplete" } : { kind: "instant", iso };
}
