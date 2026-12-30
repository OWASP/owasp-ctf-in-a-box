// HintRevealButton (hint-reveal-button.tsx) is the single challenge page's paid-hint
// control on flags/[id]: its reveal-request `app` field is the caller's `app`
// prop, never a hardcoded target.
//
// SOURCE-level assertions, same reasoning as focus-management.test.ts: the
// component is a "use client" control whose click handler fires a `fetch` —
// this repo renders with `renderToStaticMarkup` and has no DOM/testing-library
// environment (team-card.test.tsx's standing decision), so there is no click
// to dispatch and nothing in the static markup that reveals the POST body.
// What IS checkable, and what actually regresses if this component reverts to
// a single hardcoded target, is the source of the request itself.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

const renderState = vi.hoisted(() => ({ value: "idle" as "idle" | "confirm" | "pending" }));
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: (initial: unknown) => {
      const [value, setValue] = actual.useState(initial);
      return [initial === "idle" ? renderState.value : value, setValue];
    },
  };
});

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));

import HintRevealButton from "../hint-reveal-button";

const src = readFileSync(fileURLToPath(new URL("../hint-reveal-button.tsx", import.meta.url)), "utf8");

describe("HintRevealButton posts the target app in its reveal request", () => {
  it("builds the POST body from the app prop", () => {
    // The ladder level and the client-confirmed price ride along too:
    // the server re-checks the quote before charging.
    expect(src).toMatch(/body:\s*JSON\.stringify\(\{\s*app,\s*id,\s*level,\s*quotedCost:\s*price\s*\}\)/);
  });

  it.each(["classic"] as const)('never hardcodes app: "%s"', (app) => {
    expect(src).not.toMatch(new RegExp(`app:\\s*"${app}"`));
  });
});

