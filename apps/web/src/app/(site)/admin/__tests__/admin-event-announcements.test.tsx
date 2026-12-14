// The Event tab's "Discord announcements" panel (#590). No DOM in this repo
// (see admin-support-tab.test.tsx's standing note), and the panel is
// fetch+state driven — a static render reaches only its loading state, so
// what renders here pins that the section exists in the tab's tree. The
// blur-save contract (no POST when nothing actually changed; the stored
// value restored when a save fails; the webhook URL never read back) is
// pinned through the exported pure helper and the source, the same way the
// sponsor dialog pins its no-DOM behaviour. The reload and Clear contracts
// are pinned the same way: a pure fold for what a fresh GET may overwrite,
// the source for which handler is allowed to send the destructive POST.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import AdminEventAnnouncements, { blurNeedsSave, clearWebhookConfirm, createReadSequence, failureNotice, foldReloaded, foldReloadFailure, mergePatched, type Load } from "../admin-event-announcements";
import type { DiscordPublicConfig } from "@/lib/discord-config";
import type { AnnounceStatus } from "@/lib/announce/store";

const source = (): string =>
  readFileSync(fileURLToPath(new URL("../admin-event-announcements.tsx", import.meta.url)), "utf8")
    // Comments first: the prose explains what the code does, and prose is
    // not what these assertions guard (same as sponsor-editor-dialog.test.tsx).
    .replace(/\/\/.*$/gm, "")
    .replace(/\/\*[\s\S]*?\*\//g, "");

const config = (over: Partial<DiscordPublicConfig> = {}): DiscordPublicConfig => ({
  webhookConfigured: false,
  firstBlood: false,
  launch: false,
  pause: false,
  milestones: false,
  release: false,
  close: false,
  marks: "",
  ...over,
});

const status = (over: Partial<AnnounceStatus> = {}): AnnounceStatus => ({
  posted: {},
  lastPostedAt: null,
  lastError: null,
  lastErrorAt: null,
  dropped: 0,
  pending: 0,
  ...over,
});

describe("AdminEventAnnouncements", () => {
  it("renders the section with its loading state (config arrives via GET)", () => {
    const html = renderToStaticMarkup(<AdminEventAnnouncements setConfirm={() => {}} timeZone="UTC" />);
    expect(html).toContain("Discord announcements");
    expect(html).toContain("Loading…");
  });

  it("renders a functional Preview button for each announcement type when all switches are disabled", () => {
    const html = renderToStaticMarkup(
      <AdminEventAnnouncements
        setConfirm={() => {}}
        timeZone="UTC"
        initial={{
          config: config({ firstBlood: false, launch: false, pause: false, milestones: false }),
          status: status(),
        }}
      />,
    );
    expect(html).toContain("Discord announcements");
    expect(html).toContain("First blood");
    expect(html).toContain("Event launch");
    expect(html).toContain("Scoring paused / resumed");
    expect(html).toContain("Remaining-time checks");
    expect(html).toContain("Scheduled Jeopardy releases");
    expect(html).toContain("Scoring closed");

    // All six switches are rendered in the off position
    const switches = html.match(/role="switch"[^>]*aria-checked="false"/g);
    expect(switches).toHaveLength(6);

    // Each row renders a Preview button that is available (not disabled)
    const previewButtons = html.match(/<button[^>]*>Preview<\/button>/g);
    expect(previewButtons).toHaveLength(6);
    for (const btn of previewButtons ?? []) {
      expect(btn).not.toMatch(/\sdisabled([=\s>]|$)/);
    }
  });

  it("keeps Preview buttons available for disabled types when other types are enabled", () => {
    const html = renderToStaticMarkup(
      <AdminEventAnnouncements
        setConfirm={() => {}}
        timeZone="UTC"
        initial={{
          config: config({ firstBlood: true, launch: false, pause: true, milestones: false }),
          status: status(),
        }}
      />,
    );
    // 2 enabled, 4 disabled switches
    expect(html.match(/role="switch"[^>]*aria-checked="true"/g)).toHaveLength(2);
    expect(html.match(/role="switch"[^>]*aria-checked="false"/g)).toHaveLength(4);

    // All 6 Preview buttons remain available regardless of individual switch state
    const previewButtons = html.match(/<button[^>]*>Preview<\/button>/g);
    expect(previewButtons).toHaveLength(6);
    for (const btn of previewButtons ?? []) {
      expect(btn).not.toMatch(/\sdisabled([=\s>]|$)/);
    }
  });
});

// A blur that only moves focus must not write: no POST, no audit entry.
// Whitespace around an unchanged value counts as unchanged.
describe("blurNeedsSave", () => {
  it("is false when the trimmed input is what the server already has", () => {
    expect(blurNeedsSave("1h, 15m", "1h, 15m")).toBe(false);
    expect(blurNeedsSave("  1h, 15m  ", "1h, 15m")).toBe(false);
    expect(blurNeedsSave("09:00", "09:00")).toBe(false);
    expect(blurNeedsSave("10", "10")).toBe(false);
  });

  it("is true only for a real edit", () => {
    expect(blurNeedsSave("2h", "1h")).toBe(true);
    expect(blurNeedsSave("", "1h")).toBe(true);
    expect(blurNeedsSave("1h, 15m, 1d", "1h, 15m")).toBe(true);
  });
});

// Two saves for DIFFERENT keys can be in flight at once; each response
// carries the full config as its writer saw it. Folding in only what that
// request wrote is what keeps the panel showing what is actually stored.
describe("mergePatched", () => {
  it("takes only the keys that request wrote — a stale copy of another key cannot clobber it", () => {
    // The displayed config already carries the OTHER save's newer
    // `launch: true`; this response was generated before that save
    // landed, so its copy of `launch` is stale and must be ignored.
    const displayed = config({ launch: true, firstBlood: true });
    const staleResponse = config({ launch: false, firstBlood: false });
    expect(mergePatched(displayed, ["firstBlood"], staleResponse)).toMatchObject({ launch: true, firstBlood: false });
    // The response IS authoritative for its own key, both ways round.
    expect(mergePatched(config({ firstBlood: true }), ["firstBlood"], staleResponse)).toMatchObject({ firstBlood: false });
    expect(mergePatched(config({ firstBlood: false }), ["firstBlood"], config({ firstBlood: true }))).toMatchObject({ firstBlood: true });
  });

  it("folds every key of a multi-key patch, and nothing else", () => {
    const merged = mergePatched(config({ launch: false, pause: false, marks: "" }), ["launch", "pause"], config({ launch: true, pause: true, firstBlood: true }));
    expect(merged).toMatchObject({ launch: true, pause: true });
    expect(merged.firstBlood).toBe(false);
  });

  it("ignores a key the response does not carry", () => {
    expect(mergePatched(config(), ["bogus"], config())).toHaveProperty("marks", "");
    expect("bogus" in mergePatched(config(), ["bogus"], config())).toBe(false);
  });
});

describe("the blur-save contract, at source", () => {
  // No DOM to fire a real blur through: these pin the two halves of the
  // behaviour that a regression would silently break.
  it("routes the one text field (marks) through the guarded save", () => {
    const code = source();
    expect(code).toContain('saveOnBlur("marks"');
    expect(code.match(/saveOnBlur\(/g)).toHaveLength(1);
  });

  it("puts the STORED value back when the save fails — an input never keeps a value that is not in effect", () => {
    expect(source()).toContain("if (!ok) el.value = stored;");
  });

  // The webhook URL is write-only: the server never returns it, so the field
  // is bound to local state (cleared after each save), never to the config.
  it("never reads the webhook URL back out of the loaded config", () => {
    const code = source();
    expect(code).not.toContain("config?.webhookUrl");
    expect(code).toContain("value={webhookInput}");
    expect(code).toContain('setWebhookInput("")');
  });

  it("keeps each Preview button available regardless of its switch state", () => {
    const code = source();
    expect(code).toContain("showPreview(row.kind)");
    expect(code).not.toMatch(/Boolean\(config\?\.\[row\.key\]\)\s*&&/);
  });

  it("formats delivery timestamps on the event's clock, not the browser's", () => {
    const code = source();
    expect(code).toContain('adminTime(status.lastPostedAt, timeZone)');
    expect(code).toContain('adminTime(status.lastErrorAt, timeZone)');
    expect(code).not.toContain("toLocaleString");
  });
});

// Send test re-reads config + status, but only the STATUS is its business: a
// config save can commit between that GET being served and its response
// arriving, and putting the response's config back would show a switch that
// is not what is stored. The response's config is taken only when nothing is
// loaded yet.
describe("foldReloaded", () => {
  it("keeps the config already on screen and refreshes only the status", () => {
    const displayed: Load = { state: "ready", config: config({ launch: true }), status: status({ lastError: "boom" }) };
    const fresh = { config: config({ launch: false }), status: status({ lastPostedAt: "2026-10-15T10:00:00.000Z" }) };
    const next = foldReloaded(displayed, fresh);
    expect(next.state).toBe("ready");
    if (next.state !== "ready") throw new Error("expected a ready state");
    expect(next.config).toMatchObject({ launch: true });
    expect(next.status.lastPostedAt).toBe("2026-10-15T10:00:00.000Z");
    expect(next.status.lastError).toBeNull();
  });

  it("takes both halves from the response when no ready state exists", () => {
    const fresh = { config: config({ firstBlood: true }), status: status({ lastPostedAt: "2026-10-15T10:00:00.000Z" }) };
    const fromLoading: Load = { state: "loading" };
    const fromFailure: Load = { state: "failed", message: "Request failed (503)." };
    expect(foldReloaded(fromLoading, fresh)).toEqual({ state: "ready", config: fresh.config, status: fresh.status });
    expect(foldReloaded(fromFailure, fresh)).toEqual({ state: "ready", config: fresh.config, status: fresh.status });
  });

  it("folds the GET through foldReloaded — reload never replaces the whole state", () => {
    expect(source()).toContain("setLoad((prev) => foldReloaded(prev, body))");
  });
});

describe("foldReloadFailure", () => {
  it("preserves already-loaded configuration and controls when refresh fails", () => {
    const displayed: Load = { state: "ready", config: config({ launch: true }), status: status({ lastError: null }) };
    const next = foldReloadFailure(displayed, "refresh failed");
    expect(next).toBe(displayed);
  });

  it("switches to failed only when no configuration has loaded", () => {
    expect(foldReloadFailure({ state: "loading" }, "503 Service Unavailable")).toEqual({
      state: "failed",
      message: "503 Service Unavailable",
    });
    expect(foldReloadFailure({ state: "failed", message: "initial error" }, "second error")).toEqual({
      state: "failed",
      message: "second error",
    });
  });

  it("routes reload failure through foldReloadFailure at source", () => {
    expect(source()).toContain("setLoad((prev) => foldReloadFailure(prev, message))");
  });
});

// Clear deletes the only copy of the webhook URL the box keeps: no API
// returns it, so nothing in the panel can put it back. The button therefore
// only ASKS — through the panel's shared confirm dialog — and nothing is
// sent until onConfirm runs.
describe("Clear asks first", () => {
  it("offers the shared confirmation copy, dangerous and write-only aware", () => {
    const c = clearWebhookConfirm();
    expect(c.danger).toBe(true);
    expect(c.title).toMatch(/webhook/i);
    expect(c.confirmLabel).toMatch(/clear/i);
    expect(String(c.body)).toMatch(/write-only/i);
  });

  it("sends nothing until onConfirm runs — the Clear button never posts directly", () => {
    const code = source();
    expect(code).not.toMatch(/onClick=\{clearWebhook\}/);
    expect(code).not.toMatch(/onClick=\{\(\) => clearWebhook\(\)\}/);
    expect(code).toMatch(/onConfirm:\s*\(\)\s*=>\s*clearWebhook\(\)/);
    // The destructive POST exists in exactly one place — inside clearWebhook
    // — and that function is reached only from the confirmation: its own
    // declaration plus the single onConfirm call, nothing else.
    expect(code.match(/webhookUrl: null/g)).toHaveLength(1);
    expect(code.match(/clearWebhook\(\)/g)).toHaveLength(2);
  });
});

describe("failureNotice", () => {
  const TZ = "UTC";
  it("names a failing webhook: when, how many wait behind it, and what Discord answered", () => {
    const notice = failureNotice(
      status({
        lastPostedAt: "2026-11-24T20:00:00Z",
        lastErrorAt: "2026-11-24T20:55:00Z",
        lastError: "Discord rejected the webhook (404): the URL is wrong or the webhook was deleted",
        pending: 4,
      }),
      TZ,
    );
    expect(notice).toContain("Last post failed at");
    expect(notice).toContain("4 pending");
    expect(notice).toContain("the URL is wrong or the webhook was deleted");
  });

  it("says nothing once a post has succeeded after the failure", () => {
    expect(failureNotice(status({ lastErrorAt: "2026-11-24T20:55:00Z", lastPostedAt: "2026-11-24T21:00:00Z", lastError: "x" }), TZ)).toBeNull();
  });

  it("says nothing when nothing has failed", () => {
    expect(failureNotice(status({ lastPostedAt: "2026-11-24T21:00:00Z" }), TZ)).toBeNull();
  });

  it("warns when it has never posted at all, and leaves out a zero count", () => {
    const notice = failureNotice(status({ lastErrorAt: "2026-11-24T20:55:00Z", lastError: "Could not reach Discord (network error or timeout)" }), TZ);
    expect(notice).toContain("Could not reach Discord");
    expect(notice).not.toContain("pending");
  });

  it("says how many announcements ran out of attempts and were dropped", () => {
    const notice = failureNotice(status({ lastErrorAt: "2026-11-24T20:55:00Z", lastError: "x", pending: 1, dropped: 2 }), TZ);
    expect(notice).toContain("— 1 pending, 2 dropped: x");
  });

  it("says the count is unavailable rather than reading a failed outbox read as zero", () => {
    const notice = failureNotice(status({ lastErrorAt: "2026-11-24T20:55:00Z", lastError: "x", pending: null }), TZ);
    expect(notice).toContain("pending count unavailable");
  });

  it("is rendered as an alert above the status line", () => {
    const code = source();
    expect(code).toMatch(/role="alert"[^>]*data-testid="ann-failing"/);
  });
});

describe("delivery status refresh", () => {
  it("re-reads the status on the slow poll only while the Event tab is shown, dropping late answers", () => {
    const code = source();
    expect(code).toContain("if (!visible) return;");
    expect(code).toContain("SLOW_POLL_MS");
    expect(code).toContain('document.visibilityState === "visible" && !reads.current.busy()');
    expect(code).toContain("void reload(() => alive)");
    expect(code).toContain("clearInterval(id)");
  });

  it("is wired to the Event tab's visibility", () => {
    const controls = readFileSync(fileURLToPath(new URL("../admin-controls.tsx", import.meta.url)), "utf8");
    const tab = readFileSync(fileURLToPath(new URL("../admin-event-tab.tsx", import.meta.url)), "utf8");
    expect(controls).toMatch(/<AdminEventTab\s+visible=\{active === EVENT_TAB\}/);
    expect(tab).toContain("visible={visible}");
  });
});

describe("createReadSequence and the folds: reads answering out of order", () => {
  const failing = status({ lastErrorAt: "2026-11-24T20:55:00Z", lastError: "Discord rejected the webhook (404): the URL is wrong or the webhook was deleted" });
  const healthy = status({ lastPostedAt: "2026-11-24T21:00:00Z" });

  it("drops a poll that answers after the Send test reload it started before", () => {
    const seq = createReadSequence();
    const poll = seq.begin(); // the poll starts, Discord still failing
    const afterTest = seq.begin(); // Send test succeeds and reloads
    let load: Load = { state: "ready", config: config(), status: failing };
    if (afterTest.current()) load = foldReloaded(load, { config: config(), status: healthy });
    if (poll.current()) load = foldReloaded(load, { config: config(), status: failing });
    expect(load.state === "ready" && load.status).toEqual(healthy);
  });

  it("applies a newer read that answers after an older one", () => {
    const seq = createReadSequence();
    const older = seq.begin();
    const newer = seq.begin();
    expect(older.current()).toBe(false);
    expect(newer.current()).toBe(true);
  });

  it("a read slower than the poll interval is not superseded by the poll: the poll skips while it is open", () => {
    const seq = createReadSequence();
    const firstLoad = seq.begin(); // a slow first load
    // Each poll tick checks busy() before starting a read, as the card does.
    const ticks = [0, 1, 2].map(() => (seq.busy() ? null : seq.begin()));
    expect(ticks).toEqual([null, null, null]);
    expect(firstLoad.current()).toBe(true); // its answer is still applied
    firstLoad.finish();
    expect(seq.busy()).toBe(false);
    expect(seq.begin().current()).toBe(true); // the next tick reads again
  });

  it("a superseded read still in flight does not hold the poll back once the newer read answered", () => {
    const seq = createReadSequence();
    const stalePoll = seq.begin(); // a slow poll, still pending
    const afterTest = seq.begin(); // Send test's reload
    afterTest.finish(); // ...answers first
    expect(seq.busy()).toBe(false); // polling resumes
    stalePoll.finish(); // the stale one settles later
    expect(seq.busy()).toBe(false);
  });

  it("an older read finishing never clears a newer read that is still open", () => {
    const seq = createReadSequence();
    const older = seq.begin();
    const newer = seq.begin();
    older.finish();
    expect(seq.busy()).toBe(true);
    newer.finish();
    expect(seq.busy()).toBe(false);
  });

  it("a first load answering after the card is ready takes only its status, never its older config", () => {
    const saved = config({ firstBlood: true });
    const ready: Load = { state: "ready", config: saved, status: failing };
    const lateFirstLoad = { config: config({ firstBlood: false }), status: healthy };
    const next = foldReloaded(ready, lateFirstLoad);
    expect(next.state === "ready" && next.config).toEqual(saved);
    expect(next.state === "ready" && next.status).toEqual(healthy);
  });
});
