// #592: the projector board's QR code is switched in /admin → Event, on by
// default. Static render: the switch's state comes from the settings.
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import type { AdminSettings } from "@/lib/admin-store";
import AdminEventTab, { type AdminEventTabProps } from "@/app/(site)/admin/admin-event-tab";
import { DISPLAY_THEME_OPTIONS, displayThemePatch } from "@/lib/display-theme";

const settings: AdminSettings = {
  paused: false,
  teamRegistrationOpen: true,
  displayQr: true,
  signInProviders: { github: true },
  hintsEnabled: null,
  hintCost: null,
  hintsMinSolves: null,
  hintsUnlockAfterMin: null,
  quizMaxAttempts: null,
  quizRetryAfterMin: null,
  classicCooldownSec: null,
  teamMaxMembers: null,
  scoreCooldownMin: null,
  scoringStartsAt: null,
  scoringEndsAt: null,
  registrationStartsAt: null,
  registrationEndsAt: null,
  updatedBy: null,
  updatedAt: null,
  moduleOverrides: {},
  enabledModuleIds: null,
  eventIdentity: {},
  secureDevTargets: null,
  sponsorLogoSize: null, displayTheme: "dark",
};

const noop = async () => {};
const props = (s: AdminSettings): AdminEventTabProps => ({
  settings: s,
  pending: false,
  resetInfo: null,
  eventName: "Fixture CTF",
  configuredSignInProviders: ["github"],
  applyField: async () => true,
  statusOf: () => ({ state: "idle" }) as ReturnType<AdminEventTabProps["statusOf"]>,
  setConfirm: () => {},
  doReset: noop,
  doSeed: noop,
  doClearDemo: noop,
  doDeleteAllAccounts: noop,
  teamMaxMembersInput: "",
  setTeamMaxMembersInput: () => {},
  commitNumber: (async () => true) as unknown as AdminEventTabProps["commitNumber"],
  moduleChoices: [],
  liveModuleIds: [],
  nowMs: Date.parse("2026-10-10T12:00:00Z"),
});

/** The QR switch's <input>, by its id. */
const qrInput = (html: string) => html.match(/<input[^>]*id="event-display-qr"[^>]*>/)?.[0] ?? "";

describe("AdminEventTab — projector QR code", () => {
  it("offers the switch, on when the setting is on", () => {
    const html = renderToStaticMarkup(<AdminEventTab {...props(settings)} />);
    expect(html).toContain("QR code on the projector board");
    expect(qrInput(html)).toMatch(/checked=""/);
  });

  it("shows it off once an organizer turned it off", () => {
    const html = renderToStaticMarkup(<AdminEventTab {...props({ ...settings, displayQr: false })} />);
    expect(qrInput(html)).not.toBe("");
    expect(qrInput(html)).not.toMatch(/checked=""/);
  });

  // The projector section and the Discord-announcements section share this
  // tab; dropping either from the tree would strand its controls.
  it("still renders the Discord announcements section alongside the projector controls", () => {
    const html = renderToStaticMarkup(<AdminEventTab {...props(settings)} />);
    expect(html).toContain("Projector board");
    expect(html).toContain("Discord announcements");
  });
});

/** The theme select's markup, by its id. */
const themeSelect = (html: string) => html.match(/<select[^>]*id="event-display-theme"[^>]*>[\s\S]*?<\/select>/)?.[0] ?? "";

// #665: the projector board's theme is switched in /admin → Event, in the
// Projector board section beside the QR switch. Dark unless set.
describe("AdminEventTab — projector theme", () => {
  it("renders the select in the Projector board section with both choices", () => {
    const html = renderToStaticMarkup(<AdminEventTab {...props(settings)} />);
    const select = themeSelect(html);
    expect(html).toContain("Projector theme");
    expect(select).not.toBe("");
    expect(select).toContain('value="dark"');
    expect(select).toContain('value="light"');
    // Same section as the QR switch: after the section heading, before Sign-in.
    const at = html.indexOf('id="event-display-theme"');
    expect(at).toBeGreaterThan(html.indexOf("Projector board"));
    expect(at).toBeGreaterThan(html.indexOf('id="event-display-qr"'));
    expect(at).toBeLessThan(html.indexOf("Sign-in"));
  });

  it("selects dark when the setting is dark", () => {
    const select = themeSelect(renderToStaticMarkup(<AdminEventTab {...props(settings)} />));
    expect(select).toMatch(/<option[^>]*value="dark"[^>]*selected/);
    expect(select).not.toMatch(/<option[^>]*value="light"[^>]*selected/);
  });

  it("selects light once an organizer chose it", () => {
    const select = themeSelect(renderToStaticMarkup(<AdminEventTab {...props({ ...settings, displayTheme: "light" })} />));
    expect(select).toMatch(/<option[^>]*value="light"[^>]*selected/);
    expect(select).not.toMatch(/<option[^>]*value="dark"[^>]*selected/);
  });

  // The select's onChange is `applyField("displayTheme", displayThemePatch(next), …)`;
  // no DOM here (CONTRIBUTING: no testing-library), so the decision it makes
  // is the pure function, tested directly: every offered option sends exactly
  // its own value under the displayTheme key.
  it("dispatches each offered option as a displayTheme patch", () => {
    expect(DISPLAY_THEME_OPTIONS.map((o) => o.value)).toEqual(["dark", "light"]);
    for (const o of DISPLAY_THEME_OPTIONS) {
      expect(displayThemePatch(o.value)).toEqual({ displayTheme: o.value });
    }
  });
});

describe("AdminEventTab — master reset copy", () => {
  // The reset watermark skips every score comment from before the reset, and
  // the scorer refuses them (ADR 67): ingested scores do not come back on the
  // unfreeze. Only a PR scored again after the reset counts.
  it("says pre-reset PR scores stay gone and only a re-scored PR counts", () => {
    const html = renderToStaticMarkup(<AdminEventTab {...props(settings)} />);
    expect(html).toMatch(/scored again after the reset/i);
    expect(html).not.toMatch(/come back when you unfreeze/i);
  });
});

describe("AdminEventTab — delete all accounts", () => {
  it("offers the control beside the master reset", () => {
    const html = renderToStaticMarkup(<AdminEventTab {...props(settings)} />);
    expect(html).toContain("Delete all accounts…");
    expect(html).toContain("Reset event data…");
  });
});
