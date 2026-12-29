// The profile page's team scoring panel. Same static-render pattern as
// team-card.test.tsx — presentational Server Component, no effects. These
// pins are about VISIBLE properties, not string presence for its own sake:
// every member must get a row (zeros included), the dedupe note must appear
// exactly when member points exceed the team total, and each module's
// contribution must use that module's own noun.
import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

import TeamProgress from "@/components/team-progress";
import type { LeaderboardEntry, TeamStanding } from "@/lib/leaderboard/types";

const standing: TeamStanding = {
  rank: 2,
  slug: "null-terminators",
  name: "Null Terminators",
  captain: "id-alice",
  points: 120,
  members: ["id-alice", "id-bob"],
};

/** A roster row whose id differs from its name, so rendering the id shows. */
function member(name: string, entry: LeaderboardEntry | null, image: string | null = null) {
  return { playerId: `id-${name}`, name, image, entry };
}

function entry(name: string, points: number, modules?: LeaderboardEntry["modules"]): LeaderboardEntry {
  return {
    rank: 0,
    playerId: `id-${name}`,
    name,
    image: null,
    team: "null-terminators",
    points,
    patched: 0,
    failed: 0,
    total: 0,
    apps: {},
    updatedAt: null,
    modules,
  };
}

describe("TeamProgress", () => {
  it("renders the team total, rank, and one row per member with their own points", () => {
    const html = renderToStaticMarkup(
      <TeamProgress
        standing={standing}
        memberEntries={[
          member("alice", entry("alice", 90)),
          member("bob", entry("bob", 60)),
        ]}
        viewerId="id-bob"
      />,
    );
    expect(html).toContain("Team progress");
    expect(html).toContain("#2");
    expect(html).toContain("120 pts");
    expect(html).toContain("alice");
    expect(html).toContain("bob");
    expect(html).toContain("90");
    expect(html).toContain("60");
    // Role markers: the viewer and the captain are both labelled.
    expect(html).toContain("you");
    expect(html).toContain("captain");
  });

  it("shows each member's name and profile image, never the id or a GitHub avatar URL", () => {
    const html = renderToStaticMarkup(
      <TeamProgress
        standing={standing}
        memberEntries={[member("Alice A", entry("Alice A", 90), "https://img.example/alice.png"), member("bob", null)]}
        viewerId="id-bob"
      />,
    );
    expect(html).toContain("Alice A");
    expect(html).toContain('src="https://img.example/alice.png"');
    expect(html).not.toContain("id-Alice A");
    expect(html).not.toContain(">id-bob<");
    expect(html).not.toContain("avatars.githubusercontent.com");
  });

  it("says out loud that shared solves count once when member points exceed the team total", () => {
    const html = renderToStaticMarkup(
      <TeamProgress
        standing={standing}
        memberEntries={[
          member("alice", entry("alice", 90)),
          member("bob", entry("bob", 60)),
        ]}
        viewerId="id-alice"
      />,
    );
    // 90 + 60 = 150 > 120: the union folded shared solves.
    expect(html).toContain("150");
    expect(html).toContain("banks each solve once");
  });

  it("omits the dedupe note when nothing was double-solved", () => {
    const html = renderToStaticMarkup(
      <TeamProgress
        standing={standing}
        memberEntries={[
          member("alice", entry("alice", 90)),
          member("bob", entry("bob", 30)),
        ]}
        viewerId="id-alice"
      />,
    );
    expect(html).not.toContain("banks each");
  });

  it("still lists a member with no scored activity, at zero", () => {
    const html = renderToStaticMarkup(
      <TeamProgress
        standing={standing}
        memberEntries={[
          member("alice", entry("alice", 120)),
          member("bob", null),
        ]}
        viewerId="id-alice"
      />,
    );
    expect(html).toContain("bob");
    expect(html).toContain(">0<");
  });

  it("describes each module's contribution in that module's own noun", () => {
    const html = renderToStaticMarkup(
      <TeamProgress
        standing={standing}
        memberEntries={[
          member(
            "alice",
            entry("alice", 90, {
              "secure-development": {
                points: 40,
                completed: 4,
                lastActivityAt: null,
                detail: { kind: "secure-development", apps: {} },
              },
              quiz: {
                points: 50,
                completed: 5,
                lastActivityAt: null,
                detail: { kind: "quiz", answered: 5, total: 10, points: 50 },
              },
            }),
          ),
        ]}
        viewerId="id-alice"
      />,
    );
    expect(html).toContain("4 patched");
    expect(html).toContain("5 answered");
  });
});

