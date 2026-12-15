// One classic challenge, on its own URL (issue #208) — the page a board tile
// opens, and the page an organizer can drop in chat ("look at /flags/
// robots-only"). Carries everything the old inline card carried: title,
// category, points, solve count, the case-sensitive badge, the markdown
// description, and the flag form with its cooldown/solved states.
//
// Same server/client split as the board's page: this Server Component reads
// the session and the module's public-safe data, derives the viewer's status
// through the SAME `deriveStatus` the board uses (so a tile and its page can
// never disagree), and hands a plain view model to <ChallengeDetail>. The
// view model is built FIELD BY FIELD from the public record — never a spread
// of a raw store row, which is how a flag would leak.
//
// Gated exactly like /flags: the route 404s when the classic module is off,
// and 404s for an unknown or deleted challenge id.

import { recordFirstOpen } from "@/lib/first-open";
import type { Metadata } from "next";
import { teamSolveCounts } from "@/lib/team-solve-counts";
import PreviewBanner from "@/components/preview-banner";
import { headers } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import ChallengeDetail, { type ClassicChallengeView } from "@/components/challenge-detail";
import HintRevealButton from "@/components/hint-reveal-button";
import { deriveStatus } from "@/lib/derive-status";
import { isAdminPlayer } from "@/lib/admin-auth";
import { getPlayer } from "@/lib/player";
import { getAdminSettings } from "@/lib/admin-store";
import {
  CLASSIC_COOLDOWN_SEC,
  getViewerClassic,
  listChallenges,
  type Challenge,
  type ViewerClassic,
} from "@/lib/classic-store";
import ModuleEmptyState from "@/components/module-empty-state";
import { errorLabel } from "@/lib/error-label";
import { classicVisibility } from "@/lib/classic-visibility";
import { releaseLabel } from "@/lib/classic-release";
import { resolveTimeZone } from "@/lib/event-time";
import { listAttachments } from "@/lib/attachments-store";
import type { AttachmentView } from "@/components/attachment-list";
import { isModuleLive } from "@/lib/enabled-modules";
import { redirectIfNotLaunched } from "@/lib/launch";
import { getClassicHintIds, getClassicHintLadder, getHintNotice, getViewerHints } from "@/lib/hint-store";
import { getResolvedModules } from "@/lib/resolved-modules";
import { redirectIfTeamless } from "@/lib/require-team";
import TeamlessNotice from "@/components/teamless-notice";
import { hintPricePhrase } from "@/lib/hint-defaults";

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
  // #464/#463: metadata renders on its own path (a flight response can carry
  // it next to the page's redirect), so it asks the same visibility question
  // as the page — a refused viewer gets no title, category or points, and not
  // even whether the id exists.
  const player = await getPlayer(await headers());
  const { id } = await params;
  const challengeId = decodeURIComponent(id);
  // A failed read is no title rather than an error: the page itself renders
  // its "unavailable" card, and the metadata must not take that down.
  let challenge: Challenge | undefined;
  try {
    if ((await classicVisibility(player, challengeId)).state !== "visible") return {};
    challenge = (await listChallenges()).find((c) => c.id === challengeId);
  } catch (err) {
    console.error("challenge page metadata: read failed:", errorLabel(err));
    return {};
  }
  if (!challenge) return {};
  return {
    title: challenge.title,
    // The description is challenge CONTENT (may carry markdown, links, the
    // organizer's phrasing) — the meta description stays a neutral frame.
    description: `${challenge.category} · ${challenge.points} points.`,
  };
}

