// @testing-library/react is not a dependency of this repo and must not be
// added just for this test. TeamCard is a "use client" component but has no
// effects that run during a plain render, so renderToStaticMarkup is enough
// to check markup — same pattern as score-time-chart.test.tsx. useRouter is
// mocked since next/navigation's real hook needs a router context.
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

import TeamCard, {
  ExitConfirm,
  NeedsConfirmError,
  confirmExit,
  postTeam,
  requestExit,
  rosterLabels,
} from "@/components/team-card";

describe("TeamCard", () => {
  it("offers all three ways onto a team when the viewer has none", () => {
    const html = renderToStaticMarkup(
      <TeamCard team={null} writesEnabled maxMembers={4} isCaptain={false} captain={null} joinCode={null} />,
    );
    // Join-by-code field, labeled as a code (not a slug).
    expect(html).toMatch(/join code/i);
    // Create field.
    expect(html).toMatch(/team name/i);
    // One-click team of one (issue #153) — without it the cheapest way to play
    // alone is to invent a team name.
    expect(html).toMatch(/play solo/i);
  });

  it("says a team is REQUIRED, not merely available", () => {
    // A team is now mandatory before anything scores. Copy that reads as an
    // optional extra leaves a contestant wondering later why nothing counted.
    const html = renderToStaticMarkup(
      <TeamCard team={null} writesEnabled maxMembers={4} isCaptain={false} captain={null} joinCode={null} />,
    );
    expect(html).toMatch(/need a team/i);
    expect(html).not.toMatch(/create or join a team to compete/i);
  });

  it("explains a closed registration window instead of rendering forms (issue #217)", () => {
    // The routes are the enforcement; this is so a teamless contestant sent
    // here after registration closed reads why, instead of three forms that
    // refuse them one failed POST at a time.
    const html = renderToStaticMarkup(
      <TeamCard
        team={null}
        writesEnabled
        maxMembers={4}
        isCaptain={false}
        captain={null}
        joinCode={null}
        registrationOpen={false}
      />,
    );
    expect(html).toMatch(/registration is closed/i);
    // The requirement is still stated — closed registration does not read as
    // "teams are optional now".
    expect(html).toMatch(/still required/i);
    expect(html).not.toMatch(/join code/i);
    expect(html).not.toMatch(/play solo/i);
  });

  it("keeps the forms when registration is open, including by default", () => {
    // The prop defaults open, matching the routes' fail-open settings read —
    // a settings blip must not hide the forms from a whole event.
    const html = renderToStaticMarkup(
      <TeamCard team={null} writesEnabled maxMembers={4} isCaptain={false} captain={null} joinCode={null} />,
    );
    expect(html).toMatch(/join code/i);
    expect(html).toMatch(/play solo/i);
    expect(html).not.toMatch(/registration is closed/i);
  });

  it("shows Leave for a non-captain member and hides captain controls", () => {
    const html = renderToStaticMarkup(
      <TeamCard
        team={{ slug: "red-team", name: "Red Team", members: ["alice", "bob"] }}
        writesEnabled
        maxMembers={4}
        isCaptain={false}
        captain="alice"
        joinCode="ab12cd"
      />,
    );
    expect(html).toMatch(/leave team/i);
    expect(html).not.toMatch(/rename/i);
    expect(html).not.toMatch(/transfer/i);
    expect(html).not.toMatch(/regenerate/i);
    expect(html).not.toMatch(/disband/i);
  });

  it("shows rename/remove/transfer/regen/disband controls for the captain", () => {
    const html = renderToStaticMarkup(
      <TeamCard
        team={{ slug: "red-team", name: "Red Team", members: ["alice", "bob", "carol"] }}
        writesEnabled
        maxMembers={4}
        isCaptain
        captain="alice"
        joinCode="ab12cd"
      />,
    );
    expect(html).toMatch(/rename/i);
    expect(html).toMatch(/remove/i);
    expect(html).toMatch(/transfer/i);
    expect(html).toMatch(/regenerate join code/i);
    expect(html).toMatch(/disband team/i);
    // The join code itself is surfaced prominently.
    expect(html).toContain("ab12cd");
  });

  it("gives the input-paired captain buttons a DESIGNED disabled state, not just a fade", () => {
    // The assertion above (`/rename/i` appears in the markup) passed for the
    // entire time this control was unusable. Rename and Transfer are disabled
    // until their field has a value — so disabled is their RESTING state, the
    // one a captain sees on arrival — and they were rendering as
    // `text-zinc-300` at 50% opacity, which stopped reading as a button at
    // all. The bug was reported as "there is no rename option" by someone
    // looking straight at it.
    //
    // Presence is not discoverability. What this pins is that the disabled
    // state is styled deliberately — it keeps a border and a legible text
    // colour — rather than being the enabled style with the contrast taken
    // out of it.
    const html = renderToStaticMarkup(
      <TeamCard
        team={{ slug: "red-team", name: "Red Team", members: ["alice", "bob"] }}
        writesEnabled
        maxMembers={4}
        isCaptain
        captain="alice"
        joinCode="ab12cd"
      />,
    );
    const renameButton = html.slice(0, html.indexOf(">Rename<"));
    const classAttr = renameButton.slice(renameButton.lastIndexOf('class="'));
    expect(classAttr).toMatch(/disabled:border-/);
    expect(classAttr).toMatch(/disabled:text-/);
    expect(classAttr).not.toMatch(/disabled:opacity-50/);
  });
});

