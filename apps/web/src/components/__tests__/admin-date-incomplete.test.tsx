// A datetime-local input reports a date with a part missing as an empty
// `value`, the same as an emptied field, and only `validity.badInput` tells
// them apart. Emptying Scoring opens un-launches the event, so each field has
// to pass the difference on. The handlers are called directly with a stand-in
// input: a static render fires no events.
import { describe, expect, it, vi } from "vitest";
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ScheduleField, scheduleCommit } from "@/app/(site)/admin/admin-event-tab";
import { ChallengeForm } from "@/components/admin-classic-form";
import { emptyDraft, isDraftValid } from "@/components/admin-classic-model";
import { INCOMPLETE_TIME, ReleaseAtField, releaseWall } from "@/components/admin/editor-fields";

const holds = (value: string, badInput = false) => ({ value, validity: { badInput } });
const STORED = "2026-12-26T09:00";
const STORED_ISO = "2026-12-26T09:00:00.000Z";

type InputProps = { value: string; onChange: (e: unknown) => void; onBlur: (e: unknown) => void };

/** Renders a field that holds state and returns its one input's props. */
function dateInput<P>(field: (props: P) => ReactNode, props: P): InputProps {
  const found: ReactElement<InputProps>[] = [];
  const walk = (n: ReactNode) =>
    Children.forEach(n, (child) => {
      if (!isValidElement<{ children?: ReactNode }>(child)) return;
      if (child.type === "input") found.push(child as unknown as ReactElement<InputProps>);
      walk(child.props.children);
    });
  function Probe() {
    const tree = field(props);
    walk(tree);
    return tree;
  }
  renderToStaticMarkup(<Probe />);
  expect(found).toHaveLength(1);
  return found[0].props;
}

describe("scheduleCommit", () => {
  it("keeps the stored time for a date with a part missing, and says so", () => {
    expect(scheduleCommit(holds("", true), STORED, "UTC")).toEqual({
      kind: "snapback",
      message: "Not a complete date and time — kept 2026-12-26 09:00.",
    });
    expect(scheduleCommit(holds("", true), "", "UTC")).toEqual({
      kind: "snapback",
      message: "Not a complete date and time — left blank.",
    });
  });

  it("keeps it for a year it can't read, too long or half typed", () => {
    expect(scheduleCommit(holds("12026-12-26T09:00"), STORED, "UTC").kind).toBe("snapback");
    expect(scheduleCommit(holds("0026-12-26T09:00"), STORED, "UTC").kind).toBe("snapback");
  });

  it("clears on an emptied field, posts a new time and ignores an unchanged one", () => {
    expect(scheduleCommit(holds(""), STORED, "UTC")).toEqual({ kind: "post", iso: null });
    expect(scheduleCommit(holds("2026-12-26T10:00"), STORED, "America/Argentina/Buenos_Aires")).toEqual({
      kind: "post",
      iso: "2026-12-26T13:00:00.000Z",
    });
    expect(scheduleCommit(holds(STORED), STORED, "UTC")).toEqual({ kind: "noop" });
    expect(scheduleCommit(holds(""), "", "UTC")).toEqual({ kind: "noop" });
  });
});

describe("a schedule field's blur", () => {
  const field = (value: string | null) => {
    const onCommit = vi.fn(async () => true);
    const input = dateInput(ScheduleField, {
      label: "Scoring opens",
      value,
      zone: "UTC",
      disabled: false,
      status: { state: "idle" },
      onCommit,
    });
    return { input, onCommit };
  };

  it("sends nothing for a partial date and puts the stored one back on screen", () => {
    const { input, onCommit } = field(STORED_ISO);
    const partial = holds("", true);
    input.onBlur({ currentTarget: partial });
    expect(onCommit).not.toHaveBeenCalled();
    expect(partial.value).toBe(STORED);
  });

  it("still sends an emptied field and a changed time", () => {
    const { input, onCommit } = field(STORED_ISO);
    input.onBlur({ currentTarget: holds("") });
    expect(onCommit).toHaveBeenLastCalledWith(null);
    input.onBlur({ currentTarget: holds("2026-12-26T10:00") });
    expect(onCommit).toHaveBeenLastCalledWith("2026-12-26T10:00:00.000Z");
  });
});

