// @vitest-environment happy-dom
// The refusal line quotes the stored time, so it may not outlive that time or
// the clock it was read on. Both arrive as new props on a mounted field.
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ScheduleField } from "@/app/(site)/admin/admin-event-tab";

afterEach(cleanup);

const field = (value: string, zone: string) => (
  <ScheduleField
    label="Scoring opens"
    value={value}
    zone={zone}
    disabled={false}
    status={{ state: "idle" }}
    onCommit={async () => true}
  />
);
const NINE = "2026-12-26T09:00:00.000Z";

async function refused() {
  const view = render(field(NINE, "UTC"));
  const input = screen.getByLabelText<HTMLInputElement>("Scoring opens");
  await waitFor(() => expect(input.value).toBe("2026-12-26T09:00"));
  Object.defineProperty(input, "validity", { configurable: true, value: { badInput: true } });
  fireEvent.change(input, { target: { value: "" } });
  fireEvent.blur(input);
  await new Promise((resolve) => setTimeout(resolve, 5));
  expect(screen.getByRole("alert").textContent).toContain("kept 2026-12-26 09:00");
  expect(input.value).toBe("2026-12-26T09:00");
  return { view, input };
}

describe("a schedule field's refusal line", () => {
  it("goes when the event's zone changes", async () => {
    const { view, input } = await refused();
    view.rerender(field(NINE, "America/Argentina/Buenos_Aires"));
    await waitFor(() => expect(input.value).toBe("2026-12-26T06:00"));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(input.getAttribute("aria-invalid")).toBeNull();
  });

  it("goes when the stored time changes", async () => {
    const { view, input } = await refused();
    view.rerender(field("2026-12-26T10:00:00.000Z", "UTC"));
    await waitFor(() => expect(input.value).toBe("2026-12-26T10:00"));
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
