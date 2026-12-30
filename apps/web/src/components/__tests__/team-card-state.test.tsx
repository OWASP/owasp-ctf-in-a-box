// @vitest-environment happy-dom
// The profile page keeps one TeamCard mounted while the viewer changes teams
// or join codes, so these drive the real card through its props and buttons.
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
}));

import TeamCard from "@/components/team-card";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  writeText = vi.fn(async () => undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

type Props = ComponentProps<typeof TeamCard>;

const teamOf = (slug: string) => ({ slug, name: slug, members: ["alice"] });
/** What the page passes for alice on `slug`, or on no team. */
const on = (slug: string | null, joinCode: string | null = null): Props => ({
  team: slug ? teamOf(slug) : null,
  writesEnabled: true,
  maxMembers: 4,
  isCaptain: slug !== null,
  captain: slug ? "alice" : null,
  joinCode,
});

const show = (props: Props) => act(() => root.render(<TeamCard {...props} />));
const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === label);
async function click(label: string) {
  const target = button(label);
  expect(target, `no "${label}" button`).toBeDefined();
  await act(async () => target!.click());
}
const serverReplies = (body: object) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })));

describe("TeamCard across teams and join codes", () => {
  it("does not open the next team on the last one's disband confirmation", async () => {
    show(on("red", "RED111"));
    await click("Disband team");
    serverReplies({ ok: true });
    await click("Confirm disband");
    show(on(null));
    show(on("blue", "BLU111"));
    expect(button("Confirm disband")).toBeUndefined();
    expect(button("Disband team")).toBeDefined();
  });

  it("shows the next team's join code, not one regenerated on the last team", async () => {
    show(on("red", "RED111"));
    serverReplies({ code: "RED222" });
    await click("Regenerate join code");
    expect(container.textContent).toContain("RED222"); // before the refresh lands
    show(on("red", "RED222"));
    show(on(null));
    show(on("blue", "BLU111"));
    expect(container.textContent).toContain("BLU111");
    expect(container.textContent).not.toContain("RED222");
    await click("Copy invite link");
    expect(writeText).toHaveBeenLastCalledWith(expect.stringMatching(/\/join\/BLU111$/));
  });

  it("follows a code another captain regenerates later on the same team", async () => {
    show(on("red", "RED111"));
    serverReplies({ code: "RED222" });
    await click("Regenerate join code");
    show(on("red", "RED222"));
    show(on("red", "RED333"));
    expect(container.textContent).toContain("RED333");
    expect(container.textContent).not.toContain("RED222");
  });

  it("keeps a regenerated code when the refresh could not read the team's code", async () => {
    show(on("red", "RED111"));
    serverReplies({ code: "RED222" });
    await click("Regenerate join code");
    show(on("red", null));
    expect(container.textContent).toContain("RED222");
    expect(button("Copy invite link")).toBeDefined();
  });

  it("does not go back to a replaced code when a later refresh could not read the code", async () => {
    show(on("red", "RED111"));
    serverReplies({ code: "RED222" });
    await click("Regenerate join code");
    show(on("red", "RED333")); // another captain's
    show(on("red", null));
    expect(container.textContent).toContain("RED333");
    expect(container.textContent).not.toContain("RED222");
    await click("Copy invite link");
    expect(writeText).toHaveBeenLastCalledWith(expect.stringMatching(/\/join\/RED333$/));
  });

  it.each(["during", "after"])("does not go back to a replaced code when its refresh lands %s a second regenerate", async (when) => {
    show(on("red", "RED111"));
    serverReplies({ code: "RED222" });
    await click("Regenerate join code");

    let answer!: (res: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))));
    await click("Regenerate join code");
    if (when === "during") show(on("red", "RED222"));
    await act(async () => answer(new Response(JSON.stringify({ code: "RED333" }), { status: 200 })));
    if (when === "after") show(on("red", "RED222"));
    expect(container.textContent).toContain("RED333");
    expect(container.textContent).not.toContain("RED222");
    await click("Copy invite link");
    expect(writeText).toHaveBeenLastCalledWith(expect.stringMatching(/\/join\/RED333$/));

    show(on("red", "RED444")); // another captain's, later
    expect(container.textContent).toContain("RED444");
  });

  it("stops saying the link is copied once the code changes", async () => {
    show(on("red", "RED111"));
    await click("Copy invite link");
    expect(button("Link copied")).toBeDefined();
    serverReplies({ code: "RED222" });
    await click("Regenerate join code");
    expect(button("Link copied")).toBeUndefined();
    await click("Copy invite link");
    expect(button("Link copied")).toBeDefined();
  });
});
