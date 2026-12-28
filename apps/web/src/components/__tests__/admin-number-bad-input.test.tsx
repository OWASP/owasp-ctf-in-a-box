// A number input reports text it can't read (`12-`) as an empty `value`, the
// same as an emptied field, and only `validity.badInput` tells them apart.
// Emptying a setting resets it, so every field has to pass the difference on.
// The handlers are called directly with a stand-in input: a static render
// fires no events, and there is no browser harness in this repo.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

type FieldProps = { id: string; onBlur: (raw: string) => void };
const rendered = vi.hoisted(() => new Map<string, FieldProps>());
vi.mock("@/components/admin-number-field", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/admin-number-field")>()),
  default: (props: FieldProps) => {
    rendered.set(props.id, props);
    return null;
  },
}));

import AdminEventTab, { type AdminEventTabProps } from "@/app/(site)/admin/admin-event-tab";
import AdminHintsTab from "@/app/(site)/admin/admin-hints-tab";
import AdminSecureDevTab from "@/app/(site)/admin/admin-secure-dev-tab";
import { clearRejected } from "@/app/(site)/admin/use-admin-settings";
import AdminClassicControls from "@/components/admin-classic-controls";
import { HintLadderField } from "@/components/admin-classic-form";
import { parseNumberCommit, typedNumber } from "@/components/admin-number-field";
import AdminQuizControls from "@/components/admin-quiz-controls";
import type { AdminSettings } from "@/lib/admin-store";

const noop = () => {};
const typed = (value: string, badInput: boolean) => ({ value, validity: { badInput } });

/** The props of the one number input in a rendered element tree. */
function numberInputProps(node: ReactNode): Record<string, (e: unknown) => void> {
  const found: ReactElement<Record<string, unknown>>[] = [];
  const walk = (n: ReactNode) =>
    Children.forEach(n, (child) => {
      if (!isValidElement<Record<string, unknown>>(child)) return;
      if (child.type === "input" && child.props.type === "number") found.push(child);
      walk(child.props.children as ReactNode);
    });
  walk(node);
  expect(found).toHaveLength(1);
  return found[0].props as Record<string, (e: unknown) => void>;
}

describe("typedNumber", () => {
  it("tells unreadable text from an emptied field", () => {
    expect(parseNumberCommit(typedNumber(typed("", true)), 25)).toEqual({
      kind: "snapback",
      message: "Whole numbers only — kept 25.",
    });
    expect(parseNumberCommit(typedNumber(typed("", false)), 25)).toEqual({ kind: "post", value: null });
    expect(typedNumber(typed("40", false))).toBe("40");
  });
});

describe("AdminNumberField's blur", () => {
  it("clears unreadable text off the screen and hands on that it was unreadable", async () => {
    const { default: AdminNumberField } = await vi.importActual<typeof import("@/components/admin-number-field")>(
      "@/components/admin-number-field",
    );
    const onBlur = vi.fn();
    const input = numberInputProps(
      AdminNumberField({
        id: "hint-cost",
        label: "Hint cost",
        value: "",
        placeholder: "10",
        disabled: false,
        status: { state: "idle" },
        onChange: noop,
        onBlur,
      }),
    );

    const unreadable = typed("12-", true);
    input.onBlur({ currentTarget: unreadable });
    expect(unreadable.value).toBe("");
    expect(parseNumberCommit(onBlur.mock.lastCall![0], 25).kind).toBe("snapback");

    const number = typed("40", false);
    input.onBlur({ currentTarget: number });
    expect(number.value).toBe("40");
    expect(onBlur).toHaveBeenLastCalledWith("40");
  });
});

const shell = {
  settings: {
    signInProviders: { github: true },
    moduleOverrides: {},
    enabledModuleIds: null,
    eventIdentity: {},
    secureDevTargets: null,
  } as unknown as AdminSettings,
  pending: false,
  applyField: async () => true,
  statusOf: () => ({ state: "idle" }) as const,
};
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
const classic = (commitNumber: Commit) => (
  <AdminClassicControls
    pending={false}
    commitNumber={commitNumber}
    classicCooldownSecInput=""
    setClassicCooldownSecInput={noop}
  />
);
const secureDev = (commitNumber: Commit) => (
  <AdminSecureDevTab
    {...shell}
    apply={async () => true}
    commitNumber={commitNumber}
    cooldownInput=""
    setCooldownInput={noop}
  />
);
const event = (commitNumber: Commit) => (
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
);

describe("a numeric setting", () => {
  beforeEach(() => rendered.clear());

  it.each([
    ["hintCost", "hint-cost", hints],
    ["hintsMinSolves", "hints-min-solves", hints],
    ["hintsUnlockAfterMin", "hints-unlock-after-min", hints],
    ["quizMaxAttempts", "quiz-max-attempts", quiz],
    ["quizRetryAfterMin", "quiz-retry-after-min", quiz],
    ["classicCooldownSec", "classic-cooldown-sec", classic],
    ["scoreCooldownMin", "score-cooldown-min", secureDev],
    ["teamMaxMembers", "team-max-members", event],
  ])("%s commits what the field hands it, not its draft", (key, id, panel) => {
    const commitNumber = vi.fn<Commit>();
    renderToStaticMarkup(panel(commitNumber));
    rendered.get(id)!.onBlur("from the field");
    expect(commitNumber.mock.calls.map((call) => call.slice(0, 2))).toEqual([[key, "from the field"]]);
  });
});

describe("clearRejected", () => {
  const saving = { state: "pending" } as const;
  const refused = { state: "rejected", message: "Whole numbers only — kept 25." } as const;

  it("drops a refusal once the field is left unchanged, and nothing else", () => {
    expect(clearRejected({ hintCost: refused, quizMaxAttempts: refused }, "hintCost")).toEqual({
      hintCost: { state: "idle" },
      quizMaxAttempts: refused,
    });
    expect(clearRejected({ hintCost: saving }, "hintCost")).toEqual({ hintCost: saving });
  });
});

describe("a hint's price in the challenge form", () => {
  // React skips onChange while `value` stays "", which is what typing "-"
  // into a blank price does, so onInput has to report it too.
  it.each(["onChange", "onInput"])("marks unreadable text on %s, and drops the mark once it is readable", (handler) => {
    const onChange = vi.fn();
    const input = numberInputProps(
      HintLadderField({
        hints: [{ id: "h", text: "look here", cost: "", costUnreadable: true }],
        disabled: false,
        warning: null,
        onChange,
      }),
    );
    input[handler]({ currentTarget: typed("", true) });
    expect(onChange.mock.lastCall![0][0]).toMatchObject({ cost: "", costUnreadable: true });
    input[handler]({ currentTarget: typed("60", false) });
    expect(onChange.mock.lastCall![0][0]).toEqual({ id: "h", text: "look here", cost: "60", costUnreadable: undefined });
  });
});