// #591: the profile panel shows the team's organizer adjustment beside its
// total, like the hint marker.
describe("TeamProgress adjustment marker (#591)", () => {
  it("shows the signed adjustment", () => {
    const html = renderToStaticMarkup(
      <TeamProgress standing={{ ...standing, adjustment: -25 }} memberEntries={[]} viewerId="id-bob" />,
    );
    expect(html).toContain("−25 adjustment");
  });

  it("omits the dedupe note when only a negative adjustment drops the team total below the member sum", () => {
    const html = renderToStaticMarkup(
      <TeamProgress
        standing={{ ...standing, points: 120, adjustment: -30 }}
        memberEntries={[
          member("alice", entry("alice", 90)),
          member("bob", entry("bob", 60)),
        ]}
        viewerId="id-alice"
      />,
    );
    expect(html).toContain("−30 adjustment");
    expect(html).not.toContain("banks each solve once");
  });

  it("still shows the dedupe note when a positive adjustment lifts the team total above the member sum", () => {
    const html = renderToStaticMarkup(
      <TeamProgress
        standing={{ ...standing, points: 170, adjustment: 50 }}
        memberEntries={[
          member("alice", entry("alice", 90)),
          member("bob", entry("bob", 60)),
        ]}
        viewerId="id-alice"
      />,
    );
    // Gross team solve total is 120 vs. 150 member sum before the +50 bonus.
    expect(html).toContain("150");
    expect(html).toContain("120");
    expect(html).toContain("banks each solve once");
  });

  it("omits the dedupe note when a member's hint penalty floored their score at 0 without shared solves", () => {
    const aliceEntry: LeaderboardEntry = {
      ...entry("alice", 0, {
        quiz: { points: 10, completed: 1, lastActivityAt: null, detail: { kind: "quiz", answered: 1, total: 5, points: 10 } },
      }),
      hintPenalty: 20,
    };
    const html = renderToStaticMarkup(
      <TeamProgress
        standing={{ ...standing, points: 90, hintPenalty: 20 }}
        memberEntries={[
          member("alice", aliceEntry),
          member("bob", entry("bob", 100)),
        ]}
        viewerId="id-alice"
      />,
    );
    // Disjoint gross solves: 10 + 100 = 110; team gross = 90 + 20 = 110.
    expect(html).not.toContain("banks each solve once");
  });

  it("omits the dedupe note when a negative adjustment floors the team total at 0 and modules are absent", () => {
    const html = renderToStaticMarkup(
      <TeamProgress
        standing={{ ...standing, points: 0, adjustment: -200 }}
        memberEntries={[
          member("alice", entry("alice", 90)),
          member("bob", entry("bob", 60)),
        ]}
        viewerId="id-alice"
      />,
    );
    expect(html).not.toContain("banks each solve once");
  });

  it("omits the dedupe note when a hint penalty floors a member at 0 without complete module totals", () => {
    const aliceEntry: LeaderboardEntry = {
      ...entry("alice", 0),
      hintPenalty: 20,
    };
    const html = renderToStaticMarkup(
      <TeamProgress
        standing={{ ...standing, points: 90, hintPenalty: 20 }}
        memberEntries={[
          member("alice", aliceEntry),
          member("bob", entry("bob", 100)),
        ]}
        viewerId="id-alice"
      />,
    );
    expect(html).not.toContain("banks each solve once");
  });
});
