// Pure polling controller for the projector board's recent-solves feed.
// Dependency-free (no React, no DOM, no server-only) so poll serialization,
// bounded timeouts, visibility gating, unmount abort, and clear-on-failure
// semantics are tested directly in Node without a DOM harness.

import type { RecentSolveItem } from "@/lib/recent-solves-keys";

export const RECENT_SOLVES_POLL_INTERVAL_MS = 15_000;
export const RECENT_SOLVES_POLL_TIMEOUT_MS = 10_000;

export type PollFetch = (
  input: string,
  init: { cache: "no-store"; signal: AbortSignal },
) => Promise<{ ok: boolean; json: () => Promise<unknown> }>;

export function createRecentSolvesPoller({
  fetchImpl,
  onUpdate,
  isVisible = () => (typeof document === "undefined" ? true : document.visibilityState === "visible"),
  timeoutMs = RECENT_SOLVES_POLL_TIMEOUT_MS,
}: {
  fetchImpl: PollFetch;
  onUpdate: (solves: RecentSolveItem[]) => void;
  isVisible?: () => boolean;
  timeoutMs?: number;
}) {
  let cancelled = false;
  let inFlight = false;
  let activeController: AbortController | null = null;

  const poll = async (): Promise<void> => {
    if (cancelled || inFlight || !isVisible()) return;
    inFlight = true;
    const controller = new AbortController();
    activeController = controller;
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl("/api/board/recent-solves", {
        cache: "no-store",
        signal: controller.signal,
      });
      if (cancelled) return;
      if (!res.ok) {
        onUpdate([]);
        return;
      }
      const body = (await res.json()) as { solves?: unknown };
      if (cancelled) return;
      if (!Array.isArray(body.solves)) {
        onUpdate([]);
        return;
      }
      onUpdate(body.solves as RecentSolveItem[]);
    } catch {
      // A failed or timed-out poll clears the feed rather than restoring the
      // server seed: the seed can still carry titles a previous successful
      // poll filtered out (a challenge hidden since), so reviving it would
      // expose them.
      if (!cancelled) onUpdate([]);
    } finally {
      clearTimeout(timeoutId);
      if (activeController === controller) activeController = null;
      inFlight = false;
    }
  };

  const stop = (): void => {
    cancelled = true;
    activeController?.abort();
  };

  return { poll, stop };
}
