// @vitest-environment happy-dom
// When an editor opened during a write takes the cursor. Its inputs are
// disabled until the write settles, and a disabled input cannot be focused.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import EditorFrame from "@/components/admin/editor-frame";

const noop = () => {};

function Frame({ pending, focusKey = "a" }: { pending: boolean; focusKey?: string }) {
  return (
    <EditorFrame heading="Edit" focusKey={focusKey} pending={pending} valid isNew={false} addLabel="Add" error={null} onCancel={noop} onSubmit={noop}>
      <input type="text" aria-label="Title" disabled={pending} />
      <input type="text" aria-label="Points" disabled={pending} />
    </EditorFrame>
  );
}

describe("EditorFrame focus", () => {
  beforeAll(() => {
    Element.prototype.scrollIntoView = noop;
  });
  afterEach(cleanup);

  it("focuses the first field once the write it opened during settles", () => {
    const { rerender } = render(<Frame pending />);
    expect(document.activeElement).toBe(document.body);
    rerender(<Frame pending={false} />);
    expect(document.activeElement).toBe(screen.getByLabelText("Title"));
  });

  it("leaves the cursor alone after a later write, and moves it for another item", () => {
    const { rerender } = render(<Frame pending={false} />);
    screen.getByLabelText("Points").focus();
    rerender(<Frame pending />);
    screen.getByLabelText("Points").blur();
    rerender(<Frame pending={false} />);
    expect(document.activeElement).not.toBe(screen.getByLabelText("Title"));
    rerender(<Frame pending={false} focusKey="b" />);
    expect(document.activeElement).toBe(screen.getByLabelText("Title"));
  });
});
