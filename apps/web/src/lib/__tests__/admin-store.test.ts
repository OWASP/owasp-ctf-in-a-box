import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  upstashEval: vi.fn<(s: string, k: string[], a: (string | number)[]) => Promise<unknown>>(),
  upstashPipeline: vi.fn<(c: (string | number)[][]) => Promise<{ result?: unknown; error?: string }[]>>(),
  beginScoreLowering: vi.fn(),
  endScoreLowering: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/upstash", () => ({ upstashEval: mocks.upstashEval, upstashPipeline: mocks.upstashPipeline }));
// #553: a settings write can LOWER a contestant's folded score (a module
// switched off takes its points out of the fold); the store brackets the
// write with the leaf's begin/end (shared in-progress marker + revision bump).
vi.mock("@/lib/leaderboard/fold-cache", () => ({
  beginScoreLowering: mocks.beginScoreLowering,
  endScoreLowering: mocks.endScoreLowering,
}));

import {
  AdminValidationError,
  effectivePaused,
  effectiveRegistrationOpen,
  getAdminSettings,
  getSyncStatus,
  outsideWindow,
  updateAdminSettings,
  type AdminSettings,
  writeAdminAudit,
} from "@/lib/admin-store";
import { TEAM_MAX_MEMBERS_MAX } from "@/lib/team-limits";
import { SECURE_DEV_TARGETS_MESSAGE } from "@/lib/secure-dev-targets";
import { ALICE, actor } from "./audit-actor";

beforeEach(() => {
  mocks.upstashEval.mockReset();
  mocks.upstashPipeline.mockReset();
  mocks.beginScoreLowering.mockReset();
  mocks.endScoreLowering.mockReset();
});

// #553 review: `withModuleContributions` folds only the ENABLED modules'
// points, so switching a module off lowers every contestant's gross. Any
// settings write that reaches Redis is bracketed (cheap: admin-only, rare);
// a patch refused before Redis writes nothing and opens nothing.
describe("updateAdminSettings brackets the write as score-lowering (#553)", () => {
  it("opens the bracket before the write and closes it after it lands", async () => {
    mocks.upstashEval.mockResolvedValue(["updatedBy", "alice", "updatedAt", "2026-08-14T00:00:00Z"]);
    await updateAdminSettings({ enabledModules: ["quiz"] }, actor("alice"));
    expect(mocks.beginScoreLowering).toHaveBeenCalledTimes(1);
    expect(mocks.endScoreLowering).toHaveBeenCalledTimes(1);
    const write = mocks.upstashEval.mock.invocationCallOrder[0];
    expect(mocks.beginScoreLowering.mock.invocationCallOrder[0]).toBeLessThan(write);
    expect(mocks.endScoreLowering.mock.invocationCallOrder[0]).toBeGreaterThan(write);
  });

  it("opens nothing on a patch refused before Redis", async () => {
    await expect(updateAdminSettings({ hintCost: -1 }, actor("alice"))).rejects.toBeInstanceOf(AdminValidationError);
    expect(mocks.beginScoreLowering).not.toHaveBeenCalled();
    expect(mocks.endScoreLowering).not.toHaveBeenCalled();
  });

  it("closes the bracket after any attempt that reached Redis — even one the script refused, or one that threw", async () => {
    // Once the eval was sent, the transport cannot tell "refused, wrote
    // nothing" from "wrote, then the reply was lost"; an extra fold is
    // harmless, a missed one is a hint bought on points that no longer count.
    mocks.upstashEval.mockResolvedValueOnce(["__window_refused__", "2026-08-14T10:00:00Z", "2026-08-14T09:00:00Z"]);
    await expect(updateAdminSettings({ enabledModules: ["quiz"] }, actor("alice"))).rejects.toBeInstanceOf(AdminValidationError);
    expect(mocks.endScoreLowering).toHaveBeenCalledTimes(1);
    mocks.upstashEval.mockRejectedValueOnce(new Error("down"));
    await expect(updateAdminSettings({ enabledModules: ["quiz"] }, actor("alice"))).rejects.toThrow("down");
    expect(mocks.endScoreLowering).toHaveBeenCalledTimes(2);
  });

  it("ABORTS before the write when the bracket cannot be opened — fail closed", async () => {
    mocks.beginScoreLowering.mockRejectedValue(new Error("upstash down"));
    await expect(updateAdminSettings({ enabledModules: ["quiz"] }, actor("alice"))).rejects.toThrow("upstash down");
    expect(mocks.upstashEval).not.toHaveBeenCalled();
    expect(mocks.endScoreLowering).not.toHaveBeenCalled();
  });
});

