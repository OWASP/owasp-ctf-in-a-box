// Discord message builders (#590). Pure — no mocks. The structural
// invariants are what these pin: every message suppresses mentions, and the
// escape layer neutralises control characters, mention syntax AND Markdown
// (masked links included) in organizer/contestant-supplied text.

import { describe, expect, it } from "vitest";
import {
  buildFirstBloodMessage,
  buildLifecycleMessage,
  buildReleaseMessage,
  buildTestMessage,
  escapeForDiscord,
  RELEASE_ITEMS_MAX,
  siteLink,
  type DiscordMessage,
} from "@/lib/announce/messages";

const all = (): DiscordMessage[] => [
  buildTestMessage("Test Event"),
  buildFirstBloodMessage({ challengeTitle: "T", points: 100, who: "who", url: "https://x/flags/t" }),
  buildLifecycleMessage({ kind: "launch", eventName: "E" }),
  buildLifecycleMessage({ kind: "pause", eventName: "E" }),
  buildLifecycleMessage({ kind: "resume", eventName: "E" }),
  buildLifecycleMessage({ kind: "close", eventName: "E", url: "https://x/leaderboard" }),
  buildReleaseMessage({ items: [{ title: "T", category: "Web", points: 100 }], lockedSteps: 1, boardUrl: "https://x/flags" }),
  buildLifecycleMessage({ kind: "milestone", eventName: "E", timeLeft: "1h 0m" }),
];

describe("builders", () => {
  it("every message suppresses ALL mentions, structurally", () => {
    for (const message of all()) {
      expect(message.allowed_mentions).toEqual({ parse: [] });
    }
  });

  it("every message carries at least one embed", () => {
    for (const message of all()) expect(message.embeds.length).toBeGreaterThan(0);
  });

  it("includes the url field in the embed only when provided", () => {
    const withUrl = buildFirstBloodMessage({ challengeTitle: "T", points: 100, who: "Alice", url: "https://ctf.example/flags/t" });
    expect(withUrl.embeds[0].url).toBe("https://ctf.example/flags/t");

    const withoutUrl = buildFirstBloodMessage({ challengeTitle: "T", points: 100, who: "Alice" });
    expect("url" in withoutUrl.embeds[0]).toBe(false);
  });
});

