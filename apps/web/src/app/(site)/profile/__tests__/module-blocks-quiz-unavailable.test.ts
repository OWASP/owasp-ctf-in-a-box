// An unavailable quiz (a failed catalogue or viewer read on /profile) hands
// the builders an empty question list as a placeholder. Read as a real empty
// catalogue it would draw a quiz row clamped to its own numerator ("3 / 3"),
// shrink the header ceiling and overfill its bar, so every builder leaves the
// quiz out instead. Each case runs the same input with and without the flag,
// so a builder that ignored it would fail the first assertion.
import { describe, expect, it } from "vitest";
import {
  buildModuleProgress,
  maxPointsAcrossModules,
  moduleItemsFor,
  remainingFor,
  type ProfileModuleInput,
} from "@/app/(site)/profile/module-blocks";
import type { ResolvedModule } from "@/lib/modules";

function input(unavailable: boolean): ProfileModuleInput {
  return {
    profile: null,
    appsRecord: {},
    challengeCount: 0,
    enabledMaxPoints: 0,
    secureDev: false,
    quiz: {
      total: { points: 30, answered: 3, lastAt: null },
      questions: [],
      maxPoints: 0,
      viewer: { answered: { q1: { points: 10, at: "2026-11-01T00:00:00.000Z" } }, attempts: {} },
      ...(unavailable ? { unavailable: true as const } : {}),
    },
  } as unknown as ProfileModuleInput;
}

const QUIZ: ResolvedModule = { id: "quiz", title: "Quiz" } as ResolvedModule;

describe("an unavailable quiz on the profile", () => {
  it("builds no quiz block", () => {
    expect(buildModuleProgress(input(false)).quiz).toBeDefined();
    expect(buildModuleProgress(input(true)).quiz).toBeUndefined();
  });

  it("has an unknown all-module ceiling, not one missing the quiz term", () => {
    expect(maxPointsAcrossModules(input(false), 0)).toBe(10);
    expect(maxPointsAcrossModules(input(true), 0)).toBeNull();
  });

  it("leaves the quiz out of the still-winnable line", () => {
    expect(remainingFor([QUIZ], input(false))).toHaveLength(1);
    expect(remainingFor([QUIZ], input(true))).toEqual([]);
  });

  it("lists no quiz items", () => {
    const withQuestions = (unavailable: boolean): ProfileModuleInput => {
      const base = input(unavailable);
      return {
        ...base,
        quiz: { ...base.quiz!, questions: [{ id: "q1", prompt: "Q?", type: "single", choices: [], points: 10, order: 0 }] },
      };
    };
    expect(moduleItemsFor("quiz", withQuestions(false))).not.toBeNull();
    expect(moduleItemsFor("quiz", withQuestions(true))).toBeNull();
  });
});