describe("getAdminSettings", () => {
  it("fills defaults for an empty hash", async () => {
    mocks.upstashPipeline.mockResolvedValue([{ result: [] }]);
    expect(await getAdminSettings()).toEqual({
      paused: false, hintsEnabled: null, hintCost: null, teamRegistrationOpen: true, displayQr: true,
      signInProviders: { github: true },
      hintsMinSolves: null, hintsUnlockAfterMin: null,
      quizMaxAttempts: null, quizRetryAfterMin: null, classicCooldownSec: null, teamMaxMembers: null, scoreCooldownMin: null,
      scoringStartsAt: null, scoringEndsAt: null, registrationStartsAt: null, registrationEndsAt: null,
      updatedBy: null, updatedAt: null, moduleOverrides: {},
  enabledModuleIds: null, eventIdentity: {}, secureDevTargets: null, sponsorLogoSize: null, displayTheme: "dark",
    });
  });

  it("throws on a resolved per-command error instead of decoding it as defaults", async () => {
    // upstashPipeline resolves with { error } for a command-level failure —
    // it only rejects on transport trouble. Decoding the missing result as an
    // empty hash would silently serve default settings (not paused, baked
    // caps) with no log, bypassing every caller's documented fail direction.
    // Throwing makes a command error behave exactly like the transport error
    // each caller already handles.
    mocks.upstashPipeline.mockResolvedValue([{ error: "NOAUTH Authentication required." }]);
    await expect(getAdminSettings()).rejects.toThrow("NOAUTH");
  });

  // Runtime module enablement (issue #175). Stored as a comma-separated id
  // list; the decoder is what stands between a stale or hand-edited field and
  // an event that serves nothing.
  it("decodes a stored module set", async () => {
    mocks.upstashPipeline.mockResolvedValue([{ result: ["enabledModules", "quiz,classic"] }]);
    expect((await getAdminSettings()).enabledModuleIds).toEqual(["quiz", "classic"]);
  });

  it("drops ids the registry does not know, keeping the rest", async () => {
    // A module removed from the registry must not be able to re-enable itself
    // out of stale state — it has no route, no nav entry and no tab, so
    // honouring it would enable something that cannot render.
    mocks.upstashPipeline.mockResolvedValue([{ result: ["enabledModules", "quiz,not-a-module"] }]);
    expect((await getAdminSettings()).enabledModuleIds).toEqual(["quiz"]);
  });

  it("reads a set that filters down to nothing as NO OVERRIDE, not as nothing-enabled", async () => {
    // The fail-open rule, at the decoder. A field naming only unknown ids has
    // to mean "I can't use this, use the baked set" — decoding it to an empty
    // array would hand the resolver a legitimate-looking "enable nothing" and
    // 404 the whole event off one stale string.
    mocks.upstashPipeline.mockResolvedValue([{ result: ["enabledModules", "not-a-module,also-not"] }]);
    expect((await getAdminSettings()).enabledModuleIds).toBeNull();
  });

  it("tolerates whitespace and duplicates", async () => {
    mocks.upstashPipeline.mockResolvedValue([{ result: ["enabledModules", " quiz , quiz,  classic "] }]);
    expect((await getAdminSettings()).enabledModuleIds).toEqual(["quiz", "classic"]);
  });

  it("reads an empty string as an EXPLICITLY empty set, not as no override", async () => {
    mocks.upstashPipeline.mockResolvedValue([{ result: ["enabledModules", ""] }]);
    const s = await getAdminSettings();
    expect(s.enabledModuleIds).toEqual([]);
  });
  it("reads an absent field as null — nothing stored, the default applies", async () => {
    mocks.upstashPipeline.mockResolvedValue([{ result: [] }]);
    const s = await getAdminSettings();
    expect(s.enabledModuleIds).toBeNull();
  });

  it("decodes a populated hash, treating overrides as present", async () => {
    mocks.upstashPipeline.mockResolvedValue([{
      result: ["paused", "1", "hintsEnabled", "0", "hintCost", "25", "updatedBy", "alice", "updatedAt", "2026-08-14T00:00:00Z"],
    }]);
    expect(await getAdminSettings()).toEqual({
      paused: true, hintsEnabled: false, hintCost: 25, teamRegistrationOpen: true, displayQr: true,
      signInProviders: { github: true },
      hintsMinSolves: null, hintsUnlockAfterMin: null,
      quizMaxAttempts: null, quizRetryAfterMin: null, classicCooldownSec: null, teamMaxMembers: null, scoreCooldownMin: null,
      scoringStartsAt: null, scoringEndsAt: null, registrationStartsAt: null, registrationEndsAt: null,
      updatedBy: "alice", updatedAt: "2026-08-14T00:00:00Z", moduleOverrides: {},
      // Absent from the hash => null => "no override, use the baked set".
      enabledModuleIds: null,
      eventIdentity: {},
      secureDevTargets: null,
      sponsorLogoSize: null, displayTheme: "dark",
    });
  });

  // #592: the projector board's QR code is ON unless an organizer turns it
  // off, so absent means on and only "0" is stored.
  it("decodes displayQr as on when absent and off for a stored \"0\"", async () => {
    mocks.upstashPipeline.mockResolvedValue([{ result: [] }]);
    expect((await getAdminSettings()).displayQr).toBe(true);
    mocks.upstashPipeline.mockResolvedValue([{ result: ["displayQr", "0"] }]);
    expect((await getAdminSettings()).displayQr).toBe(false);
  });

  it("decodes signInProviders: GitHub on when absent, a stored \"0\" is off", async () => {
    mocks.upstashPipeline.mockResolvedValue([{ result: [] }]);
    expect((await getAdminSettings()).signInProviders).toEqual({ github: true });
    mocks.upstashPipeline.mockResolvedValue([{ result: ["signInGithub", "0"] }]);
    expect((await getAdminSettings()).signInProviders).toEqual({ github: false });
  });

  // A box that ran a build with Google and Discord sign-in may hold their
  // switch fields. They read without error, change nothing, and cannot be
  // written.
  it("ignores stale signInGoogle and signInDiscord fields in the settings hash", async () => {
    mocks.upstashPipeline.mockResolvedValue([{ result: ["signInGoogle", "0", "signInDiscord", "1", "signInGithub", "0"] }]);
    expect((await getAdminSettings()).signInProviders).toEqual({ github: false });
    mocks.upstashPipeline.mockResolvedValue([{ result: ["signInGoogle", "0", "signInDiscord", "0"] }]);
    expect((await getAdminSettings()).signInProviders).toEqual({ github: true });
    for (const field of ["signInGoogle", "signInDiscord"]) {
      await expect(updateAdminSettings({ [field]: false } as never, actor("alice"))).rejects.toMatchObject({
        name: "AdminValidationError", field, message: `unknown setting: ${field}`,
      });
    }
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });

  it("decodes a stored \"0\" for teamRegistrationOpen as closed", async () => {
    mocks.upstashPipeline.mockResolvedValue([{ result: ["teamRegistrationOpen", "0"] }]);
    expect((await getAdminSettings()).teamRegistrationOpen).toBe(false);
  });

  // Secure-development targets (issue #386, PR 2) — decoded through
  // normalizeSecureDevTargets, same contract as its own unit tests: known ids
  // only, deduplicated, in catalogue order; anything that survives to nothing
  // decodes to null ("no override, use the default"), same reading as
  // enabledModuleIds' unknown-only case above.
  it("decodes a stored secureDevTargets list, reordered to catalogue order", async () => {
    mocks.upstashPipeline.mockResolvedValue([{ result: ["secureDevTargets", '["vampi","dvwa"]'] }]);
    expect((await getAdminSettings()).secureDevTargets).toEqual(["dvwa", "vampi"]);
  });

  it("decodes an empty stored secureDevTargets list as null — no override, use the default", async () => {
    mocks.upstashPipeline.mockResolvedValue([{ result: ["secureDevTargets", "[]"] }]);
    expect((await getAdminSettings()).secureDevTargets).toBeNull();
  });

  it("decodes garbage secureDevTargets as null rather than throwing", async () => {
    mocks.upstashPipeline.mockResolvedValue([{ result: ["secureDevTargets", "not-json"] }]);
    expect((await getAdminSettings()).secureDevTargets).toBeNull();
  });
});

