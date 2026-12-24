// @vitest-environment happy-dom
// A number input reports text it can't read (`12-`) as an empty `value`, the
// same as an emptied field, and only `validity.badInput` tells them apart.
// Emptying a setting resets it, so every field has to pass the difference on.
// happy-dom has no typed text behind an input, so `badInput` is set by hand.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactElement } from "react";

import AdminEventTab, { type AdminEventTabProps } from "@/app/(site)/admin/admin-event-tab";
import AdminHintsTab from "@/app/(site)/admin/admin-hints-tab";
import AdminSecureDevTab from "@/app/(site)/admin/admin-secure-dev-tab";
import AdminClassicControls, { ChallengeForm, editorFromChallenge } from "@/components/admin-classic-controls";
import { parseNumberCommit } from "@/components/admin-number-field";
import AdminQuizControls from "@/components/admin-quiz-controls";
import type { AdminSettings } from "@/lib/admin-store";

const settings = {
  signInProviders: { github: true },
  moduleOverrides: {},
  enabledModuleIds: null,
  eventIdentity: {},
  secureDevTargets: null,
} as unknown as AdminSettings;

const noop = () => {};
const shell = { settings, pending: false, applyField: async () => true, statusOf: () => ({ state: "idle" }) as const };

function setTyped(input: HTMLInputElement, value: string, badInput: boolean) {
  Object.defineProperty(input, "validity", { configurable: true, value: { badInput } });
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(() => new Promise(noop)));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

type Commit = (key: string, raw: string) => void;
const hints = (commitNumber: Commit) => (
  <AdminHintsTab
    {...shell}
    commitNumber={commitNumber}
    hintCostInput=""
    setHintCostInput={noop}
    minSolvesInput=""
    setMinSolvesInput={noop}
    unlockAfterInput=""
    setUnlockAfterInput={noop}
  />
);
const quiz = (commitNumber: Commit) => (
  <AdminQuizControls
    pending={false}
    commitNumber={commitNumber}
    quizMaxAttemptsInput=""
    setQuizMaxAttemptsInput={noop}
    quizRetryAfterInput=""
    setQuizRetryAfterInput={noop}
  />
);
const FIELDS: [key: string, id: string, panel: (commitNumber: Commit) => ReactElement][] = [
  ["hintCost", "hint-cost", hints],
  ["hintsMinSolves", "hints-min-solves", hints],
  ["hintsUnlockAfterMin", "hints-unlock-after-min", hints],
  ["quizMaxAttempts", "quiz-max-attempts", quiz],
  ["quizRetryAfterMin", "quiz-retry-after-min", quiz],
  [
    "classicCooldownSec",
    "classic-cooldown-sec",
    (commitNumber) => (
      <AdminClassicControls
        pending={false}
        commitNumber={commitNumber}
        classicCooldownSecInput=""
        setClassicCooldownSecInput={noop}
      />
    ),
  ],
  [
    "scoreCooldownMin",
    "score-cooldown-min",
    (commitNumber) => (
      <AdminSecureDevTab
        {...shell}
        apply={async () => true}
        commitNumber={commitNumber}
        cooldownInput=""
        setCooldownInput={noop}
      />
    ),
  ],
  [
    "teamMaxMembers",
    "team-max-members",
    (commitNumber) => (
      <AdminEventTab
        {...({
          ...shell,
          resetInfo: null,
          eventName: "Fixture CTF",
          configuredSignInProviders: [],
          setConfirm: noop,
          doReset: noop,
          doSeed: noop,
          doClearDemo: noop,
          doDeleteAllAccounts: noop,
          teamMaxMembersInput: "",
          setTeamMaxMembersInput: noop,
          commitNumber,
          moduleChoices: [],
          liveModuleIds: [],
          nowMs: 0,
        } as unknown as AdminEventTabProps)}
      />
    ),
  ],
];

describe("a numeric setting", () => {
  it.each(FIELDS)("%s keeps its stored value on unreadable text, and resets only when emptied", (key, id, panel) => {
    const commitNumber = vi.fn<Commit>();
    const { container } = render(panel(commitNumber));
    const input = container.querySelector<HTMLInputElement>(`#${id}`)!;

    setTyped(input, "12", true);
    fireEvent.blur(input);
    expect(input.value).toBe("");
    setTyped(input, "", false);
    fireEvent.blur(input);

    expect(commitNumber.mock.calls.map((call) => call[0])).toEqual([key, key]);
    const [unreadable, emptied] = commitNumber.mock.calls.map((call) => parseNumberCommit(call[1], 25));
    expect(unreadable).toEqual({ kind: "snapback", message: "Whole numbers only — kept 25." });
    expect(emptied).toEqual({ kind: "post", value: null });
  });
});

describe("a hint's price in the challenge form", () => {
  const row = {
    challenge: { id: "c1", title: "One", category: "Web", description: "", points: 100, order: 1 },
    flag: "flag{x}",
    hints: [{ text: "look here", cost: null }],
  } as unknown as Parameters<typeof editorFromChallenge>[0];

  it.each(["change", "input"] as const)("marks unreadable text on %s, and clears the mark once it is readable", (event) => {
    const onChange = vi.fn();
    const { getByLabelText } = render(
      <ChallengeForm
        editor={editorFromChallenge(row)}
        categories={["Web"]}
        pending={false}
        error={null}
        flagRevealed={false}
        setFlagRevealed={noop}
        onChange={onChange}
        onCancel={noop}
        onSubmit={noop}
      />,
    );
    const input = getByLabelText(/^Hint 1 price/) as HTMLInputElement;

    // "-" over a blank price leaves `value` at "", which React's onChange
    // never reports; only the input event does.
    setTyped(input, event === "change" ? "6" : "", true);
    fireEvent.input(input);
    expect(onChange.mock.lastCall![0].hints[0].costUnreadable).toBe(true);

    setTyped(input, "60", false);
    fireEvent.input(input);
    expect(onChange.mock.lastCall![0].hints[0]).toMatchObject({ cost: "60" });
    expect(onChange.mock.lastCall![0].hints[0].costUnreadable).toBeUndefined();
  });
});
