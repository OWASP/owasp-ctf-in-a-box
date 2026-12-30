// The hint price as contestants read it. A price of 0 is a valid /admin
// setting (hints are free), so no label may quote a charge for it; a price of
// 1 is singular.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { hintBalanceTag, hintConfirmCopy, hintPricePhrase, hintPriceTag, hintRepricedCopy } from "@/lib/hint-defaults";
import { SECURE_DEVELOPMENT_DEF } from "@/lib/module-defs/secure-development";
import type { FaqContext } from "@/lib/modules";

describe("hint price wording", () => {
  it("calls a price of 0 free, never −0", () => {
    expect(hintPriceTag(0)).toBe("free");
    expect(hintPricePhrase(0)).toBe("free");
    expect(hintConfirmCopy(0)).toBe("Confirm: reveal this free hint.");
    expect(hintRepricedCopy(0)).toBe("This hint is now free. Confirm again to reveal it.");
  });

  it("is singular at 1", () => {
    expect(hintPriceTag(1)).toBe("−1 pt");
    expect(hintPricePhrase(1)).toBe("1 point");
    expect(hintConfirmCopy(1)).toBe("Confirm: spend 1 point on this hint.");
    expect(hintRepricedCopy(1)).toBe("This hint now costs 1 point. Confirm again to buy it at the new price.");
  });

  it("is plural above 1", () => {
    expect(hintPriceTag(10)).toBe("−10 pts");
    expect(hintPricePhrase(10)).toBe("10 points");
    expect(hintConfirmCopy(10)).toBe("Confirm: spend 10 points on this hint.");
  });
});

// The points left after a purchase, printed beside the charge: singular at 1,
// and grouped like every other score on the site.
describe("the balance after a hint purchase", () => {
  it("is singular at 1", () => {
    expect(hintBalanceTag(1)).toBe("1 pt left");
  });

  it("is plural at 0 and above 1", () => {
    expect(hintBalanceTag(0)).toBe("0 pts left");
    expect(hintBalanceTag(40)).toBe("40 pts left");
  });

  it("groups thousands the way the leaderboard does", () => {
    expect(hintBalanceTag(1250)).toBe("1,250 pts left");
  });
});

describe("the Secure Development FAQ's hint answer", () => {
  const answer = (hintCost: number) => {
    const faq = SECURE_DEVELOPMENT_DEF.faq!({ hintCost, githubOrg: "org" } as unknown as FaqContext);
    const all = Object.values(faq).flat() as { q: string; a: unknown }[];
    return String(all.find((e) => e.q === "Are there hints?")?.a);
  };

  it("says hints are free at a price of 0, and quotes no deduction", () => {
    expect(answer(0)).toContain("Hints are free");
    expect(answer(0)).not.toMatch(/0 points|save them/);
  });

  it("quotes the price otherwise", () => {
    expect(answer(10)).toContain("costs 10 points off your total");
    expect(answer(1)).toContain("costs 1 point off your total");
  });
});

describe("the challenge grid's hint price", () => {
  const src = readFileSync(fileURLToPath(new URL("../../components/challenge-grid.tsx", import.meta.url)), "utf8");

  it("keeps a price of 0 from /api/hints rather than falling back to the default", () => {
    expect(src).not.toMatch(/Number\(data\.cost\)\s*\|\|/);
    expect(src).toMatch(/typeof data\.cost === "number"/);
  });

  it("words the points spent on hints through hintPriceTag, so one point reads −1 pt", () => {
    expect(src).toMatch(/\{hintPriceTag\(spent\)\} spent on hints/);
    expect(src).not.toMatch(/−\{spent\} pts/);
  });
});

// The hint penalty beside a score is POINTS spent, not a count of hints: one
// 10-point hint once read "−10 hints", and one 1-point hint "−1 hints".
describe.each([
  ["components/progress/progress-row.tsx", "hints"],
  ["components/team-progress.tsx", "standing.hintPenalty"],
  ["components/leaderboard-rows.tsx", "entry.hintPenalty"],
])("the hint penalty in %s", (file, expr) => {
  const src = readFileSync(fileURLToPath(new URL(`../../${file}`, import.meta.url)), "utf8");
  const escaped = expr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  it("words the points through hintPriceTag", () => {
    expect(src).toMatch(new RegExp(`\\{hintPriceTag\\(${escaped}\\)\\} on hints`));
  });

  it("never prints the points as a count of hints", () => {
    expect(src).not.toMatch(/−\{[^}]+\} hints/);
  });
});