describe("updateAdminSettings validation", () => {
  it("rejects a negative hint cost before touching Redis", async () => {
    await expect(updateAdminSettings({ hintCost: -1 }, actor("alice"))).rejects.toBeInstanceOf(AdminValidationError);
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });

  it("rejects an out-of-bound hint cost", async () => {
    await expect(updateAdminSettings({ hintCost: 999999 }, actor("alice"))).rejects.toBeInstanceOf(AdminValidationError);
  });

  // Runtime module enablement (issue #386). Every module but
  // secure-development toggles freely, including down to an explicit empty
  // set; secure-development is the one id gated on SCORE_IMAGE, since it
  // needs the scorer and sync containers that only exist when one is set.
  describe("enabledModules", () => {
    afterEach(() => {
      delete process.env.SCORE_IMAGE;
    });

    it("accepts adding a module the baked config never mentioned", async () => {
      process.env.SCORE_IMAGE = "ghcr.io/x/score:latest";
      mocks.upstashEval.mockResolvedValue([]);
      await updateAdminSettings({ enabledModules: ["secure-development", "quiz"] }, actor("alice"));
      const args = mocks.upstashEval.mock.calls[0][2];
      expect(args).toContain("secure-development,quiz");
    });

    it("accepts an empty set — an organizer may switch every board off", async () => {
      mocks.upstashEval.mockResolvedValue(["updatedBy", "alice", "updatedAt", "2026-08-14T00:00:00Z", "enabledModules", ""]);
      const s = await updateAdminSettings({ enabledModules: [] }, actor("alice"));
      const [, , args] = mocks.upstashEval.mock.calls[0];
      const strArgs = args.map(String);
      const idx = strArgs.indexOf("enabledModules");
      expect(strArgs[idx + 1]).toBe(""); // stored as "", which decodes to []
      expect(s.enabledModuleIds).toEqual([]);
    });

    it("accepts disabling secure-development", async () => {
      mocks.upstashEval.mockResolvedValue(["updatedBy", "alice", "updatedAt", "2026-08-14T00:00:00Z"]);
      await expect(updateAdminSettings({ enabledModules: ["quiz"] }, actor("alice"))).resolves.toBeDefined();
    });

    it("accepts enabling secure-development when a scorer image exists", async () => {
      process.env.SCORE_IMAGE = "ghcr.io/x/score:latest";
      mocks.upstashEval.mockResolvedValue(["updatedBy", "alice", "updatedAt", "2026-08-14T00:00:00Z"]);
      await expect(
        updateAdminSettings({ enabledModules: ["secure-development", "quiz"] }, actor("alice")),
      ).resolves.toBeDefined();
    });

    it("refuses enabling secure-development when it is not already stored and there is no scorer image", async () => {
      delete process.env.SCORE_IMAGE;
      mocks.upstashPipeline.mockResolvedValue([{ result: ["enabledModules", "quiz"] }]);
      await expect(
        updateAdminSettings({ enabledModules: ["secure-development"] }, actor("alice")),
      ).rejects.toBeInstanceOf(AdminValidationError);
      expect(mocks.upstashEval).not.toHaveBeenCalled();
    });

    it("refuses enabling secure-development when the current-settings read itself fails (fail closed)", async () => {
      delete process.env.SCORE_IMAGE;
      mocks.upstashPipeline.mockResolvedValue([{ error: "NOAUTH Authentication required." }]);
      await expect(
        updateAdminSettings({ enabledModules: ["secure-development"] }, actor("alice")),
      ).rejects.toBeInstanceOf(AdminValidationError);
      expect(mocks.upstashEval).not.toHaveBeenCalled();
    });

    // CodeRabbit round 1, finding B (ruling): secure-development is NEVER
    // WRITTEN when unavailable, carried-forward or not. A deployment can
    // already have it STORED (from when it had a scorer image) even after
    // SCORE_IMAGE is removed; refusing the whole write would deadlock the
    // Modules section the same way an unconditional refusal always did — so
    // this does not refuse, it STRIPS the id from what actually gets
    // written. The stale-read race this closes: a concurrent SD-disable
    // landing between the read below and this write can at worst turn a
    // strip into a refusal (next time), never re-store secure-development as
    // live — stripping never depends on the read succeeding, it only ever
    // removes the id.
    it("strips a stored secure-development from what is written when there is no scorer image today", async () => {
      delete process.env.SCORE_IMAGE;
      mocks.upstashPipeline.mockResolvedValue([{ result: ["enabledModules", "secure-development,classic"] }]);
      mocks.upstashEval.mockResolvedValue([
        "updatedBy", "alice", "updatedAt", "2026-08-14T00:00:00Z", "enabledModules", "quiz",
      ]);
      await expect(
        updateAdminSettings({ enabledModules: ["secure-development", "quiz"] }, actor("alice")),
      ).resolves.toBeDefined();
      const [, , args] = mocks.upstashEval.mock.calls[0];
      const strArgs = args.map(String);
      const idx = strArgs.indexOf("enabledModules");
      expect(strArgs[idx + 1]).toBe("quiz");
      expect(args).not.toContain("secure-development,quiz");
    });

    it("refuses an unknown module id rather than storing it", async () => {
      await expect(
        updateAdminSettings({ enabledModules: ["secure-development", "not-a-module"] as never }, actor("alice")),
      ).rejects.toBeInstanceOf(AdminValidationError);
      expect(mocks.upstashEval).not.toHaveBeenCalled();
    });

    it("refuses a non-array", async () => {
      await expect(
        updateAdminSettings({ enabledModules: "quiz" as never }, actor("alice")),
      ).rejects.toBeInstanceOf(AdminValidationError);
    });

    it("dedupes before storing", async () => {
      process.env.SCORE_IMAGE = "ghcr.io/x/score:latest";
      mocks.upstashEval.mockResolvedValue([]);
      await updateAdminSettings({ enabledModules: ["secure-development", "quiz", "quiz"] }, actor("alice"));
      expect(mocks.upstashEval.mock.calls[0][2]).toContain("secure-development,quiz");
    });

    it("never deletes a module's data — the patch writes one field", async () => {
      // The toggle is a switch, not a delete: re-enabling must restore the
      // same board. Nothing in this path may touch ctf:quiz:* or ctf:classic:*.
      process.env.SCORE_IMAGE = "ghcr.io/x/score:latest";
      mocks.upstashEval.mockResolvedValue([]);
      await updateAdminSettings({ enabledModules: ["secure-development"] }, actor("alice"));
      const [script, keys] = mocks.upstashEval.mock.calls[0];
      expect(keys.every((k) => k.startsWith("ctf:admin:"))).toBe(true);
      expect(script).not.toMatch(/quiz|classic/i);
    });
  });

  it("rejects an unknown patch key", async () => {
    await expect(updateAdminSettings({ bogus: true } as never, actor("alice"))).rejects.toBeInstanceOf(AdminValidationError);
  });

  it("rejects an empty patch", async () => {
    await expect(updateAdminSettings({}, actor("alice"))).rejects.toBeInstanceOf(AdminValidationError);
  });
});