// #599: "nothing counts without a team" is false for Secure Development, whose
// PR scores are recorded for their author and count for the team they join.
// The card says so when that module runs, and names no module otherwise.
describe("TeamCard teamless copy follows the modules", () => {
  it("tells a Secure Development event that PRs are kept until the player joins", () => {
    const html = renderToStaticMarkup(
      <TeamCard team={null} writesEnabled maxMembers={4} isCaptain={false} captain={null} joinCode={null} secureDevEnabled />,
    );
    expect(html).toContain("Secure Development PRs are kept and count for the team you join");
    expect(html).not.toContain("before anything you solve counts");
  });

  it("names no module on an event without Secure Development", () => {
    const html = renderToStaticMarkup(
      <TeamCard team={null} writesEnabled maxMembers={4} isCaptain={false} captain={null} joinCode={null} />,
    );
    expect(html).toContain("You need a team before anything you solve counts.");
    expect(html).not.toMatch(/Secure Development/);
  });

  it("keeps the organizer direction when registration is closed, and says PRs are kept", () => {
    const html = renderToStaticMarkup(
      <TeamCard
        team={null}
        writesEnabled
        maxMembers={4}
        isCaptain={false}
        captain={null}
        joinCode={null}
        registrationOpen={false}
        secureDevEnabled
      />,
    );
    expect(html).toMatch(/registration is closed/i);
    expect(html).toContain("find an organizer");
    expect(html).toContain("Secure Development PRs are kept");
    expect(html).not.toContain("before anything you solve counts");
  });

  it("names no module in the closed-registration copy without Secure Development", () => {
    const html = renderToStaticMarkup(
      <TeamCard team={null} writesEnabled maxMembers={4} isCaptain={false} captain={null} joinCode={null} registrationOpen={false} />,
    );
    expect(html).toContain("before anything you solve counts");
    expect(html).not.toMatch(/Secure Development/);
  });
});

// #597: an exit after registration closes comes back 409 + needsConfirm; the
// card shows the warning and resends with confirm: true. No DOM in this
// suite, so the request helper and the confirm block are tested directly.
describe("exits after registration closes (#597)", () => {
  const WARNING = "Registration is closed. You won't be able to join any team again, and your points leave the team.";

  it("postTeam turns a 409 needsConfirm into a NeedsConfirmError carrying the warning", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: WARNING, needsConfirm: true }), { status: 409 }));
    vi.stubGlobal("fetch", fetchMock);
    const err = await postTeam("/leave").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NeedsConfirmError);
    expect((err as Error).message).toBe(WARNING);
    vi.unstubAllGlobals();
  });

  it("postTeam sends confirm: true when asked to", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ team: null }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await postTeam("/remove", { slug: "s", member: "bob", confirm: true });
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(JSON.parse(String(init.body))).toEqual({ slug: "s", member: "bob", confirm: true });
    vi.unstubAllGlobals();
  });

  // The card's exit transition, step by step: the 409 keeps the request,
  // Confirm resends it with confirm: true, Cancel sends nothing more.
  const reply = (status: number, body: Record<string, unknown>) => new Response(JSON.stringify(body), { status });

  it("keeps a refused exit as a pending request instead of sending it again", async () => {
    const fetchMock = vi.fn(async () => reply(409, { error: WARNING, needsConfirm: true }));
    vi.stubGlobal("fetch", fetchMock);
    const outcome = await requestExit("/remove", { slug: "s", member: "bob" }, "Remove bob anyway");
    expect(outcome).toEqual({
      confirm: { message: WARNING, label: "Remove bob anyway", path: "/remove", body: { slug: "s", member: "bob" } },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body))).toEqual({ slug: "s", member: "bob" });
    vi.unstubAllGlobals();
  });

  it("Confirm resends the kept request with confirm: true", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(reply(409, { error: WARNING, needsConfirm: true }))
      .mockResolvedValueOnce(reply(200, { team: null }));
    vi.stubGlobal("fetch", fetchMock);
    const outcome = await requestExit("/leave", {}, "Leave anyway");
    if (!("confirm" in outcome)) throw new Error("expected a pending exit");
    expect(await confirmExit(outcome.confirm)).toEqual({ team: null });
    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit];
    expect(url).toBe("/api/team/leave");
    expect(JSON.parse(String(init.body))).toEqual({ confirm: true });
    vi.unstubAllGlobals();
  });

  it("an exit the server accepts outright needs no confirmation", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(200, { team: null })));
    expect(await requestExit("/leave", {}, "Leave anyway")).toEqual({ done: { team: null } });
    vi.unstubAllGlobals();
  });

  it("any other refusal still throws, with the server's message", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => reply(403, { error: "Only the team captain can do that" })));
    await expect(requestExit("/remove", { slug: "s", member: "bob" }, "x")).rejects.toThrow("Only the team captain can do that");
    vi.unstubAllGlobals();
  });

  it("shows the warning with a confirm and a cancel", () => {
    const html = renderToStaticMarkup(
      <ExitConfirm message={WARNING} confirmLabel="Leave anyway" pending={false} onConfirm={() => {}} onCancel={() => {}} />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("won&#x27;t be able to join any team again");
    expect(html).toContain("Leave anyway");
    expect(html).toContain("Cancel");
  });
});

