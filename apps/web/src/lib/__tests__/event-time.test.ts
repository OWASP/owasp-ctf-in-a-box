import { describe, expect, it } from "vitest";
import {
  DEFAULT_EVENT_TIME_ZONE, adminTime, canonicalTimeZone, formatInZone, instantToWall, readWallInput, wallToInstant, zoneLabel,
} from "@/lib/event-time";

// #547: one configured zone for every date the event shows. These run in
// whatever TZ the test process has — every assertion names its zone, so a
// pass here never depends on the host clock's zone.

describe("canonicalTimeZone", () => {
  it("accepts an IANA zone and returns Intl's canonical spelling", () => {
    expect(canonicalTimeZone("America/Argentina/Buenos_Aires")).toBe("America/Argentina/Buenos_Aires");
    expect(canonicalTimeZone("utc")).toBe("UTC");
  });
  it("rejects junk", () => {
    expect(canonicalTimeZone("Mars/Olympus")).toBeNull();
    expect(canonicalTimeZone("")).toBeNull();
    expect(canonicalTimeZone("not a zone")).toBeNull();
    // Intl takes an offset ID ("+05:30") as a zone, but it is not IANA and
    // has no daylight-saving rules: refused, never stored (PR #548 review).
    expect(canonicalTimeZone("+05:30")).toBeNull();
    expect(canonicalTimeZone("-03:00")).toBeNull();
    // An IANA link name stays accepted.
    expect(canonicalTimeZone("US/Eastern")).toBe("US/Eastern");
  });
  it("defaults to UTC", () => {
    expect(DEFAULT_EVENT_TIME_ZONE).toBe("UTC");
  });
});

describe("zoneLabel", () => {
  it("is UTC for the default zone", () => {
    expect(zoneLabel("UTC", Date.parse("2026-10-03T12:00:00Z"))).toBe("UTC");
  });
  it("is the offset for a fixed-offset zone", () => {
    expect(zoneLabel("America/Argentina/Buenos_Aires", Date.parse("2026-10-03T12:00:00Z"))).toBe("GMT-3");
  });
  it("follows daylight saving at the instant shown", () => {
    expect(zoneLabel("America/New_York", Date.parse("2026-07-01T12:00:00Z"))).toBe("GMT-4");
    expect(zoneLabel("America/New_York", Date.parse("2026-12-01T12:00:00Z"))).toBe("GMT-5");
  });
});