describe("updateAdminSettings write", () => {
  it("passes only the changed fields, the actor, and a timestamp into one eval", async () => {
    mocks.upstashEval.mockResolvedValue(["paused", "1", "updatedBy", "alice", "updatedAt", "2026-08-14T00:00:00Z"]);
    const out = await updateAdminSettings({ paused: true }, actor("alice"));
    expect(mocks.upstashEval).toHaveBeenCalledOnce();
    const [, keys, args] = mocks.upstashEval.mock.calls[0];
    expect(keys).toEqual(["ctf:admin:settings", "ctf:admin:audit", "ctf:admin:pauses"]);
    // args carry the actor's name (updatedBy), the cap, an audit JSON line,
    // and the paused field
    expect(args).toContain("alice");
    const line = JSON.parse(String(args.find((a) => String(a).includes('"changed"')))) as Record<string, unknown>;
    expect(line).toMatchObject({ by: ALICE.id, name: "alice" });
    expect(args.some((a) => String(a).includes('"paused":true'))).toBe(true);
    expect(out.paused).toBe(true);
  });

  // The pause log lives in the same script as the flag, so a freeze can never
  // be recorded without its start or lifted without its interval. What the
  // script DOES is pinned against a real Redis (admin-store.upstash.test.ts);
  // this pins that the write path hands it the log's key and logic.
  it("keeps the pause log in the same eval as the flag", async () => {
    mocks.upstashEval.mockResolvedValue(["updatedBy", "alice", "updatedAt", "2026-08-14T00:00:00Z"]);
    await updateAdminSettings({ paused: false }, actor("alice"));
    const [script, keys] = mocks.upstashEval.mock.calls[0];
    expect(keys[2]).toBe("ctf:admin:pauses");
    expect(String(script)).toContain("'pausedSince'");
    expect(String(script)).toMatch(/redis\.call\('LPUSH', KEYS\[3\], cjson\.encode/);
    expect(String(script)).toMatch(/redis\.call\('LTRIM', KEYS\[3\], 0, 199\)/);
  });

  it("clears paused via HDEL instead of writing the string \"0\" when unpausing", async () => {
    // paused is a two-state field (\"1\" or absent) — false must mean absent,
    // not the string "0", so the sync poller and scorer's presence checks
    // don't misread an un-pause as still-paused.
    mocks.upstashEval.mockResolvedValue(["updatedBy", "alice", "updatedAt", "2026-08-14T00:00:00Z"]);
    const out = await updateAdminSettings({ paused: false }, actor("alice"));
    expect(mocks.upstashEval).toHaveBeenCalledOnce();
    const [script, , args] = mocks.upstashEval.mock.calls[0];

    // updatedBy/updatedAt and the audit line are still written — unpausing is
    // a real audited change.
    expect(args).toContain("alice");
    expect(args.some((a) => String(a).includes('"paused":false'))).toBe(true);

    // "paused" must appear only as a field slated for deletion, never as an
    // HSET pair with value "0" or "1".
    const strArgs = args.map(String);
    const pausedIdx = strArgs.indexOf("paused");
    expect(pausedIdx).toBeGreaterThan(-1);
    expect(strArgs[pausedIdx + 1]).not.toBe("0");
    expect(strArgs[pausedIdx + 1]).not.toBe("1");

    // The script itself must HDEL, not just HSET, the settings hash.
    expect(String(script)).toContain("HDEL");

    expect(out.paused).toBe(false);
  });

  it("closing teamRegistrationOpen writes \"0\" (HSET), never HDEL", async () => {
    mocks.upstashEval.mockResolvedValue([
      "teamRegistrationOpen", "0", "updatedBy", "alice", "updatedAt", "2026-08-14T00:00:00Z",
    ]);
    const out = await updateAdminSettings({ teamRegistrationOpen: false }, actor("alice"));
    const [, , args] = mocks.upstashEval.mock.calls[0];
    const strArgs = args.map(String);
    const idx = strArgs.indexOf("teamRegistrationOpen");
    expect(idx).toBeGreaterThan(-1);
    expect(strArgs[idx + 1]).toBe("0"); // written as an HSET pair, value "0"
    // numDels (args[4]) is 0 — nothing is HDEL'd when closing.
    expect(strArgs[4]).toBe("0");
    expect(out.teamRegistrationOpen).toBe(false);
  });

  it("turning displayQr off writes \"0\", and on HDELs it (#592)", async () => {
    mocks.upstashEval.mockResolvedValue(["displayQr", "0", "updatedBy", "alice", "updatedAt", "2026-08-14T00:00:00Z"]);
    expect((await updateAdminSettings({ displayQr: false }, actor("alice"))).displayQr).toBe(false);
    let args = mocks.upstashEval.mock.calls[0][2].map(String);
    expect(args[args.indexOf("displayQr") + 1]).toBe("0");
    expect(args[4]).toBe("0");

    mocks.upstashEval.mockClear();
    mocks.upstashEval.mockResolvedValue(["updatedBy", "alice", "updatedAt", "2026-08-14T00:00:00Z"]);
    expect((await updateAdminSettings({ displayQr: true }, actor("alice"))).displayQr).toBe(true);
    args = mocks.upstashEval.mock.calls[0][2].map(String);
    expect(args[4]).toBe("1");
    expect(args[5]).toBe("displayQr");
  });

  it("turning the GitHub sign-in switch off writes \"0\", and on HDELs it", async () => {
    mocks.upstashEval.mockResolvedValue(["signInGithub", "0", "updatedBy", "alice", "updatedAt", "2026-08-14T00:00:00Z"]);
    expect((await updateAdminSettings({ signInGithub: false }, actor("alice"))).signInProviders.github).toBe(false);
    let args = mocks.upstashEval.mock.calls[0][2].map(String);
    expect(args[args.indexOf("signInGithub") + 1]).toBe("0");
    expect(args[4]).toBe("0");

    mocks.upstashEval.mockClear();
    mocks.upstashEval.mockResolvedValue(["updatedBy", "alice", "updatedAt", "2026-08-14T00:00:00Z"]);
    expect((await updateAdminSettings({ signInGithub: true }, actor("alice"))).signInProviders.github).toBe(true);
    args = mocks.upstashEval.mock.calls[0][2].map(String);
    expect(args[4]).toBe("1");
    expect(args[5]).toBe("signInGithub");
  });

  it("rejects a non-boolean sign-in switch", async () => {
    await expect(updateAdminSettings({ signInGithub: "yes" } as never, actor("alice"))).rejects.toMatchObject({
      name: "AdminValidationError", field: "signInGithub",
    });
  });

  it("rejects a non-boolean displayQr", async () => {
    await expect(updateAdminSettings({ displayQr: "yes" } as never, actor("alice"))).rejects.toThrow(/displayQr must be a boolean/);
  });

  it("opening teamRegistrationOpen HDELs the field instead of writing \"1\"", async () => {
    mocks.upstashEval.mockResolvedValue(["updatedBy", "alice", "updatedAt", "2026-08-14T00:00:00Z"]);
    const out = await updateAdminSettings({ teamRegistrationOpen: true }, actor("alice"));
    const [, , args] = mocks.upstashEval.mock.calls[0];
    const strArgs = args.map(String);
    // numDels is 1 and the sole del target is teamRegistrationOpen.
    expect(strArgs[4]).toBe("1");
    expect(strArgs[5]).toBe("teamRegistrationOpen");
    // It never appears as an HSET pair with "1"/"0".
    const idx = strArgs.indexOf("teamRegistrationOpen");
    expect(strArgs[idx + 1]).not.toBe("1");
    expect(strArgs[idx + 1]).not.toBe("0");
    expect(out.teamRegistrationOpen).toBe(true);
  });

  it("rejects a non-boolean teamRegistrationOpen", async () => {
    await expect(
      updateAdminSettings({ teamRegistrationOpen: "nope" as never }, actor("alice")),
    ).rejects.toBeInstanceOf(AdminValidationError);
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });
});

describe("classicCooldownSec", () => {
  it("stores a valid classic cooldown and rejects an out-of-range one", async () => {
    mocks.upstashEval.mockResolvedValue([
      "classicCooldownSec", "15", "updatedBy", "alice", "updatedAt", "2026-08-14T00:00:00Z",
    ]);
    await updateAdminSettings({ classicCooldownSec: 15 }, actor("alice"));
    const [, , args] = mocks.upstashEval.mock.calls[0];
    const strArgs = args.map(String);
    // Positional ARGV layout: the field name must be immediately followed by
    // its value in the HSET half of argv, not merely present somewhere (which
    // would also be true if it landed in the HDEL half).
    const idx = strArgs.indexOf("classicCooldownSec");
    expect(idx).toBeGreaterThan(-1);
    expect(strArgs[idx + 1]).toBe("15");

    await expect(updateAdminSettings({ classicCooldownSec: 4000 }, actor("alice"))).rejects.toThrow(
      /classicCooldownSec must be an integer in \[0, 3600\]/,
    );
    await expect(updateAdminSettings({ classicCooldownSec: 1.5 }, actor("alice"))).rejects.toThrow(
      AdminValidationError,
    );
    await expect(updateAdminSettings({ classicCooldownSec: "nope" as never }, actor("alice"))).rejects.toThrow(
      AdminValidationError,
    );
  });
});

describe("getSyncStatus", () => {
  // #499: an error reply used to read as "the poller has never written",
  // which /admin and /health/deep show as no heartbeat at all.
  it("throws on an error reply instead of reading as no heartbeat", async () => {
    mocks.upstashPipeline.mockResolvedValue([{ error: "NOAUTH" }]);
    await expect(getSyncStatus()).rejects.toThrow(/NOAUTH/);
  });

  it("returns null when the poller has never written", async () => {
    mocks.upstashPipeline.mockResolvedValue([{ result: [] }]);
    expect(await getSyncStatus()).toBeNull();
  });

  it("decodes a heartbeat", async () => {
    mocks.upstashPipeline.mockResolvedValue([{
      result: [
        "lastPollAt", "2026-08-14T00:00:00Z", "ingested", "12", "dropped", "2",
        "lastDrop", "submit DVWA#7: rejected (4xx), dropped", "reposPolled", "3", "paused", "0",
      ],
    }]);
    expect(await getSyncStatus()).toEqual({
      lastPollAt: "2026-08-14T00:00:00Z", lastError: null, ingested: 12, dropped: 2,
      lastDrop: "submit DVWA#7: rejected (4xx), dropped", reposPolled: 3, paused: false,
    });
  });

  // The hash a PRE-upgrade poller left behind, read by a post-upgrade app —
  // the state of every already-running event the moment this ships. The drop
  // fields are simply absent, and absent must decode as "none", not NaN.
  it("decodes a heartbeat written before the drop counters existed", async () => {
    mocks.upstashPipeline.mockResolvedValue([{
      result: ["lastPollAt", "2026-08-14T00:00:00Z", "ingested", "12", "reposPolled", "3", "paused", "0"],
    }]);
    expect(await getSyncStatus()).toEqual({
      lastPollAt: "2026-08-14T00:00:00Z", lastError: null, ingested: 12,
      dropped: 0, lastDrop: null, reposPolled: 3, paused: false,
    });
  });
});

describe("scheduled windows", () => {
  const base: AdminSettings = {
    paused: false, hintsEnabled: null, hintCost: null, teamRegistrationOpen: true, displayQr: true,
      signInProviders: { github: true },
    hintsMinSolves: null, hintsUnlockAfterMin: null,
    quizMaxAttempts: null, quizRetryAfterMin: null, classicCooldownSec: null, teamMaxMembers: null, scoreCooldownMin: null,
    scoringStartsAt: null, scoringEndsAt: null, registrationStartsAt: null, registrationEndsAt: null,
    updatedBy: null, updatedAt: null, moduleOverrides: {}, enabledModuleIds: null,
    eventIdentity: {}, secureDevTargets: null, sponsorLogoSize: null, displayTheme: "dark",
  };
  const T = (iso: string) => Date.parse(iso);

  it("outsideWindow: before start, after end, inside, unbounded", () => {
    const s = "2026-01-01T00:00:00Z", e = "2026-01-02T00:00:00Z";
    expect(outsideWindow(T("2025-12-31T23:59:00Z"), s, e)).toBe(true);  // before start
    expect(outsideWindow(T("2026-01-02T00:01:00Z"), s, e)).toBe(true);  // after end
    expect(outsideWindow(T("2026-01-01T12:00:00Z"), s, e)).toBe(false); // inside
    expect(outsideWindow(T("2026-01-01T12:00:00Z"), null, null)).toBe(false); // no bounds
    expect(outsideWindow(T("2026-01-01T12:00:00Z"), "not-a-date", "also-bad")).toBe(false); // ignored
  });

  it("effectivePaused: manual OR outside the scoring window", () => {
    const now = T("2026-01-01T12:00:00Z");
    expect(effectivePaused({ ...base, paused: true }, now)).toBe(true); // manual wins
    expect(effectivePaused({ ...base, scoringStartsAt: "2026-01-02T00:00:00Z" }, now)).toBe(true); // before start
    expect(effectivePaused({ ...base, scoringEndsAt: "2026-01-01T00:00:00Z" }, now)).toBe(true);   // after end
    expect(effectivePaused({ ...base, scoringStartsAt: "2026-01-01T00:00:00Z", scoringEndsAt: "2026-01-02T00:00:00Z" }, now)).toBe(false); // inside
  });

  // #464: every event needs an official launch — no scoring start means not
  // launched, so scoring is closed even with no manual pause and no end.
  it("effectivePaused: no scoring start means not launched (#464)", () => {
    const now = T("2026-01-01T12:00:00Z");
    expect(effectivePaused({ ...base, paused: false, scoringStartsAt: null, scoringEndsAt: null }, now)).toBe(true);
    expect(effectivePaused({ ...base, paused: false, scoringStartsAt: "not-a-date", scoringEndsAt: null }, now)).toBe(true);
    expect(effectivePaused({ ...base, paused: false, scoringStartsAt: "2026-01-01T00:00:00Z", scoringEndsAt: null }, now)).toBe(false);
  });

  it("effectiveRegistrationOpen: an unlaunched event keeps registration open (window unbounded)", () => {
    const now = T("2026-01-01T12:00:00Z");
    expect(effectiveRegistrationOpen({ ...base, teamRegistrationOpen: true, displayQr: true, scoringStartsAt: null, registrationStartsAt: null, registrationEndsAt: null }, now)).toBe(true);
  });

  it("effectiveRegistrationOpen: manual AND inside the registration window", () => {
    const now = T("2026-01-01T12:00:00Z");
    expect(effectiveRegistrationOpen({ ...base, teamRegistrationOpen: false }, now)).toBe(false); // manual close wins
    expect(effectiveRegistrationOpen({ ...base, registrationEndsAt: "2026-01-01T00:00:00Z" }, now)).toBe(false); // after end
    expect(effectiveRegistrationOpen({ ...base, registrationStartsAt: "2026-01-01T00:00:00Z", registrationEndsAt: "2026-01-02T00:00:00Z" }, now)).toBe(true); // inside
  });

  it("updateAdminSettings: valid ISO is stored normalised (HSET); null clears (HDEL)", async () => {
    mocks.upstashEval.mockResolvedValue(["scoringStartsAt", "2026-01-01T00:00:00.000Z", "updatedBy", "a", "updatedAt", "x"]);
    // A start alone reads the stored end, to check the window can open (#464).
    mocks.upstashPipeline.mockResolvedValue([{ result: [] }]);
    await updateAdminSettings({ scoringStartsAt: "2026-01-01T00:00:00Z" }, actor("a"));
    let [, , args] = mocks.upstashEval.mock.calls[0];
    let strArgs = args.map(String);
    const idx = strArgs.indexOf("scoringStartsAt");
    expect(idx).toBeGreaterThan(-1);
    expect(strArgs[idx + 1]).toBe("2026-01-01T00:00:00.000Z"); // normalised ISO

    mocks.upstashEval.mockClear();
    mocks.upstashEval.mockResolvedValue(["updatedBy", "a", "updatedAt", "x"]);
    await updateAdminSettings({ scoringEndsAt: null }, actor("a"));
    [, , args] = mocks.upstashEval.mock.calls[0];
    strArgs = args.map(String);
    expect(strArgs[4]).toBe("1"); // numDels = 1
    expect(strArgs.slice(5, 6)).toContain("scoringEndsAt"); // the del target
  });

  // #464 Launch now: "now" is resolved on the SERVER's clock, so an
  // organizer's skewed laptop clock can never "launch" into the future.
  it("updateAdminSettings: scoringStartsAt \"now\" stores the server's current instant", async () => {
    mocks.upstashEval.mockResolvedValue(["updatedBy", "a", "updatedAt", "x"]);
    mocks.upstashPipeline.mockResolvedValue([{ result: [] }]);
    const before = Date.now();
    await updateAdminSettings({ scoringStartsAt: "now" }, actor("a"));
    const after = Date.now();
    const strArgs = mocks.upstashEval.mock.calls[0][2].map(String);
    const stored = Date.parse(strArgs[strArgs.indexOf("scoringStartsAt") + 1]);
    expect(stored).toBeGreaterThanOrEqual(before);
    expect(stored).toBeLessThanOrEqual(after);
  });

  // CodeRabbit #469: Launch now under a Scoring closes already in the past
  // wrote a start and reported success while the window stayed shut.
  // The window check runs inside UPDATE_SCRIPT (atomic with the write; its
  // behaviour is in admin-store.upstash.test.ts). Here: how a refusal reads.
  it("updateAdminSettings: maps the script's window refusal to a validation error naming both bounds", async () => {
    mocks.upstashEval.mockResolvedValue(["__window_refused__", "2030-06-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z"]);
    const err = await updateAdminSettings({ scoringStartsAt: "now" }, actor("a")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AdminValidationError);
    expect(String((err as Error).message)).toMatch(/Scoring closes \(2000-01-01T00:00:00.000Z\) is at or before Scoring opens/);
  });

  // Both bounds in one patch need no stored value: refused before the script.
  it("updateAdminSettings: refuses a patch whose own Scoring closes is at or before its start", async () => {
    await expect(
      updateAdminSettings({ scoringStartsAt: "2030-06-01T00:00:00.000Z", scoringEndsAt: "2030-01-01T00:00:00.000Z" }, actor("a")),
    ).rejects.toThrow(/Scoring closes/);
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });

  it("updateAdminSettings: \"now\" is a scoringStartsAt sentinel only", async () => {
    await expect(updateAdminSettings({ scoringEndsAt: "now" }, actor("a"))).rejects.toThrow();
    await expect(updateAdminSettings({ scoringStartsAt: "later" }, actor("a"))).rejects.toThrow();
  });

  it("updateAdminSettings: rejects an unparseable date", async () => {
    await expect(updateAdminSettings({ scoringStartsAt: "not-a-date" }, actor("a"))).rejects.toThrow(AdminValidationError);
  });
});

describe("module identity overrides", () => {
  // This file does not mock @/lib/modules, so decodeSettings/updateAdminSettings
  // see the REAL, static registry (`ALL_MODULE_IDS` via `isModuleId` — see
  // that comment in admin-store.ts): every registered module id is a valid
  // override target regardless of whether it is currently enabled. "forensics"
  // is not in the registry at all, so it is the reject case that keeps the
  // intent (an unknown id) obvious.
  it("decodes moduleTitle/moduleBlurb fields into moduleOverrides", async () => {
    mocks.upstashPipeline.mockResolvedValue([{
      result: [
        "moduleTitle:secure-development", "Round 1",
        "moduleBlurb:secure-development", "Ten questions.",
      ],
    }]);
    const s = await getAdminSettings();
    expect(s.moduleOverrides).toEqual({ "secure-development": { title: "Round 1", blurb: "Ten questions." } });
  });

  it("drops an override for a module id that is not enabled, keeping a valid one alongside it", async () => {
    // Read-side half of the fail-closed contract: a stale/forged field for a
    // module that isn't enabled must never resurface, even sitting right next
    // to a legitimate override for an enabled module.
    mocks.upstashPipeline.mockResolvedValue([{
      result: [
        "moduleTitle:forensics", "Nope",
        "moduleTitle:secure-development", "Round 1",
      ],
    }]);
    const s = await getAdminSettings();
    expect(s.moduleOverrides).toEqual({ "secure-development": { title: "Round 1" } });
  });

  it("defaults moduleOverrides to an empty object", async () => {
    mocks.upstashPipeline.mockResolvedValue([{ result: [] }]);
    expect((await getAdminSettings()).moduleOverrides).toEqual({});
  });

  it("accepts a title for an enabled module", async () => {
    mocks.upstashEval.mockResolvedValue(["updatedBy", "alice", "updatedAt", "2026-08-14T00:00:00Z"]);
    await updateAdminSettings({ "moduleTitle:secure-development": "Round 1" }, actor("alice"));
    const [, , args] = mocks.upstashEval.mock.calls[0];
    const strArgs = args.map(String);
    const idx = strArgs.indexOf("moduleTitle:secure-development");
    expect(idx).toBeGreaterThan(-1);
    expect(strArgs[idx + 1]).toBe("Round 1"); // written as an HSET pair, not dropped silently
  });

  it("rejects a title for a module that is not enabled", async () => {
    await expect(updateAdminSettings({ "moduleTitle:forensics": "Nope" }, actor("alice"))).rejects.toThrow(
      AdminValidationError,
    );
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });

  it("rejects an over-length title", async () => {
    await expect(
      updateAdminSettings({ "moduleTitle:secure-development": "x".repeat(61) }, actor("alice")),
    ).rejects.toThrow(AdminValidationError);
  });

  it("rejects an over-length blurb", async () => {
    await expect(
      updateAdminSettings({ "moduleBlurb:secure-development": "x".repeat(201) }, actor("alice")),
    ).rejects.toThrow(AdminValidationError);
  });

  it("rejects control characters", async () => {
    await expect(
      updateAdminSettings({ "moduleTitle:secure-development": "bad\x07title" }, actor("alice")),
    ).rejects.toThrow(AdminValidationError);
  });

  it("rejects a Unicode bidi override character", async () => {
    // U+202E (RIGHT-TO-LEFT OVERRIDE) reorders rendered glyphs rather than
    // injecting anything — it could still visually scramble a heading every
    // contestant loads, so it's rejected alongside C0 control characters.
    await expect(
      updateAdminSettings({ "moduleTitle:secure-development": "bad\u202Etitle" }, actor("alice")),
    ).rejects.toThrow(AdminValidationError);
  });

  it("rejects a non-string value", async () => {
    await expect(
      updateAdminSettings({ "moduleTitle:secure-development": 7 as never }, actor("alice")),
    ).rejects.toThrow(AdminValidationError);
  });

  it("clears the field on an empty string (HDEL), not by storing it (HSET)", async () => {
    mocks.upstashEval.mockResolvedValue(["updatedBy", "alice", "updatedAt", "2026-08-14T00:00:00Z"]);
    await updateAdminSettings({ "moduleTitle:secure-development": "" }, actor("alice"));
    // Assert the positional ARGV layout, same as the schedule-field clearing
    // case above: numDels at index 4, then the del target(s) in the slots
    // immediately after. A plain `toContain` on the field name would pass
    // whether it landed in dels or in fields — this pins it to HDEL.
    const [, , args] = mocks.upstashEval.mock.calls[0];
    const strArgs = args.map(String);
    expect(strArgs[4]).toBe("1"); // numDels = 1
    expect(strArgs.slice(5, 6)).toContain("moduleTitle:secure-development"); // the del target
  });
});

describe("event identity fields (issue #386)", () => {
  it("decodes only the stored identity fields, applying no defaults", async () => {
    mocks.upstashPipeline.mockResolvedValueOnce([{ result: ["eventName", "Demo CTF", "eventDiscord", "https://discord.gg/x"] }]);
    const s = await getAdminSettings();
    expect(s.eventIdentity).toEqual({ eventName: "Demo CTF", eventDiscord: "https://discord.gg/x" });
  });
  it("decodes an empty hash to no identity overrides", async () => {
    mocks.upstashPipeline.mockResolvedValueOnce([{ result: [] }]);
    expect((await getAdminSettings()).eventIdentity).toEqual({});
  });
  it("writes a trimmed name as an HSET pair", async () => {
    mocks.upstashEval.mockResolvedValue(["updatedBy", "alice", "updatedAt", "2026-09-10T00:00:00Z"]);
    await updateAdminSettings({ eventName: "  Demo CTF " }, actor("alice"));
    const strArgs = mocks.upstashEval.mock.calls[0][2].map(String);
    const idx = strArgs.indexOf("eventName");
    expect(idx).toBeGreaterThan(-1);
    expect(strArgs[idx + 1]).toBe("Demo CTF");
  });
  it("clears a field on an empty string (HDEL), never storing it", async () => {
    mocks.upstashEval.mockResolvedValue(["updatedBy", "alice", "updatedAt", "2026-09-10T00:00:00Z"]);
    await updateAdminSettings({ eventLocation: "   " }, actor("alice"));
    const strArgs = mocks.upstashEval.mock.calls[0][2].map(String);
    expect(strArgs[4]).toBe("1"); // numDels
    expect(strArgs[5]).toBe("eventLocation");
    expect(strArgs.slice(6)).not.toContain("eventLocation");
  });
  it.each([
    ["eventName", "x".repeat(81)],
    ["eventName", "Demo‮CTF"],
    ["eventContact", "not-an-email"],
    ["eventDiscord", "http://discord.gg/x"],
    ["eventDiscord", "discord.gg/x"],
    ["eventLocation", 7],
  ] as const)("rejects an invalid %s (%s) before any write", async (key, value) => {
    await expect(updateAdminSettings({ [key]: value } as never, actor("alice"))).rejects.toThrow(AdminValidationError);
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });
  // The tagline rendered nowhere, so it is not a setting at all: a write
  // naming it is refused like any other unknown key.
  it("refuses eventTheme as an unknown setting, before any write", async () => {
    await expect(updateAdminSettings({ eventTheme: "Ship" } as never, actor("alice"))).rejects.toThrow(/unknown setting: eventTheme/);
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });
  it("accepts an e-mail and an https URL", async () => {
    mocks.upstashEval.mockResolvedValue(["updatedBy", "alice", "updatedAt", "2026-09-10T00:00:00Z"]);
    await updateAdminSettings({ eventContact: "org@example.org", eventDiscord: "https://discord.gg/x" }, actor("alice"));
    const strArgs = mocks.upstashEval.mock.calls[0][2].map(String);
    expect(strArgs).toContain("org@example.org");
    expect(strArgs).toContain("https://discord.gg/x");
  });

  // CodeRabbit round 2: eventDiscord can carry an invite/join token, and the
  // audit line used to serialise the raw value into an admin-visible log.
  // The stored HSET pair still needs the real value (asserted above) — only
  // the audit JSON must be redacted.
  it("never puts the eventDiscord value (or its token) into the audit record, and marks it set", async () => {
    mocks.upstashEval.mockResolvedValue(["updatedBy", "alice", "updatedAt", "2026-09-10T00:00:00Z"]);
    await updateAdminSettings({ eventDiscord: "https://discord.gg/SECRETTOKEN" }, actor("alice"));
    const args = mocks.upstashEval.mock.calls[0][2];
    // ARGV[3] is the audit JSON line (see UPDATE_SCRIPT's own ARGV layout
    // comment): [1]=updatedBy [2]=updatedAt [3]=auditLine ...
    const auditLine = String(args[2]);
    expect(auditLine).not.toContain("SECRETTOKEN");
    expect(auditLine).not.toContain("https://discord.gg/SECRETTOKEN");
    const audit = JSON.parse(auditLine);
    expect(audit.changed).toEqual({ eventDiscord: "set" });
    // The value itself is still written to the hash — only the audit is redacted.
    const strArgs = args.map(String);
    expect(strArgs).toContain("https://discord.gg/SECRETTOKEN");
  });

  it("marks a cleared identity field as \"cleared\" in the audit record, for every identity key", async () => {
    mocks.upstashEval.mockResolvedValue(["updatedBy", "alice", "updatedAt", "2026-09-10T00:00:00Z"]);
    await updateAdminSettings(
      { eventName: "", eventLocation: "", eventTimeZone: "", eventContact: "", eventDiscord: "", eventLogoUrl: "" },
      actor("alice"),
    );
    const auditLine = String(mocks.upstashEval.mock.calls[0][2][2]);
    const audit = JSON.parse(auditLine);
    expect(audit.changed).toEqual({
      eventName: "cleared",
      eventLocation: "cleared",
      eventTimeZone: "cleared",
      eventContact: "cleared",
      eventDiscord: "cleared",
      eventLogoUrl: "cleared",
    });
  });
});

describe("secureDevTargets (issue #386, PR 2)", () => {
  it("writes a deduplicated, catalogue-ordered JSON array as an HSET pair", async () => {
    mocks.upstashEval.mockResolvedValue(["updatedBy", "alice", "updatedAt", "2026-09-11T00:00:00Z"]);
    await updateAdminSettings({ secureDevTargets: ["vampi", "dvwa", "dvwa"] }, actor("alice"));
    const strArgs = mocks.upstashEval.mock.calls[0][2].map(String);
    const idx = strArgs.indexOf("secureDevTargets");
    expect(idx).toBeGreaterThan(-1);
    expect(strArgs[idx + 1]).toBe('["dvwa","vampi"]');
  });

  it.each([[[]], [["nope"]], ["dvwa"]] as const)(
    "rejects %j with the shared message and never reaches upstashEval",
    async (value) => {
      await expect(updateAdminSettings({ secureDevTargets: value as never }, actor("alice"))).rejects.toMatchObject({
        message: SECURE_DEV_TARGETS_MESSAGE,
      });
      expect(mocks.upstashEval).not.toHaveBeenCalled();
    },
  );

  it("rejects a non-array, non-string value the same way", async () => {
    await expect(updateAdminSettings({ secureDevTargets: 7 as never }, actor("alice"))).rejects.toBeInstanceOf(
      AdminValidationError,
    );
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });
});

// --- teamMaxMembers validation (issue #99) ---------------------------------

describe("teamMaxMembers", () => {
  it("rejects 0, which would make every join fail", async () => {
    // Not a pedantic bound. A stored 0 refuses every join including the
    // captain's own team, while the panel cheerfully advertises "0 players
    // max" — an event nobody can form a team in, from one typo.
    await expect(updateAdminSettings({ teamMaxMembers: 0 }, actor("alice"))).rejects.toBeInstanceOf(AdminValidationError);
  });

  it.each([[-1], [1.5], [TEAM_MAX_MEMBERS_MAX + 1]])("rejects %p", async (v) => {
    await expect(updateAdminSettings({ teamMaxMembers: v }, actor("alice"))).rejects.toBeInstanceOf(AdminValidationError);
  });

  it("accepts the bounds themselves", async () => {
    await expect(updateAdminSettings({ teamMaxMembers: 1 }, actor("alice"))).resolves.toBeDefined();
    await expect(updateAdminSettings({ teamMaxMembers: TEAM_MAX_MEMBERS_MAX }, actor("alice"))).resolves.toBeDefined();
  });

  it("decodes a stored value as a number, not the string Redis returns", async () => {
    // The absent case (null ⇒ use the default) is covered by the empty-hash
    // test above. This is the other half: a stored "6" must reach the resolver
    // as 6, or the Lua script gets a string and tonumber() silently decides
    // the cap.
    mocks.upstashPipeline.mockResolvedValue([{ result: ["teamMaxMembers", "6"] }]);
    expect((await getAdminSettings()).teamMaxMembers).toBe(6);
  });
});

// --- sponsorLogoSize validation ---------------------------------------------

describe("sponsorLogoSize", () => {
  it("accepts each known size", async () => {
    for (const v of ["sm", "md", "lg"] as const) {
      await expect(updateAdminSettings({ sponsorLogoSize: v }, actor("alice"))).resolves.toBeDefined();
    }
  });

  it("rejects an unknown size", async () => {
    // @ts-expect-error deliberately invalid at the runtime boundary
    await expect(updateAdminSettings({ sponsorLogoSize: "xl" }, "alice")).rejects.toBeInstanceOf(
      AdminValidationError,
    );
  });

  it("null and empty string both clear back to the default", async () => {
    await expect(updateAdminSettings({ sponsorLogoSize: null }, actor("alice"))).resolves.toBeDefined();
    await expect(updateAdminSettings({ sponsorLogoSize: "" }, actor("alice"))).resolves.toBeDefined();
  });

  it("decodes a stored value, and ignores a stale/unknown one as absent", async () => {
    mocks.upstashPipeline.mockResolvedValue([{ result: ["sponsorLogoSize", "lg"] }]);
    expect((await getAdminSettings()).sponsorLogoSize).toBe("lg");

    mocks.upstashPipeline.mockResolvedValue([{ result: ["sponsorLogoSize", "xl"] }]);
    expect((await getAdminSettings()).sponsorLogoSize).toBeNull();
  });
});

// --- displayTheme (#665) -----------------------------------------------------
// The projector board's theme: "dark" (default) | "light". Mirrors
// sponsorLogoSize: null/"" resets by HDEL, anything else is refused.

describe("displayTheme", () => {
  it("defaults to dark when nothing is stored", async () => {
    mocks.upstashPipeline.mockResolvedValue([{ result: [] }]);
    expect((await getAdminSettings()).displayTheme).toBe("dark");
  });

  it("decodes a stored light, and reads a stale/unknown value as dark", async () => {
    mocks.upstashPipeline.mockResolvedValue([{ result: ["displayTheme", "light"] }]);
    expect((await getAdminSettings()).displayTheme).toBe("light");

    mocks.upstashPipeline.mockResolvedValue([{ result: ["displayTheme", "sepia"] }]);
    expect((await getAdminSettings()).displayTheme).toBe("dark");
  });

  it("persists light as an HSET pair and returns it", async () => {
    mocks.upstashEval.mockResolvedValue(["displayTheme", "light", "updatedBy", "alice", "updatedAt", "2026-08-14T00:00:00Z"]);
    const out = await updateAdminSettings({ displayTheme: "light" }, actor("alice"));
    const args = mocks.upstashEval.mock.calls[0][2].map(String);
    expect(args[args.indexOf("displayTheme") + 1]).toBe("light");
    expect(args[4]).toBe("0"); // nothing HDEL'd
    expect(out.displayTheme).toBe("light");
  });

  it("persists dark explicitly too", async () => {
    mocks.upstashEval.mockResolvedValue(["displayTheme", "dark", "updatedBy", "alice", "updatedAt", "2026-08-14T00:00:00Z"]);
    const out = await updateAdminSettings({ displayTheme: "dark" }, actor("alice"));
    const args = mocks.upstashEval.mock.calls[0][2].map(String);
    expect(args[args.indexOf("displayTheme") + 1]).toBe("dark");
    expect(out.displayTheme).toBe("dark");
  });

  it.each([null, ""] as const)("%j clears the field (HDEL) and reads back as dark", async (v) => {
    mocks.upstashEval.mockClear();
    mocks.upstashEval.mockResolvedValue(["updatedBy", "alice", "updatedAt", "2026-08-14T00:00:00Z"]);
    const out = await updateAdminSettings({ displayTheme: v }, actor("alice"));
    const args = mocks.upstashEval.mock.calls[0][2].map(String);
    expect(args[4]).toBe("1");
    expect(args[5]).toBe("displayTheme");
    expect(args).not.toContain("light");
    expect(out.displayTheme).toBe("dark");
  });

  it.each(["sepia", "LIGHT", "Dark", " light", 1, true])("rejects %j", async (bad) => {
    mocks.upstashEval.mockClear();
    await expect(
      updateAdminSettings({ displayTheme: bad } as never, actor("alice")),
    ).rejects.toBeInstanceOf(AdminValidationError);
    expect(mocks.upstashEval).not.toHaveBeenCalled();
  });
});

// --- numeric knobs clear back to their default (#600) ---------------------
// Once set, a numeric knob could never return to "unset": the rehearsal left
// hintsMinSolves stored as 1 (equal to the default, but no longer following
// it). null or "" now HDELs the field, the way sponsorLogoSize and the
// schedule bounds already clear.
describe("numeric knobs accept null as clear", () => {
  const KNOBS = [
    "hintCost",
    "hintsMinSolves",
    "hintsUnlockAfterMin",
    "quizMaxAttempts",
    "quizRetryAfterMin",
    "classicCooldownSec",
    "scoreCooldownMin",
    "teamMaxMembers",
  ] as const;

  it.each(KNOBS)("%s: null deletes the field instead of being refused", async (knob) => {
    mocks.upstashEval.mockClear();
    await expect(updateAdminSettings({ [knob]: null } as unknown as Parameters<typeof updateAdminSettings>[0], actor("alice"))).resolves.toBeDefined();
    const args = mocks.upstashEval.mock.calls[0][2] as string[];
    const numDels = Number(args[4]);
    expect(args.slice(5, 5 + numDels)).toContain(knob);
    expect(args.slice(5 + numDels)).not.toContain(knob);
  });

  it("treats an empty string the same as null", async () => {
    mocks.upstashEval.mockClear();
    await updateAdminSettings({ hintsMinSolves: "" }, actor("alice"));
    const args = mocks.upstashEval.mock.calls[0][2] as string[];
    expect(args.slice(5, 5 + Number(args[4]))).toContain("hintsMinSolves");
  });

  it("still refuses an out-of-range number", async () => {
    await expect(updateAdminSettings({ teamMaxMembers: 0 }, actor("alice"))).rejects.toBeInstanceOf(AdminValidationError);
  });
});

// #742: an audit line names its actor by player id, with their display name at
// the time beside it, and nothing else about them — no GitHub login.
describe("writeAdminAudit", () => {
  it("records the actor's id and name, and only those", async () => {
    mocks.upstashPipeline.mockResolvedValue([{ result: 1 }, { result: "OK" }]);
    await writeAdminAudit({ ...ALICE, githubLogin: "AliceGH", image: "http://i" } as typeof ALICE, "quiz-upsert", { questionId: "q1" });
    const [[push]] = mocks.upstashPipeline.mock.calls[0];
    const line = JSON.parse(String(push[2])) as Record<string, unknown>;
    expect(line).toEqual({ at: expect.any(String), by: ALICE.id, name: "alice", action: "quiz-upsert", questionId: "q1" });
  });

  // `by`, `name`, `action` and `at` belong to the line itself. A detail that
  // happens to carry one of those keys must not rewrite who acted, what they
  // did, or when.
  it("keeps the actor and action when a detail carries the same keys", async () => {
    mocks.upstashPipeline.mockResolvedValue([{ result: 1 }, { result: "OK" }]);
    await writeAdminAudit(ALICE, "attachment-add", { name: "cap.pcap", by: "someone", action: "other", at: "then", item: "web-one" });
    const [[push]] = mocks.upstashPipeline.mock.calls[0];
    const line = JSON.parse(String(push[2])) as Record<string, unknown>;
    expect(line.name).toBe("alice");
    expect(line.by).toBe(ALICE.id);
    expect(line.action).toBe("attachment-add");
    expect(line.at).not.toBe("then");
    expect(Object.keys(line).slice(0, 4)).toEqual(["at", "by", "name", "action"]);
    expect(line.item).toBe("web-one");
  });
});