describe("the Release at field", () => {
  const field = (value: string) => {
    const onChange = vi.fn();
    return { input: dateInput(ReleaseAtField, { value, zone: "UTC", disabled: false, onChange }), onChange };
  };

  it("reads a year still being typed as incomplete, not as 19xx or as no release time", () => {
    const { input, onChange } = field(STORED_ISO);
    for (const [year, instant] of [
      ["0002", INCOMPLETE_TIME],
      ["0020", INCOMPLETE_TIME],
      ["0202", INCOMPLETE_TIME],
      ["2027", "2027-12-26T09:00:00.000Z"],
    ]) {
      input.onChange({ currentTarget: holds(`${year}-12-26T09:00`) });
      expect(onChange).toHaveBeenLastCalledWith(instant);
    }
  });

  it("shows the text as typed until the draft holds something else", () => {
    const typed = { wall: "0202-12-26T09:00", instant: INCOMPLETE_TIME, zone: "UTC" };
    expect(releaseWall(typed, INCOMPLETE_TIME, "UTC")).toBe("0202-12-26T09:00");
    expect(releaseWall(typed, INCOMPLETE_TIME, "America/Argentina/Buenos_Aires")).toBe("0202-12-26T09:00");
    expect(releaseWall(typed, "", "UTC")).toBe("");
    expect(releaseWall(typed, STORED_ISO, "UTC")).toBe(STORED);
  });

  it("shows the same instant on the new clock when the event's zone changes", () => {
    const typed = { wall: STORED, instant: STORED_ISO, zone: "UTC" };
    expect(releaseWall(typed, STORED_ISO, "UTC")).toBe(STORED);
    expect(releaseWall(typed, STORED_ISO, "America/Argentina/Buenos_Aires")).toBe("2026-12-26T06:00");
  });

  it("switches a visible challenge off for a release time, never for an incomplete one", () => {
    const onChange = vi.fn();
    let release: ((value: string) => void) | undefined;
    const walk = (n: ReactNode) =>
      Children.forEach(n, (child) => {
        if (!isValidElement<{ children?: ReactNode; onChange: (value: string) => void }>(child)) return;
        if (child.type === ReleaseAtField) release = child.props.onChange;
        walk(child.props.children);
      });
    function Probe() {
      const tree = ChallengeForm({
        editor: { mode: "new", order: 1, draft: emptyDraft("Web") },
        categories: ["Web"],
        pending: false,
        error: null,
        flagRevealed: false,
        setFlagRevealed: () => {},
        onChange,
        onCancel: () => {},
        onSubmit: () => {},
      });
      walk(tree);
      return tree;
    }
    renderToStaticMarkup(<Probe />);
    release!(INCOMPLETE_TIME);
    expect(onChange.mock.lastCall![0]).toMatchObject({ enabled: true, releaseAt: INCOMPLETE_TIME });
    release!(STORED_ISO);
    expect(onChange.mock.lastCall![0]).toMatchObject({ enabled: false, releaseAt: STORED_ISO });
  });

  it("reports a cleared part as incomplete and an emptied field as no release time", () => {
    const { input, onChange } = field(STORED_ISO);
    input.onChange({ currentTarget: holds("", true) });
    expect(onChange).toHaveBeenLastCalledWith(INCOMPLETE_TIME);
    input.onChange({ currentTarget: holds("") });
    expect(onChange).toHaveBeenLastCalledWith("");
  });

  // The browser fires no input event while a date typed into an empty field
  // still lacks its time.
  it("reports a date without a time when the field is left, and otherwise leaves the draft alone", () => {
    const { input, onChange } = field("");
    input.onBlur({ currentTarget: holds("") });
    expect(onChange).not.toHaveBeenCalled();
    input.onBlur({ currentTarget: holds("", true) });
    expect(onChange).toHaveBeenLastCalledWith(INCOMPLETE_TIME);

    const cleared = field(INCOMPLETE_TIME);
    cleared.input.onBlur({ currentTarget: holds("") });
    expect(cleared.onChange).toHaveBeenLastCalledWith("");
  });

  it("holds Save and says why while the time is incomplete", () => {
    const draft = { ...emptyDraft("Web"), title: "Later", flag: "CTF{x}" };
    expect(isDraftValid(draft, ["Web"])).toBe(true);
    expect(isDraftValid({ ...draft, releaseAt: INCOMPLETE_TIME }, ["Web"])).toBe(false);
    const html = renderToStaticMarkup(
      <ReleaseAtField value={INCOMPLETE_TIME} zone="UTC" disabled={false} onChange={() => {}} />,
    );
    expect(html).toContain("Not a complete date and time.");
    expect(html).toContain('aria-invalid="true"');
  });
});
