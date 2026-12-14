// How the delivery sweeps split outbox entries into Discord POSTs (#906):
// the embed count, the combined embed text, and one embed per URL. Pure.

import { describe, expect, it } from "vitest";
import { embedTextLength, PACK_EMBED_TEXT, PACK_EMBEDS, packBatches } from "@/lib/announce/pack";
import type { DiscordEmbed } from "@/lib/announce/messages";

type Item = { id: string; embeds: DiscordEmbed[] };
const item = (id: string, ...embeds: DiscordEmbed[]): Item => ({ id, embeds });
const ids = (batches: Item[][]) => batches.map((b) => b.map((i) => i.id));
const pack = (items: Item[]) => packBatches(items, (i) => i.embeds);

describe("packBatches", () => {
  it("keeps small, distinct entries together, in order", () => {
    expect(ids(pack([item("a", { title: "A" }), item("b", { title: "B", url: "https://x/1" })]))).toEqual([["a", "b"]]);
  });

  it("closes a batch at Discord's 10-embed limit", () => {
    const items = Array.from({ length: PACK_EMBEDS + 2 }, (_, i) => item(String(i), { title: "t" }));
    expect(pack(items).map((b) => b.length)).toEqual([PACK_EMBEDS, 2]);
  });

  it("closes a batch before the combined embed text passes 6000 characters", () => {
    const big = (id: string) => item(id, { title: "New challenges released", description: "x".repeat(2_700) });
    const batches = pack([big("w1"), big("w2"), big("w3")]);
    expect(ids(batches)).toEqual([["w1", "w2"], ["w3"]]);
    for (const b of batches) {
      expect(b.flatMap((i) => i.embeds).reduce((n, e) => n + embedTextLength(e), 0)).toBeLessThanOrEqual(PACK_EMBED_TEXT);
    }
  });

  it("never puts two embeds with the same URL in one message", () => {
    const wave = (id: string) => item(id, { title: "New challenges released", url: "https://ctf/flags" });
    const close = (id: string) => item(id, { title: "Scoring is closed", url: "https://ctf/leaderboard" });
    expect(ids(pack([wave("w1"), close("c1"), wave("w2"), close("c2")]))).toEqual([["w1", "c1"], ["w2", "c2"]]);
  });

  it("counts every text part Discord counts", () => {
    expect(
      embedTextLength({ title: "ab", description: "cde", fields: [{ name: "f", value: "gh" }], footer: { text: "i" }, author: { name: "jk" } } as DiscordEmbed),
    ).toBe(11);
  });

  it("gives an entry that alone breaks a limit a batch of its own", () => {
    const huge = item("huge", { description: "x".repeat(PACK_EMBED_TEXT + 1) });
    expect(ids(pack([item("a", { title: "t" }), huge, item("b", { title: "t" })]))).toEqual([["a"], ["huge"], ["b"]]);
  });
});
