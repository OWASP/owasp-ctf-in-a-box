import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import AdminInsightsTab, { standingsFilename } from "../admin-insights-tab";

const attachment = 'attachment; filename="team-standings-2026-12-21.csv"';

it("offers the standings download in Insights", () => {
  expect(renderToStaticMarkup(<AdminInsightsTab />)).toContain("Download team standings CSV");
});

it("accepts the dated filename from a complete standings response", () => {
  const headers = new Headers({ "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": attachment });
  expect(standingsFilename({ status: 200, headers })).toBe("team-standings-2026-12-21.csv");
});

it.each([
  [503, "text/csv", attachment],
  [206, "text/csv", attachment],
  [200, "application/json", attachment],
  [200, "text/html", attachment],
  [200, "text/csv", ""],
  [200, "text/csv", 'attachment; filename="challenges-2026-12-21.csv"'],
])("rejects a %i %s response with disposition %s", (status, type, disposition) => {
  const headers = new Headers({ "Content-Type": type });
  if (disposition) headers.set("Content-Disposition", disposition);
  expect(standingsFilename({ status, headers })).toBeNull();
});
