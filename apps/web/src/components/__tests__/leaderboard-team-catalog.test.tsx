// The board's wiring, not the row's rendering: `catalog` is optional on
// TeamRow, so a board that forgets to pass it still compiles and silently
// drops every challenge list. leaderboard.test.tsx hands TeamRow a catalogue
// itself and cannot see that. A row only opens on a click, which a static
// render can't perform, so TeamRow is wrapped here to render open.
import { expect, it, vi } from "vitest";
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
import type { LeaderboardData } from "@/lib/leaderboard/types";

it("lists a team's solved and open challenges under each target", () => {
  const board: LeaderboardData = {
    entries: [],
    teams: [
      {
        rank: 1,
        slug: "red-team",
        name: "Red Team",
        captain: "id-alice",
        points: 10,
        members: ["id-alice"],
        apps: {
          "juice-shop": { app: "juice-shop", points: 10, maxPoints: 15, patched: 1, total: 2, solvedIds: ["login-admin"] },
        },
      },
    ],
    catalog: {
      "juice-shop": [
        { key: "login-admin", name: "Login Admin", points: 10, owasp: "A05" },
        { key: "reflected-xss", name: "Reflected XSS", points: 5, owasp: "A05" },
      ],
    },
    generatedAt: "2026-08-01T00:00:00.000Z",
    capabilities: { apps: true, teams: true, challenges: true },
  };

  const html = renderToStaticMarkup(
    <Leaderboard
      data={board}
      viewerId={null}
      modules={[{ id: "secure-development", title: "Secure Development", blurb: "" }]}
      enabledApps={apps}
    />,
  );
  const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

  expect(text).toMatch(/Login Admin (?:(?!Reflected XSS).)*Patched/);
  expect(text).toMatch(/Reflected XSS (?:(?!Login Admin).)*Open/);
});