describe("escapeForDiscord", () => {
  it("neutralises @everyone and @here with a zero-width space", () => {
    const m = buildFirstBloodMessage({ challengeTitle: "@everyone look", points: 1, who: "@here", url: "u" });
    const text = JSON.stringify(m);
    expect(text).not.toMatch(/@everyone/);
    expect(text).not.toMatch(/@here/);
  });

  it("neutralises raw user/role/channel mention syntax", () => {
    const m = buildFirstBloodMessage({ challengeTitle: "hi <@123> <#456> <@&789>", points: 1, who: "w", url: "u" });
    const text = JSON.stringify(m);
    expect(text).not.toContain("<@123>");
    expect(text).not.toContain("<#456>");
    expect(text).not.toContain("<@&789>");
  });

  it("strips control characters and caps length", () => {
    const nul = String.fromCharCode(0);
    const m = buildFirstBloodMessage({ challengeTitle: `a${nul}b${"x".repeat(300)}`, points: 1, who: "w", url: "u" });
    const desc = m.embeds[0].description ?? "";
    expect(desc).not.toContain(nul);
    // The builder's escape cap bounds the title run inside the description.
    const run = desc.match(/x+/)?.[0] ?? "";
    expect(run.length).toBeLessThanOrEqual(120);
  });

  it("neutralises a masked link: a team named [text](https://…) cannot render as a clickable link", () => {
    const m = buildFirstBloodMessage({
      challengeTitle: "web-1",
      points: 10,
      who: "[Claim your prize](https://evil.example)",
      url: "https://example.test/flags/web-1",
    });
    const desc = m.embeds[0].description ?? "";
    // No Markdown link target survives, and the URL is unlinked outright.
    expect(desc).not.toMatch(/\[[^\]]*\]\(https?:\/\//);
    expect(desc).not.toMatch(/https?:\/\//);
    // The bracket/paren characters themselves are backslash-escaped, so even
    // the literal text cannot re-form a link after Discord renders it.
    expect(desc).toContain("\\[");
    expect(desc).toContain("\\]\\(");
  });

  it("backslash-escapes Markdown so untrusted text cannot reformat the announcement", () => {
    const escaped = escapeForDiscord("**bold** ||spoiler|| `code` ~~strike~~ >quote #hdr |pipe|");
    expect(escaped).toBe("\\*\\*bold\\*\\* \\|\\|spoiler\\|\\| \\`code\\` \\~\\~strike\\~\\~ \\>quote \\#hdr \\|pipe\\|");
  });

  it("does not leave half an escape pair when truncating", () => {
    // Every character escapes to two, so a naive slice lands on a backslash.
    const escaped = escapeForDiscord("*".repeat(300), 120);
    expect(escaped.length).toBeLessThanOrEqual(120);
    expect(escaped.endsWith("\\…")).toBe(false);
    expect(escaped.endsWith("…")).toBe(true);
  });

  it("leaves ordinary text (a normal team name) readable — no gratuitous escapes", () => {
    expect(escapeForDiscord("Team One")).toBe("Team One");
  });
});

describe("release and close messages (#906)", () => {
  it("names each open challenge and only counts locked story steps", () => {
    const m = buildReleaseMessage({
      items: [
        { title: "Login bypass", category: "Web", points: 200 },
        { title: "Weak RSA", category: "Crypto", points: 300 },
      ],
      lockedSteps: 2,
      boardUrl: "https://ctf.example.org/flags",
    });
    const embed = m.embeds[0];
    expect(embed.title).toBe("New challenges released");
    expect(embed.url).toBe("https://ctf.example.org/flags");
    expect(embed.description).toBe(
      ["**Login bypass** · Web · 200 pts", "**Weak RSA** · Crypto · 300 pts", "+2 new story steps"].join("\n"),
    );
  });

  it("a wave of one locked step is a single count and nothing else", () => {
    const embed = buildReleaseMessage({ items: [], lockedSteps: 1 }).embeds[0];
    expect(embed.title).toBe("New challenge released");
    expect(embed.description).toBe("+1 new story step");
    expect(embed.url).toBeUndefined();
  });

  it("caps a large wave and escapes organizer text", () => {
    const items = Array.from({ length: RELEASE_ITEMS_MAX + 3 }, (_, i) => ({ title: `[x](https://evil) ${i}`, category: "@everyone", points: i }));
    const description = buildReleaseMessage({ items, lockedSteps: 0 }).embeds[0].description ?? "";
    expect(description.split("\n")).toHaveLength(RELEASE_ITEMS_MAX + 1);
    expect(description).toContain("+3 more challenges");
    expect(description).not.toContain("](https://");
    expect(description).not.toContain("@everyone");
  });

  it("says scoring is closed and links the leaderboard", () => {
    const embed = buildLifecycleMessage({ kind: "close", eventName: "Event", url: "https://x/leaderboard" }).embeds[0];
    expect(embed.title).toBe("Scoring is closed");
    expect(embed.description).toContain("leaderboard");
    expect(embed.url).toBe("https://x/leaderboard");
  });

  it("builds site links only from an http(s) origin", () => {
    expect(siteLink("https://ctf.example.org/some/path", "/leaderboard")).toBe("https://ctf.example.org/leaderboard");
    expect(siteLink(undefined, "/flags")).toBeUndefined();
    expect(siteLink("javascript:alert(1)", "/flags")).toBeUndefined();
    expect(siteLink("not a url", "/flags")).toBeUndefined();
  });
});
