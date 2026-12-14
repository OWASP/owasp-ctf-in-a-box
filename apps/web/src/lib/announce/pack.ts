// How the delivery sweeps split outbox entries into Discord POSTs. Pure, so
// both sweeps (sender.ts flush and flushRetries) pack the same way.
//
// Discord refuses, or renders wrongly, a message that breaks any of three
// limits, so a batch closes before an entry that would break one:
//   - at most 10 embeds in one message;
//   - at most 6000 characters of embed text across the whole message (every
//     title, description, field name and value, footer and author name);
//   - embeds that share a `url` are shown as one: only the first renders, so
//     two release waves (both linking the board) or two closes (both linking
//     the leaderboard) must not share a message, or the later one would be
//     marked sent without ever being seen.

import type { DiscordEmbed } from "./messages";

/** Discord's per-message embed limit. */
export const PACK_EMBEDS = 10;

/** Discord's limit on the combined text of every embed in one message. */
export const PACK_EMBED_TEXT = 6000;

/** The characters Discord counts toward PACK_EMBED_TEXT for one embed. */
export function embedTextLength(embed: DiscordEmbed & { footer?: { text?: string }; author?: { name?: string } }): number {
  let n = (embed.title ?? "").length + (embed.description ?? "").length;
  for (const field of embed.fields ?? []) n += field.name.length + field.value.length;
  n += (embed.footer?.text ?? "").length + (embed.author?.name ?? "").length;
  return n;
}

/** Splits `items` (already in delivery order) into consecutive batches, each
 *  within the three limits above. An item's embeds always travel together,
 *  and an item that alone breaks a limit still gets a batch of its own:
 *  Discord answers it, and the entry fails like any other refused post. */
export function packBatches<T>(items: readonly T[], embedsOf: (item: T) => readonly DiscordEmbed[]): T[][] {
  const batches: T[][] = [];
  let current: T[] = [];
  let count = 0;
  let text = 0;
  let urls = new Set<string>();
  for (const item of items) {
    const embeds = embedsOf(item);
    const itemText = embeds.reduce((sum, e) => sum + embedTextLength(e), 0);
    const itemUrls = embeds.map((e) => e.url).filter((u): u is string => typeof u === "string");
    const fits =
      count + embeds.length <= PACK_EMBEDS &&
      text + itemText <= PACK_EMBED_TEXT &&
      itemUrls.every((u) => !urls.has(u)) &&
      new Set(itemUrls).size === itemUrls.length;
    if (current.length > 0 && !fits) {
      batches.push(current);
      current = [];
      count = 0;
      text = 0;
      urls = new Set();
    }
    current.push(item);
    count += embeds.length;
    text += itemText;
    for (const u of itemUrls) urls.add(u);
  }
  if (current.length > 0) batches.push(current);
  return batches;
}