describe("members sharing a display name", () => {
  const A = "aaaaaaaa-1111-4111-8111-111111111111";
  const B = "bbbbbbbb-2222-4222-8222-222222222222";
  const C = "cccccccc-3333-4333-8333-333333333333";
  const names = { [A]: "Sam", [B]: "sam", [C]: "Ada" };

  it("suffixes a short id only on the names that collide", () => {
    expect(rosterLabels([A, B, C], names)).toEqual(
      new Map([
        [A, "Sam (aaaaaaaa)"],
        [B, "sam (bbbbbbbb)"],
        [C, "Ada"],
      ]),
    );
  });

  it("tells them apart on the roster, the remove buttons and the transfer selector", () => {
    const html = renderToStaticMarkup(
      <TeamCard
        team={{ slug: "red", name: "Red", members: [C, A, B] }}
        writesEnabled
        maxMembers={4}
        isCaptain
        captain={C}
        joinCode="abc123"
        memberNames={names}
      />,
    );
    expect(html).toContain("Sam (aaaaaaaa)");
    expect(html).toContain("sam (bbbbbbbb)");
    expect(html).toContain('aria-label="Remove Sam (aaaaaaaa)"');
    expect(html).toContain('aria-label="Remove sam (bbbbbbbb)"');
    expect(html).toMatch(/<option value="aaaaaaaa-[^"]*">Sam \(aaaaaaaa\)<\/option>/);
    expect(html).not.toContain("Ada (");
  });

  describe("when a display name equals a generated label", () => {
    const D = "dddddddd-4444-4444-8444-444444444444";
    const tricky = { [A]: "Sam", [B]: "Sam", [D]: "Sam (aaaaaaaa)" };

    it("keeps every label distinct", () => {
      const labels = [...rosterLabels([A, B, D], tricky).values()];
      expect(new Set(labels.map((l) => l.toLowerCase())).size).toBe(3);
    });

    it("shows distinct labels on the roster, the remove confirmations and the transfer options", () => {
      const labels = rosterLabels([A, B, D], tricky);
      const html = renderToStaticMarkup(
        <TeamCard
          team={{ slug: "red", name: "Red", members: [C, A, B, D] }}
          writesEnabled
          maxMembers={5}
          isCaptain
          captain={C}
          joinCode="abc123"
          memberNames={{ ...tricky, [C]: "Ada" }}
        />,
      );
      for (const m of [A, B, D]) {
        expect(html).toContain(`aria-label="Remove ${labels.get(m)}"`);
        expect(html).toContain(`<option value="${m}">${labels.get(m)}</option>`);
        expect(html.split(`<bdi>${labels.get(m)}</bdi>`).length - 1).toBe(1);
      }
    });
  });
});


describe("TeamCard solo copy (#828)", () => {
  it("says Play solo makes a team of one that someone can still join", () => {
    const html = renderToStaticMarkup(
      <TeamCard team={null} writesEnabled maxMembers={4} isCaptain={false} captain={null} joinCode={null} />,
    );
    expect(html).toContain("Play solo makes you a team of one, with its own join code");
  });

  it("tells a one-player team it is their own team and the code still works", () => {
    const html = renderToStaticMarkup(
      <TeamCard
        team={{ slug: "alice", name: "alice", members: ["alice"] }}
        writesEnabled
        maxMembers={4}
        isCaptain
        captain="alice"
        joinCode="ab12cd"
      />,
    );
    expect(html).toContain("1 / 4 players");
    expect(html).toContain("re on your own team. Share the join code if someone wants to join you.");
  });

  it("does not suggest sharing the join code while registration is closed", () => {
    const html = renderToStaticMarkup(
      <TeamCard
        team={{ slug: "alice", name: "alice", members: ["alice"] }}
        writesEnabled
        maxMembers={4}
        isCaptain
        captain="alice"
        joinCode="ab12cd"
        registrationOpen={false}
      />,
    );
    expect(html).toContain("1 / 4 players");
    expect(html).not.toContain("Share the join code if someone wants to join you");
  });

  it("does not say it once a second player joins", () => {
    const html = renderToStaticMarkup(
      <TeamCard
        team={{ slug: "red-team", name: "Red Team", members: ["alice", "bob"] }}
        writesEnabled
        maxMembers={4}
        isCaptain
        captain="alice"
        joinCode="ab12cd"
      />,
    );
    expect(html).not.toContain("on your own team");
  });
});