// #550: a paid reveal is irreversible, so it must not fire on the first click.
// The control confirms first (idle → confirm → reveal), mirroring the in-row
// `hint-button.tsx` chip, and then acknowledges the deduction so the contestant
// is not left to discover the −cost silently on the leaderboard later. These
// are SOURCE-level assertions for the same reason as the suite above: no DOM.
describe("HintRevealButton confirms before charging and acknowledges the cost (#550)", () => {
  it("opens a confirm step on the first press rather than revealing immediately", () => {
    // The idle button moves to the confirm state; it must NOT call reveal() directly.
    expect(src).toMatch(/onClick=\{\(\) => setState\("confirm"\)\}/);
  });

  it("only fires the reveal request from the confirm step, never the idle button", () => {
    // reveal() is the handler for the confirm button, reached after the gate
    // above. Asserting it is wired EXACTLY once is the negative half: a second
    // `onClick={reveal}` (e.g. retained on the idle button) would make the
    // first press charge immediately and fail this count.
    expect(src).toMatch(/state === "confirm"/);
    expect((src.match(/onClick=\{reveal\}/g) ?? []).length).toBe(1);
  });

  it("offers a cancel that returns to idle without charging", () => {
    // Scoped to the Cancel button's own handler — a bare `setState("idle")`
    // also appears on the error paths, so matching that alone would stay green
    // even if the Cancel control were deleted.
    expect(src).toMatch(/onClick=\{\(\) => setState\("idle"\)\}/);
    expect(src).toMatch(/>\s*Cancel\s*</);
  });

  it("acknowledges the points spent only when the reveal actually deducted points", () => {
    // Uses the server's charged amount, and shows it only when a POSITIVE
    // deduction happened — a preview (dryRun), an already-owned reveal, and a
    // configured cost of 0 all charge nothing and must not render "−0 pts".
    expect(src).toMatch(/\{hintPriceTag\(chargedCost\)\} spent/);
    expect(src).not.toMatch(/−\{chargedCost\}/);
    expect(src).toMatch(/chargedCost !== null/);
    expect(src).toMatch(/deducted > 0/);
    expect(src).toMatch(/data\.dryRun/);
    expect(src).toMatch(/data\.alreadyOwned/);
  });

  // #553 (the "resulting score" deferred from #550): the ack also says what is
  // left, from the server's post-charge `balance` — only alongside a real
  // deduction, since a preview or re-view moved nothing. Worded as "N pts
  // left", not "your score is now N": the figure is the balance AT THE
  // CHARGE — a solve landing between the fold and the charge is not in it
  // (awards do not bump the score revision, by design), so it is a lower
  // bound; the page refresh that follows shows the live figure.
  it("acknowledges the points left next to the deduction, from the server's balance", () => {
    expect(src).toMatch(/typeof data\.balance === "number"/);
    expect(src).toMatch(/\{hintBalanceTag\(balance\)\}/);
    expect(src).not.toMatch(/\{balance\} pts left/);
    expect(src).not.toMatch(/your score is now/);
    // Never shown without a deduction: the balance state is set inside the
    // same positive-deduction branch that sets chargedCost.
    expect(src).toMatch(/deducted > 0 && typeof data\.balance === "number" \? data\.balance : null/);
  });

  // Contestant secrecy boundary: a refused reveal renders the server's error
  // and nothing else. The text state is set only inside the `res.ok` branch,
  // and the else-branch touches only the error — so a 403 body can never
  // put anything but its message on the page.
  it("renders only the error on a refused reveal — the text state is set from an ok response alone", () => {
    expect(src).toMatch(/if \(res\.ok && typeof data\.hint === "string"\) \{/);
    const okBranch = src.slice(src.indexOf('if (res.ok && typeof data.hint === "string") {'), src.indexOf("} else {"));
    const elseBranch = src.slice(src.indexOf("} else {"), src.indexOf("} catch {"));
    expect(okBranch).toContain("setText(data.hint)");
    expect(elseBranch).not.toMatch(/setText|setChargedCost|setBalance/);
    expect(elseBranch).toMatch(/setError\(/);
    expect((src.match(/setText\(/g) ?? []).length).toBe(1);
  });

  it("restores focus to the idle button when Cancel or a failed reveal returns to idle", () => {
    // The confirm pair unmounts on the way back to idle; without this the
    // focus fixup rule drops focus on <body>. Guarded so the first mount
    // (initial idle) does not steal focus.
    expect(src).toMatch(/ref=\{idleRef\}/);
    expect(src).toMatch(/idleRef\.current\?\.focus\(\)/);
    expect(src).toMatch(/prevState/);
  });
});

// #557: the price on the confirm button is the price charged, or nothing is.
// The request carries the price the contestant saw; a 409 from the route
// means it changed, so the control takes the new price and asks again.
describe("HintRevealButton charges only the price it showed (#557)", () => {
  it("sends the price on the button as the quoted cost", () => {
    expect(src).toMatch(/quotedCost:\s*price/);
  });

  it("shows the price from state, so a changed price is what the button then says", () => {
    expect(src).toMatch(/useState\(cost\)/);
    expect(src).toMatch(/Confirm \(\{hintPriceTag\(price\)\}\)/);
    expect(src).not.toMatch(/hintPriceTag\(cost\)/);
  });

  it("on a 409 with a price, takes the new price and returns to the confirm step", () => {
    expect(src).toMatch(/res\.status === 409 && typeof data\.cost === "number"/);
    expect(src).toMatch(/setPrice\(data\.cost\)/);
    expect(src).toMatch(/setState\("confirm"\)/);
  });
});

// A source-level assertion can pass while the confirmation's screen-reader
// sentence says "spend  points". Render both states with the state hook
// pinned so the amount the contestant is told they will spend is asserted.
describe("HintRevealButton renders the price it charges", () => {
  const props = { app: "classic" as const, id: "c1", level: 2, cost: 25 };

  beforeEach(() => {
    renderState.value = "idle";
  });

  it("renders the price on the idle button", () => {
    const html = renderToStaticMarkup(createElement(HintRevealButton, props));
    expect(html).toContain("Reveal hint (−25 pts)");
  });

  it("renders the price in the visible and screen-reader confirmation", () => {
    renderState.value = "confirm";
    const html = renderToStaticMarkup(createElement(HintRevealButton, props));
    expect(html).toContain("Confirm (−25 pts)");
    expect(html).toContain("Confirm: spend 25 points on this hint.");
    expect(html).not.toContain("spend  points");
  });
});