describe("formatInZone", () => {
  it("formats the instant on the event's wall clock", () => {
    const opts = { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" } as const;
    expect(formatInZone("2026-10-03T12:00:00Z", "UTC", opts)).toBe("Oct 3, 12:00 PM");
    expect(formatInZone("2026-10-03T12:00:00Z", "America/Argentina/Buenos_Aires", opts)).toBe("Oct 3, 9:00 AM");
  });
});

describe("wall clock <-> instant", () => {
  it("reads a datetime-local value in the event zone, not the host's", () => {
    expect(wallToInstant("2026-10-03T09:00", "America/Argentina/Buenos_Aires")).toBe("2026-10-03T12:00:00.000Z");
    expect(wallToInstant("2026-10-03T09:00", "UTC")).toBe("2026-10-03T09:00:00.000Z");
  });
  it("writes an instant back as the event's wall clock", () => {
    expect(instantToWall("2026-10-03T12:00:00.000Z", "America/Argentina/Buenos_Aires")).toBe("2026-10-03T09:00");
    expect(instantToWall("2026-10-03T12:00:00.000Z", "UTC")).toBe("2026-10-03T12:00");
  });
  it("round-trips on both sides of a DST change", () => {
    for (const wall of ["2026-03-07T10:00", "2026-03-09T10:00", "2026-11-01T00:30", "2026-11-02T10:00"]) {
      expect(instantToWall(wallToInstant(wall, "America/New_York")!, "America/New_York")).toBe(wall);
    }
  });
  // CodeRabbit CLI: just after spring-forward the first estimate uses the
  // pre-change offset and lands an hour late; the one that round-trips wins.
  it("reads a time just after a spring-forward change at its real offset", () => {
    expect(wallToInstant("2026-03-08T03:30", "America/New_York")).toBe("2026-03-08T07:30:00.000Z");
    expect(wallToInstant("2026-03-08T01:30", "America/New_York")).toBe("2026-03-08T06:30:00.000Z");
    expect(wallToInstant("2026-11-01T03:30", "America/New_York")).toBe("2026-11-01T08:30:00.000Z");
  });

  it("lands a time inside a spring-forward gap on a real instant, an hour on", () => {
    // 02:30 does not exist in New York on 2026-03-08: the clock jumps 02:00 -> 03:00.
    const iso = wallToInstant("2026-03-08T02:30", "America/New_York")!;
    expect(instantToWall(iso, "America/New_York")).toBe("2026-03-08T03:30");
  });
  it("reads a time the clock shows twice as the earlier instant, in every zone", () => {
    // The hour repeated when the clock goes back; new Date() on that local
    // clock answers the same three.
    expect(wallToInstant("2026-11-01T01:30", "America/New_York")).toBe("2026-11-01T05:30:00.000Z");
    expect(wallToInstant("2026-10-25T02:30", "Europe/Berlin")).toBe("2026-10-25T00:30:00.000Z");
    expect(wallToInstant("2026-04-05T02:30", "Australia/Sydney")).toBe("2026-04-04T15:30:00.000Z");
    // Lord Howe goes back by 30 minutes, so 01:45 repeats half an hour apart.
    expect(wallToInstant("2026-04-05T01:45", "Australia/Lord_Howe")).toBe("2026-04-04T14:45:00.000Z");
  });

  it("lands a gap time an hour on east of UTC too", () => {
    // 02:30 does not exist in Berlin on 2026-03-29: the clock jumps 02:00 -> 03:00.
    expect(wallToInstant("2026-03-29T02:30", "Europe/Berlin")).toBe("2026-03-29T01:30:00.000Z");
    expect(instantToWall(wallToInstant("2026-10-04T02:30", "Australia/Sydney")!, "Australia/Sydney")).toBe("2026-10-04T03:30");
  });

  it("returns null / empty for empty or malformed input", () => {
    expect(wallToInstant("", "UTC")).toBeNull();
    expect(wallToInstant("tomorrow", "UTC")).toBeNull();
    // Date.UTC would read this year as 1926.
    expect(wallToInstant("0026-10-03T09:00", "UTC")).toBeNull();
    expect(instantToWall(null, "UTC")).toBe("");
    expect(instantToWall("garbage", "UTC")).toBe("");
  });

  it.each([
    ["non-leap Feb 29", "2026-02-29T12:00"],
    ["Feb 30", "2026-02-30T12:00"],
    ["Apr 31", "2026-04-31T12:00"],
    ["month 13", "2026-13-01T12:00"],
    ["month 00", "2026-00-10T12:00"],
    ["day 00", "2026-06-00T12:00"],
    ["hour 25", "2026-06-15T25:00"],
    ["minute 60", "2026-06-15T12:60"],
    ["second 60", "2026-06-15T12:00:60"],
  ])("rejects %s instead of rolling over (%s)", (_label, wall) => {
    expect(wallToInstant(wall, "UTC")).toBeNull();
    expect(readWallInput({ value: wall, validity: { badInput: false } }, "UTC")).toEqual({ kind: "incomplete" });
  });

  it("still converts valid leap day", () => {
    expect(wallToInstant("2024-02-29T12:00", "UTC")).toBe("2024-02-29T12:00:00.000Z");
  });
});

// Admin times: on the event's clock, to the second, with the offset named. A
// minute-only UTC slice made two solves 24 s apart read the same, and its
// "16:26" sat under a header in GMT-3 with nothing saying it was UTC.
describe("adminTime", () => {
  const BA = "America/Argentina/Buenos_Aires";

  it("reads on the event's clock with seconds and the offset", () => {
    expect(adminTime("2026-10-07T16:26:00.000Z", BA)).toBe("10-07 13:26:00 GMT-3");
  });

  it("names UTC when the event has no zone", () => {
    expect(adminTime("2026-10-07T16:26:00.000Z", DEFAULT_EVENT_TIME_ZONE)).toBe("10-07 16:26:00 UTC");
  });

  it("carries the year in its long form", () => {
    expect(adminTime("2026-10-07T16:26:00.000Z", BA, { year: true })).toBe("2026-10-07 13:26:00 GMT-3");
  });

  it("tells apart two instants inside one minute", () => {
    expect(adminTime("2026-10-09T16:59:08.117Z", BA)).not.toBe(adminTime("2026-10-09T16:59:32.544Z", BA));
  });

  it("rolls the date back across midnight on the event's clock", () => {
    expect(adminTime("2026-10-08T01:30:05.000Z", BA)).toBe("10-07 22:30:05 GMT-3");
  });

  it("returns an unparseable value as given rather than inventing a time", () => {
    expect(adminTime("not-a-date", BA)).toBe("not-a-date");
  });
});
