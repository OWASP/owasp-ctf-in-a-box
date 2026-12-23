// The board's wiring, not the row's rendering: `catalog` is optional on
// TeamRow, so a board that forgets to pass it still compiles and silently
// drops every challenge list. leaderboard.test.tsx hands TeamRow a catalogue
// itself and cannot see that. A row only opens on a click, which a static
// render can't perform, so TeamRow is wrapped here to render open.
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/image", () => ({
  default: (props: Record<string, unknown>) => {
    // eslint-disable-next-line @next/next/no-img-element
    return <img {...props} alt={(props.alt as string) ?? ""} />;
  },
}));

vi.mock("@/components/leaderboard-team-row", async (importOriginal) => {
  const { TeamRow } = await importOriginal<typeof import("@/components/leaderboard-team-row")>();
  return { TeamRow: (props: Parameters<typeof TeamRow>[0]) => <TeamRow {...props} isOpen /> };
});

import Leaderboard from "@/components/leaderboard";
import { apps } from "@/lib/apps";
import { buildMockCatalog, buildMockEntries, buildMockTeams } from "@/lib/leaderboard/mock-data";
import type { TeamStanding } from "@/lib/leaderboard/types";

const entries = buildMockEntries();
const team = buildMockTeams(entries).find((t) => t.slug === "seg-fault")!;

function boardText(row: TeamStanding): string {
  const html = renderToStaticMarkup(
    <Leaderboard
      data={{
        entries,
        teams: [row],
        catalog: buildMockCatalog(),
        generatedAt: "2026-08-01T00:00:00.000Z",
        capabilities: { apps: true, teams: true, challenges: true },
      }}
      viewerId={null}
      modules={[{ id: "secure-development", title: "Secure Development", blurb: "" }]}
      enabledApps={apps}
    />,
  );
  return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
}

describe("the challenge list in a team's expanded row", () => {
  it("marks solved and open challenges under a bare target breakdown", () => {
    const text = boardText(team);
    expect(text).toContain("Target breakdown");
    expect(text).toMatch(/Login Admin A05 2 ?pt Patched/);
    expect(text).toMatch(/Database Schema A05 3 ?pt Open/);
  });

  it("marks them inside the Secure Development block too", () => {
    const text = boardText({
      ...team,
      modules: {
        "secure-development": {
          points: team.points,
          completed: 9,
          lastActivityAt: null,
          detail: { kind: "secure-development", apps: team.apps ?? {} },
        },
      },
    });
    expect(text).not.toContain("Target breakdown");
    expect(text).toMatch(/Login Admin A05 2 ?pt Patched/);
    expect(text).toMatch(/Database Schema A05 3 ?pt Open/);
  });
});
