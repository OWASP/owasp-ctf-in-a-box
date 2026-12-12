// An unavailable Jeopardy (a failed challenge, viewer, totals or story read on
// /profile) hands the builders an empty challenge list as a placeholder. Read
// as a real empty catalogue it would draw a row clamped to its own numerator
// ("1 / 1"), shrink the header ceiling and overfill its bar, so every builder
// leaves Jeopardy out instead. Each case runs the same input with and without
// the flag, so a builder that ignored it would fail the first assertion.
import { describe, expect, it } from "vitest";
import {
  buildModuleProgress,
  maxPointsAcrossModules,
  moduleItemsFor,
  offBoardClassicPoints,
  remainingFor,
  type ProfileModuleInput,
} from "@/app/(site)/profile/module-blocks";
import type { ResolvedModule } from "@/lib/modules";

const CHALLENGE = { id: "c1", title: "Robots Only", category: "Web", description: "", points: 50, order: 0 };

function input(unavailable: boolean, challenges = [CHALLENGE]): ProfileModuleInput {
  return {
    profile: null,
    appsRecord: {},
    challengeCount: 0,
    enabledMaxPoints: 0,
    secureDev: false,
    classic: {
      total: { points: 80, solved: 2, lastAt: null },
      challenges,
      maxPoints: 50,
      viewer: { solved: { gone: { points: 30, at: "2026-11-01T00:00:00.000Z" } }, attempts: {} },
      ...(unavailable ? { unavailable: true as const } : {}),
    },
  } as unknown as ProfileModuleInput;
}

const CLASSIC: ResolvedModule = { id: "classic", title: "Jeopardy" } as ResolvedModule;

describe("an unavailable Jeopardy on the profile", () => {
  it("builds no Jeopardy block", () => {
    expect(buildModuleProgress(input(false)).classic).toBeDefined();
    expect(buildModuleProgress(input(true)).classic).toBeUndefined();
  });

  it("has an unknown all-module ceiling, not one missing the Jeopardy term", () => {
    expect(maxPointsAcrossModules(input(false), 0)).toBeGreaterThan(0);
    expect(maxPointsAcrossModules(input(true), 0)).toBeNull();
  });

  it("leaves Jeopardy out of the still-winnable line", () => {
    expect(remainingFor([CLASSIC], input(false))).toHaveLength(1);
    expect(remainingFor([CLASSIC], input(true))).toEqual([]);
  });

  it("lists no Jeopardy items", () => {
    expect(moduleItemsFor("classic", input(false))).not.toBeNull();
    expect(moduleItemsFor("classic", input(true))).toBeNull();
  });

  it("names no off-board points against an unread board", () => {
    expect(offBoardClassicPoints(input(false))).toBe(30);
    expect(offBoardClassicPoints(input(true))).toBe(0);
  });
});
