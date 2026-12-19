import { describe, expect, it } from "vitest";
import { pointsPhrase, pointsTag } from "@/lib/points-label";

describe("one item's points", () => {
  it("is singular at 1", () => {
    expect(pointsTag(1)).toBe("1 pt");
    expect(pointsPhrase(1)).toBe("1 point");
  });

  it("is plural at 0 and above 1", () => {
    expect(pointsTag(0)).toBe("0 pts");
    expect(pointsTag(50)).toBe("50 pts");
    expect(pointsPhrase(0)).toBe("0 points");
    expect(pointsPhrase(50)).toBe("50 points");
  });

  it("groups thousands like every score on the site", () => {
    expect(pointsTag(1500)).toBe("1,500 pts");
    expect(pointsPhrase(100000)).toBe("100,000 points");
  });
});
