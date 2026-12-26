import { NextResponse } from "next/server";
import { errorLabel } from "@/lib/error-label";
import { requireLaunchedApi } from "@/lib/launch";
import { getPlayer } from "@/lib/player";
import { listRecentSolves } from "@/lib/recent-solves";
import { RECENT_SOLVES_LIMIT } from "@/lib/recent-solves-keys";

/**
 * The projector board's public recent-solves feed.
 *
 * Public and read-only like the leaderboard it decorates, and launch-locked
 * for the same reason: a line names module content, so before launch it is
 * `403 not-launched` to everyone but an admin preview. The response is built
 * by `listRecentSolves` field by field — current team name, a title from the
 * current public lister, points, module, and time. It has no field for a
 * player id, login, challenge id, app id, team slug, flag, hint, or
 * activity-log entry, and a now-hidden item (module off, target disabled,
 * challenge deleted, disbanded team, classic story step locked to an
 * anonymous viewer) is dropped rather than redacted.
 */
export async function GET(request: Request) {
  // Session lookup errors fail closed (`.catch(() => null)`): if auth is
  // unavailable or credentials cannot be verified, `viewer` evaluates to
  // `null`, so `requireLaunchedApi` denies access with 403 before launch.
  // Auth errors must never fail open to bypass the launch guard or allow
  // unlaunched feed reads.
  const viewer = await getPlayer(request.headers).catch(() => null);
  const refused = await requireLaunchedApi(viewer?.id);
  if (refused) return refused;

  try {
    const solves = await listRecentSolves(RECENT_SOLVES_LIMIT);
    return NextResponse.json({ solves }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    console.error("[recent-solves] read failed", errorLabel(err));
    return NextResponse.json({ error: "unavailable" }, { status: 503 });
  }
}
