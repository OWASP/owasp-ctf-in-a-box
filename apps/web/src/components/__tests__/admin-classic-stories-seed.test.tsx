// @vitest-environment happy-dom
// The story editor mounted while the panel's first read is in flight holds
// the unread, empty list. When that read lands on the SAME instance (no
// remount), the draft must take the stored stories before the controls
// unlock, or a Save would replace them.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import AdminClassicStories from "@/components/admin-classic-stories";

const challenges = [{ id: "a-1", title: "Recon" }];
const stored = [{ id: "op", title: "Operation", intro: "", steps: ["a-1"] }];

afterEach(cleanup);

describe("AdminClassicStories — first read on a mounted editor", () => {
  it("re-seeds the draft from the stored stories when loading ends", () => {
    const { rerender } = render(
      <AdminClassicStories challenges={challenges} stories={[]} loading onSaved={() => {}} />,
    );
    expect(screen.queryByDisplayValue("Operation")).toBeNull();

    rerender(<AdminClassicStories challenges={challenges} stories={stored} loading={false} onSaved={() => {}} />);

    const title = screen.getByDisplayValue("Operation") as HTMLInputElement;
    expect(title.disabled).toBe(false);
  });
});
