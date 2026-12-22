// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import AdminInsightsTab from "../admin-insights-tab";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("lets the organizer retry a failed standings request and only downloads a successful CSV", async () => {
  const fetchDownload = vi.fn()
    .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
    .mockResolvedValueOnce(new Response("rank,team\n1,Team A\n", {
      headers: { "Content-Disposition": 'attachment; filename="team-standings-2026-12-21.csv"' },
    }));
  vi.stubGlobal("fetch", fetchDownload);
  let filename: string | undefined;
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    filename = this.download;
  });
  render(<AdminInsightsTab />);
  const button = screen.getByRole("button", { name: "Download team standings CSV" });

  fireEvent.click(button);
  expect((await screen.findByRole("alert")).textContent).toContain("Please try again");
  expect(filename).toBeUndefined();

  fireEvent.click(button);
  await waitFor(() => expect(filename).toBe("team-standings-2026-12-21.csv"));
  expect(fetchDownload.mock.calls).toEqual([
    ["/api/admin/metrics?format=teams-csv"],
    ["/api/admin/metrics?format=teams-csv"],
  ]);
  expect(screen.queryByRole("alert")).toBeNull();
});