export default async function ClassicChallengePage({ params }: { params: Promise<{ id: string }> }) {
  if (!(await isModuleLive("classic"))) notFound();
  const { id } = await params;
  const challengeId = decodeURIComponent(id);

  const player = await getPlayer(await headers());
  const playerId = player?.id;
  // #464 pre-launch lock: before ANY content load below. A refused viewer
  // (not launched, not an admin) goes to the landing page.
  const launch = await redirectIfNotLaunched(playerId);
  const viewerIsAdmin = await isAdminPlayer(playerId);

  // Same order as /flags: the team redirect fires before the loads below, so
  // a teamless contestant is never bounced after work that gets thrown away.
  // `true` only for an admin let through without a team (issue #357):
  // the notice below is the half of that exemption that was missing.
  const viewerIsTeamless = await redirectIfTeamless(playerId, { isAdmin: viewerIsAdmin });

  // A failed challenge or viewer read renders an "unavailable" card, the
  // same for every id, rather than a 404 ("no such challenge" is a different
  // fact) or the challenge without the viewer's solve and cooldown.
  const [classicData, solveCounts, settings, modules, hintIds, hintNotice, viewerHints] =
    await Promise.all([
      Promise.all([
        listChallenges(),
        playerId ? getViewerClassic(playerId) : Promise.resolve<ViewerClassic>({ solved: {}, attempts: {} }),
      ]).catch((err: unknown) => {
        console.error("challenge page: challenge/viewer read failed:", errorLabel(err));
        return null;
      }),
      teamSolveCounts("classic"),
      // As on /flags: a failed settings read takes the default cooldown and
      // time zone rather than failing the page, so the Redis outage that
      // failed the challenge read above still reaches its unavailable card.
      getAdminSettings().catch((err: unknown) => {
        console.error("challenge page: settings read failed:", errorLabel(err));
        return null;
      }),
      getResolvedModules(),
      getClassicHintIds(),
      // A failed hint-policy or owned-hint read hides the hint layer (null /
      // "failed" below) rather than failing the page: never the reveal
      // control without its owned state, which would offer an owner their
      // own hint as unbought.
      getHintNotice().catch((err: unknown) => {
        console.error("challenge page: hint notice read failed:", errorLabel(err));
        return null;
      }),
      // The viewer's owned hint text, read server-side (never for an
      // unowned viewer) and handed to the reveal control as `ownedText`.
      playerId
        ? getViewerHints(playerId).catch((err: unknown) => {
            console.error("challenge page: viewer hints read failed:", errorLabel(err));
            return "failed" as const;
          })
        : Promise.resolve(null),
    ]);

  const moduleTitle = modules.find((m) => m.id === "classic")?.title ?? "Jeopardy";
  const unavailable = () => (
    <div className="flex flex-col gap-6">
      {launch.preview && <PreviewBanner />}
      <Link href="/flags" className="ds-link w-fit text-sm">
        ← {moduleTitle}
      </Link>
      <ModuleEmptyState message="This challenge is unavailable right now. Try again shortly." authoring={null} />
    </div>
  );
  if (classicData === null) return unavailable();
  const [challenges, viewerClassic] = classicData;
  // #463/#186: the shared visibility answer — the attachment download route
  // asks the same one. A locked story step is a 404, the same as an unknown
  // id: its page must reveal nothing, not even that it exists. An admin
  // preview (#464) may open it, to test the whole story before launch. An
  // admin may also open a challenge contestants cannot see (disabled, or
  // not yet released), marked as such; to a contestant it is a 404.
  // The check reads the catalogue and the stories again; a failure there gets
  // the same card, while `notFound()` stays outside the catch so a missing or
  // locked answer is still a 404. It runs BEFORE the existence check below,
  // so on that failure a stored id and an unknown one get the same card and
  // the page says nothing about which ids exist.
  let visibility: Awaited<ReturnType<typeof classicVisibility>>;
  try {
    visibility = await classicVisibility(player, challengeId);
  } catch (err) {
    console.error("challenge page: visibility read failed:", errorLabel(err));
    return unavailable();
  }
  if (visibility.state !== "visible") notFound();
  const challenge = challenges.find((c) => c.id === challengeId);
  if (!challenge) notFound();
  // When this contestant first opened it: the start of Insights'
  // open-to-solve time. Never for a visitor, an admin preview, or an admin
  // looking at a hidden challenge; a failed write is logged, not thrown.
  if (playerId && !launch.preview && !visibility.hidden) await recordFirstOpen("classic", playerId, challenge.id);

  // Read only once the challenge is known visible (#186). Field by field for
  // the same reason as the view below: the sha256 and chunk bookkeeping stay
  // out of props. A read error throws — the page errors rather than render a
  // challenge whose files it could not check.
  const attachments: AttachmentView[] = (await listAttachments("classic", challenge.id))
    // A missing upload is not offered, so it never reaches the client either.
    .filter((a) => !(a.kind === "upload" && a.missing))
    .map((a) =>
    a.kind === "link"
      ? { id: a.id, kind: "link", name: a.name, url: a.url ?? "" }
      : { id: a.id, kind: "upload", name: a.name, size: a.size ?? 0 },
  );

  const cooldownMs = (settings?.classicCooldownSec ?? CLASSIC_COOLDOWN_SEC) * 1000;
  // The ladder's prices are shown BEFORE purchase, including rungs the
  // contestant cannot buy yet. The text never leaves the server until bought.
  // A failed hint-policy or owned-hint read hides the hint layer rather than
  // offering an owner their own hint as unbought.
  const hintLadder = hintNotice?.active && viewerHints !== "failed" && hintIds.includes(challenge.id)
    ? await getClassicHintLadder(challenge.id, hintNotice.cost)
    : [];
  const ownedHintLevels =
    viewerHints && viewerHints !== "failed" && Object.hasOwn(viewerHints.classicLevels, challenge.id)
      ? viewerHints.classicLevels[challenge.id]
      : {};
  const nextHintLevel =
    hintLadder.find((rung) => !Object.hasOwn(ownedHintLevels, rung.level))?.level ?? null;
  // Admin previews (pre-launch or hidden challenges) record no ownership, so
  // every rung needs a reveal control to stay reachable.
  const isAdminPreview = launch.preview || Boolean(visibility.hidden);

  // Field by field, never a spread — a spread of the store record is how a
  // flag would leak into props.
  const view: ClassicChallengeView = {
    id: challenge.id,
    title: challenge.title,
    category: challenge.category,
    description: challenge.description,
    points: challenge.points,
    // Teams, not players (#595): scoring is per team. Null when unread.
    teamsSolved: solveCounts ? (solveCounts.get(challenge.id) ?? 0) : null,
    caseSensitive: challenge.caseSensitive,
    attachments,
    ...deriveStatus(viewerClassic.solved[challenge.id], viewerClassic.attempts[challenge.id], cooldownMs),
  };

  return (
    <div className="flex flex-col gap-6">
      {/* #464: an admin browsing before launch sees what contestants will. */}
      {launch.preview && <PreviewBanner />}
      {visibility.hidden && (
        <p role="status" className="rounded-md border border-[#d4a017]/40 bg-[#d4a017]/10 px-4 py-2 text-sm text-white">
          <span className="font-semibold">Hidden from contestants</span>
          {" — "}
          {visibility.hidden.kind === "scheduled"
            ? `Releases ${releaseLabel(visibility.hidden.releaseAt, resolveTimeZone(settings?.eventIdentity?.eventTimeZone))}`
            : "Disabled"}
          . Only admins can open this page; a flag submitted here is graded as a dry run and records nothing.
        </p>
      )}
      {viewerIsTeamless && <TeamlessNotice what="solves" />}
      <div className="flex flex-col gap-3">
        <Link href="/flags" className="ds-link w-fit text-sm">
          ← {moduleTitle}
        </Link>
        <p className="text-xs font-medium uppercase tracking-[0.25em] text-[#14b8a6]">
          {challenge.category}
        </p>
        <h1 className="text-balance text-4xl font-bold tracking-tight text-white sm:text-5xl">
          {challenge.title}
        </h1>
      </div>

      {/* Paid hint (#190): the ladder's prices render before purchase, but
          never a text the viewer did not buy. Owned rungs go through the SAME
          HintRevealButton with `ownedText` (#560), so a post-reveal
          router.refresh() does not unmount the spend/balance acknowledgement.
          The buy control exists only for the next rung of a signed-in
          viewer — a signed-out visitor sees that hints exist without an
          affordance that would 401. */}
      {hintLadder.length > 0 && (
        <div className="flex max-w-xl flex-col gap-2">
          <p className="text-xs text-muted">
            This challenge has {hintLadder.length}{" "}
            {hintLadder.every((r) => r.price === 0)
              ? "free "
              : hintLadder.some((r) => r.price === 0)
                ? ""
                : "paid "}
            hint{hintLadder.length === 1 ? "" : "s"}, bought in order.
          </p>
          {hintLadder.map((rung) => {
            const text = Object.hasOwn(ownedHintLevels, rung.level) ? ownedHintLevels[rung.level] : undefined;
            if (text || (playerId && (rung.level === nextHintLevel || isAdminPreview))) {
              return (
                <div key={rung.level} className="flex flex-col gap-1">
                  <span className="text-xs uppercase tracking-wide text-[#d4a017]/70">Hint {rung.level}</span>
                  <HintRevealButton
                    app="classic"
                    id={challenge.id}
                    level={rung.level}
                    cost={rung.price}
                    ownedText={text ?? null}
                  />
                </div>
              );
            }
            return (
              <p
                key={rung.level}
                className="rounded border border-white/10 px-3 py-2 text-sm text-muted"
              >
                Hint {rung.level} — {hintPricePhrase(rung.price)}
                {rung.level !== nextHintLevel
                  ? ` · buy hint ${rung.level - 1} first`
                  : playerId
                    ? ""
                    : " · sign in to reveal it"}
              </p>
            );
          })}
        </div>
      )}

      {/* No page-level sign-in prompt: the card renders its own next to the
          form — one statement, where the action is (the same dedupe the
          board pages already follow). */}
      {/* The card repeats title/points/solves in its own header — kept: it is
          the same component the tests pin (#126 ordering, cooldown copy), and
          on a long description the recap beside the form is what keeps the
          submit affordance self-describing after the h1 scrolls away. */}
      <ChallengeDetail challenge={view} authenticated={Boolean(playerId)} submitPath="/api/classic/submit" />
    </div>
  );
}
