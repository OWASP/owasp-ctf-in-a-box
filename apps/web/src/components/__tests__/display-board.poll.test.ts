// Pure Node tests for the projector board's recent-solves polling helper
// (following the repo's static-render testing convention — no DOM harness).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRecentSolvesPoller,
  RECENT_SOLVES_POLL_TIMEOUT_MS,
  type PollFetch,
} from "@/lib/display-board-poll";
import type { RecentSolveItem } from "@/lib/recent-solves-keys";

const FRESH: RecentSolveItem[] = [
  {
    team: "Blue Team",
    title: "Fresh Polled Solve",
    module: "quiz",
    points: 100,
    at: "2026-08-24T10:01:00.000Z",
  },
];

describe("createRecentSolvesPoller", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("delivers fresh solves on 200 and clears the feed on HTTP error, malformed payload, or network failure", async () => {
    const updates: RecentSolveItem[][] = [];
    const fetchImpl = vi.fn<PollFetch>();
    const poller = createRecentSolvesPoller({
      fetchImpl,
      onUpdate: (items) => updates.push(items),
      isVisible: () => true,
    });

    fetchImpl.mockResolvedValueOnce({ ok: true, json: async () => ({ solves: FRESH }) });
    await poller.poll();
    expect(updates.at(-1)).toEqual(FRESH);

    fetchImpl.mockResolvedValueOnce({ ok: false, json: async () => ({ error: "unavailable" }) });
    await poller.poll();
    expect(updates.at(-1)).toEqual([]);

    fetchImpl.mockResolvedValueOnce({ ok: true, json: async () => ({ solves: "not-an-array" }) });
    await poller.poll();
    expect(updates.at(-1)).toEqual([]);

    fetchImpl.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await poller.poll();
    expect(updates.at(-1)).toEqual([]);
  });

  it("aborts a hung poll at the bounded timeout, clears the feed, and allows the next poll to recover", async () => {
    const updates: RecentSolveItem[][] = [];
    const fetchImpl = vi.fn<PollFetch>();
    let firstSignal: AbortSignal | undefined;

    fetchImpl.mockImplementationOnce((_url, init) => {
      firstSignal = init.signal;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
      });
    });
    fetchImpl.mockResolvedValueOnce({ ok: true, json: async () => ({ solves: FRESH }) });

    const poller = createRecentSolvesPoller({
      fetchImpl,
      onUpdate: (items) => updates.push(items),
      isVisible: () => true,
    });

    const first = poller.poll();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(firstSignal?.aborted).toBe(false);

    // Overlapping tick while first poll is in flight is skipped.
    await poller.poll();
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(RECENT_SOLVES_POLL_TIMEOUT_MS);
    await first;
    expect(firstSignal?.aborted).toBe(true);
    expect(updates.at(-1)).toEqual([]);

    // Next poll succeeds cleanly.
    await poller.poll();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(updates.at(-1)).toEqual(FRESH);
  });

  it("skips polling while hidden and aborts in-flight work on stop without delivering late updates", async () => {
    const updates: RecentSolveItem[][] = [];
    const fetchImpl = vi.fn<PollFetch>();
    let visible = false;
    let activeSignal: AbortSignal | undefined;

    fetchImpl.mockImplementationOnce((_url, init) => {
      activeSignal = init.signal;
      return new Promise((resolve) => {
        setTimeout(() => resolve({ ok: true, json: async () => ({ solves: FRESH }) }), 5000);
      });
    });

    const poller = createRecentSolvesPoller({
      fetchImpl,
      onUpdate: (items) => updates.push(items),
      isVisible: () => visible,
    });

    await poller.poll();
    expect(fetchImpl).not.toHaveBeenCalled();

    visible = true;
    const pending = poller.poll();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    poller.stop();
    expect(activeSignal?.aborted).toBe(true);

    await vi.advanceTimersByTimeAsync(5000);
    await pending;
    expect(updates).toEqual([]);
  });
});
