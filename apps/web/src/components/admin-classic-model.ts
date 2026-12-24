// The classic admin panel's pure model: the draft/editor/payload types, the
// validation and payload builders, the delete-confirmation copy, the bundle
// export, the category usage count and the row accessors — everything about
// a challenge the panel reasons about without rendering or fetching. Split
// out of admin-classic-controls.tsx (which re-exports all of it) so the
// component file stays readable; see that file's header for the design notes
// these helpers implement.

import type { AdminChallenge, Challenge } from "@/lib/classic-store";
import type { ClassicImportSummary } from "@/lib/attachment-files-store";
import type { AttachmentFile } from "@/lib/attachment-files";
import type { Story } from "@/lib/story-lock";
import type { AttachmentMeta } from "@/lib/attachments-keys";
import { generateChallengeId, CLASSIC_HINT_MAX, CLASSIC_POINTS_MAX } from "@/lib/classic-keys";
import { bundleVersionFor, carriesLadder, carriesVisibility, type ClassicBundle } from "@/lib/classic-io";
import { MARKDOWN_MAX } from "@/lib/markdown";
import { HINT_COST_MAX } from "@/lib/hint-defaults";
import { HINT_LEVELS_MAX, type HintLevelConfig } from "@/lib/hint-ladder";
import { challengeStatus, isReleaseInstant, releaseLabel, type ChallengeStatus } from "@/lib/classic-release";
import type { ModuleInventory } from "@/components/admin-module-setup";
import { describeAdminError } from "@/components/admin/fetch";
import { DELETE_CONFIRM_PHRASE_MAX, confirmPhrase } from "@/components/admin/confirm-phrase";
import { categoriesRequestBody } from "@/components/admin/use-category-editor";
import { type RowAccessors, changedOrderRows as changedRows, reorderRows } from "@/components/admin/ordered-rows";

// `CLASSIC_POINTS_MAX` is re-exported (not just imported) because this
// component's OWN test file imports it from here, mirroring how the rest of
// this module's helpers are exported for direct testing.
export { CLASSIC_POINTS_MAX };

/** What this panel tells the shell about its content: challenges AND
 *  categories, because "add a category first" is this board's first setup
 *  step — plus how many challenges the board does not render.
 *
 *  `unlisted` counts rows whose `category` is absent from the stored list.
 *  The membership test is EXACT equality because that is what
 *  `challenge-board.tsx` filters on: a challenge spelled "web" against a
 *  stored "Web" is invisible there, so it has to be counted here (#344).
 *  Pure; exported for direct testing. */
export function classicInventory(
  rows: readonly AdminChallenge[],
  categories: readonly string[],
  nowMs: number = Date.now(),
): ModuleInventory {
  const listed = new Set(categories);
  const onBoard = rows.filter(
    (row) => listed.has(row.challenge.category) && challengeStatus(row.challenge, nowMs).kind !== "disabled",
  );
  return {
    items: rows.length,
    categories: categories.length,
    unlisted: unlistedCount(rows, categories),
    onBoard: onBoard.length,
  };
}

/** Rows the board will not render, because their category is not in the list. */
export function unlistedCount(
  rows: readonly { challenge: { category: string } }[],
  categories: readonly string[],
): number {
  const listed = new Set(categories);
  return rows.reduce((n, row) => (listed.has(row.challenge.category) ? n : n + 1), 0);
}

/** Maps a `/api/admin/classic` response to a message that tells a validation
 *  failure (the organizer's payload was bad — 400) apart from an
 *  infrastructure failure (the store itself is unavailable — 503), mirroring
 *  `describeQuizError`. */
export function describeClassicError(status: number, message?: string): string {
  return describeAdminError(status, message, "That didn't work — check the challenge and try again.");
}

export { DELETE_CONFIRM_PHRASE_MAX };

/** The exact string the delete confirmation makes the organizer type: the
 *  challenge's title through the shared `confirmPhrase`, falling back to
 *  `fallbackId` for a blank/whitespace-only title.
 *
 *  That fallback is the whole guard: `ConfirmModal` treats an empty
 *  `requireType` as "no confirmation required" (ConfirmModal's own comment),
 *  so a challenge whose title is empty or all whitespace would otherwise
 *  delete on a single click with no typed confirmation at all. `fallbackId`
 *  is always non-empty (`CLASSIC_ID_RE` requires 1-64 chars), so the guard
 *  can never itself produce the empty string it exists to avoid. Exported
 *  for direct testing. */
export function confirmPhraseFromTitle(title: string, fallbackId: string): string {
  return confirmPhrase(title, fallbackId);
}

/** The exact copy + gating for the delete confirmation. Mirrors
 *  `questionDeleteConfirm`: the phrase is the challenge's TITLE (falling back
 *  to its id — see `confirmPhraseFromTitle`), never its id by preference,
 *  because reading the id back proves only that the organizer can copy a
 *  string, not that they know WHICH challenge is about to disappear. The id
 *  still appears in `body` as a fact, since two challenges can share a title
 *  prefix. Exported for direct testing. */
export function challengeDeleteConfirm(challenge: Challenge): {
  title: string;
  body: string;
  requireType: string;
  confirmLabel: string;
} {
  const phrase = confirmPhraseFromTitle(challenge.title, challenge.id);
  return {
    title: `Delete "${phrase}"?`,
    body:
      `This removes the challenge (id ${challenge.id}) from the board and hides it from contestants. ` +
      "Points already banked for it stay on the leaderboard — to clear those, use the master reset.",
    requireType: phrase,
    confirmLabel: "Delete challenge",
  };
}

/** Everything about a challenge that the FORM may change.
 *
 *  Deliberately missing: `id` and `order`, mirroring `QuestionDraft` — both
 *  are storage plumbing derived elsewhere, and their absence here is what
 *  makes "an edit cannot change a challenge's id" a property of the types
 *  rather than of a `disabled` attribute somebody could remove. */
export type ChallengeDraft = {
  title: string;
  category: string;
  description: string;
  points: string;
  flag: string;
  /** Compare the flag with capitalisation intact (issue #193). A plain boolean
   *  rather than the string every other field here is: those are strings
   *  because a number input can hold "" mid-edit, which a checkbox cannot. */
  caseSensitive: boolean;
  /** Ordered paid-hint ladder. An empty list clears every hint; a blank
   *  price means the event-wide hintCost. `id` is a client-only row identity:
   *  React keys must survive reorder/removal or focus and edits jump rows.
   *  `costUnreadable` marks a price the browser can't read as a number: its
   *  `cost` is "", like a blank one, but it must not save as the default. */
  hints: { id: string; text: string; cost: string; costUnreadable?: boolean }[];
  /** "Visible to contestants". Off keeps the challenge out of every
   *  contestant payload until it is switched back on, or until `releaseAt`. */
  enabled: boolean;
  /** "Release at": the UTC ISO instant a hidden challenge goes live on its
   *  own, or "" for none. The form enters it on the event's clock. */
  releaseAt: string;
};

/** The form's whole state: the editable draft plus the identity/position the
 *  form does not own. A discriminated union rather than `{ id?: string }`, so
 *  the id is reachable only after establishing which case you are in — a NEW
 *  challenge genuinely has no id yet (minted from the title at save time),
 *  and an EXISTING one's is fixed. */
export type ChallengeEditor =
  | { mode: "new"; order: number; draft: ChallengeDraft }
  | {
      mode: "edit";
      id: string;
      order: number;
      draft: ChallengeDraft;
      /** The draft's rung ids when the editor opened it, for the purchase
       *  warning: order and count are what a purchase is tied to. */
      hintBaseline: string[];
    };

/** The POST body `/api/admin/classic` parses for a challenge upsert. Mirrors
 *  that route's `ChallengePayload` (its exported `CHALLENGE_KEYS` names the
 *  exact key set) — this type just keeps the client from assembling something
 *  obviously wrong. */
export type ChallengePayload = {
  id: string;
  title: string;
  category: string;
  description: string;
  points: number;
  order: number;
  flag: string;
  caseSensitive?: boolean;
  hints?: HintLevelConfig[];
  enabled?: boolean;
  releaseAt?: string;
};

let hintRowSeq = 0;

/** A stable identity for one editor row. Client-only: the server never sees
 *  it, and `hintsFromDraft` drops it before the payload. */
export function newHintRowId(): string {
  hintRowSeq += 1;
  return `hint-row-${hintRowSeq}`;
}

export function emptyDraft(defaultCategory: string = ""): ChallengeDraft {
  return { title: "", category: defaultCategory, description: "", points: "10", flag: "", caseSensitive: false, hints: [], enabled: true, releaseAt: "" };
}

/** A brand-new challenge, positioned at the end of the list. No id: one is
 *  generated from the finished title when the draft is submitted. */
export function newChallengeEditor(nextOrder: number, defaultCategory: string = ""): ChallengeEditor {
  return { mode: "new", order: nextOrder, draft: emptyDraft(defaultCategory) };
}

/** Seeds an edit draft from an existing challenge — INCLUDING its flag, which
 *  is the whole point of taking an `AdminChallenge` here rather than a bare
 *  `Challenge`. Starting a typo fix with a blank flag box forces the
 *  organizer to retype the whole thing from memory, and a mistake there
 *  silently redefines what counts as solved for every contestant. */
export function draftFromChallenge({ challenge: c, flag, hints }: AdminChallenge, nowMs: number = Date.now()): ChallengeDraft {
  // Seeded from the state the challenge is in NOW: a release time that has
  // passed opens as plain live, so a re-save does not carry a stale instant.
  const status = challengeStatus(c, nowMs);
  return {
    title: c.title,
    category: c.category,
    description: c.description,
    points: String(c.points),
    flag,
    hints: hints.map((hint) => ({ id: newHintRowId(), text: hint.text, cost: hint.cost === null ? "" : String(hint.cost) })),
    // Coerced, because the stored field is absent-when-false and a checkbox
    // needs a real boolean — an `undefined` here makes React switch the input
    // from controlled to uncontrolled the first time it is ticked.
    caseSensitive: c.caseSensitive === true,
    enabled: status.kind === "live",
    releaseAt: status.kind === "scheduled" ? status.releaseAt : "",
  };
}

/** Opens an existing challenge for editing: its draft, plus the id and order
 *  the form cannot touch. */
export function editorFromChallenge(row: AdminChallenge): ChallengeEditor {
  // Called from a click, never during render, so reading the clock here is
  // the moment the organizer opened the form.
  const draft = draftFromChallenge(row);
  return {
    mode: "edit",
    id: row.challenge.id,
    order: row.challenge.order,
    draft,
    hintBaseline: draft.hints.map((hint) => hint.id),
  };
}

/** Whether `draft` could be submitted as-is, mirroring the store's own rules
 *  (`upsertChallenge`) PLUS basic form hygiene, so an organizer can't build
 *  something the store would reject and only find out on submit.
 *
 *  `categories` is the CURRENT category list — a category the organizer
 *  removed after opening this draft must fail validation rather than silently
 *  resubmit a now-unknown one. Exported for direct testing. */
export function isDraftValid(d: ChallengeDraft, categories: readonly string[]): boolean {
  if (d.title.trim().length === 0) return false;
  if (!categories.includes(d.category)) return false;
  if (d.description.length > MARKDOWN_MAX) return false;

  const points = Number(d.points);
  if (d.points.trim() === "" || !Number.isInteger(points) || points < 0 || points > CLASSIC_POINTS_MAX) return false;

  if (d.flag.trim().length === 0) return false;
  if (d.releaseAt && !isReleaseInstant(d.releaseAt)) return false;

  if (d.hints.length > HINT_LEVELS_MAX) return false;
  for (const hint of d.hints) {
    if (!hint.text.trim() || hint.text.length > CLASSIC_HINT_MAX) return false;
    if (hint.costUnreadable) return false;
    if (hint.cost.trim() === "") continue;
    const cost = Number(hint.cost);
    if (!Number.isInteger(cost) || cost < 0 || cost > HINT_COST_MAX) return false;
  }

  return true;
}

/** Converts a draft's ladder to the stored/request shape: blank rows are
 *  dropped (an organizer added one and thought better of it), a blank price
 *  becomes null (event-wide fallback), and text is trimmed like the server. */
export function hintsFromDraft(d: ChallengeDraft): HintLevelConfig[] {
  return d.hints
    .filter((hint) => hint.text.trim())
    .slice(0, HINT_LEVELS_MAX)
    .map((hint) => ({
      text: hint.text.trim(),
      cost: hint.cost.trim() === "" ? null : Number(hint.cost),
    }));
}

/** The POST body for an editor's current state.
 *
 *  The id rule mirrors `payloadFromEditor` in admin-quiz-controls.tsx: on
 *  `mode: "edit"` it is `editor.id`, full stop — never re-derived from a
 *  (possibly just-rewritten) title, because changing an id would orphan every
 *  solve already recorded against the old one. On `mode: "new"` it is minted
 *  from the title.
 *
 *  `newId` is injectable so a test can pin the generated value; production
 *  always uses `generateChallengeId`. Exported for direct testing. */
export function payloadFromEditor(
  editor: ChallengeEditor,
  newId: (title: string) => string = generateChallengeId,
): ChallengePayload {
  const d = editor.draft;
  const title = d.title.trim();
  return {
    id: editor.mode === "edit" ? editor.id : newId(title),
    title,
    category: d.category,
    description: d.description,
    points: Number(d.points),
    order: editor.order,
    flag: d.flag,
    // The ladder is ALWAYS sent: an empty list is a deliberate clear, and the
    // store deletes every rung (#190).
    hints: hintsFromDraft(d),
    // Sent only when true, matching the route's parser and the store's stored
    // shape — one challenge has one representation whichever door it came
    // through, so an unchanged challenge re-saved from this form produces a
    // byte-identical record.
    ...(d.caseSensitive ? { caseSensitive: true as const } : {}),
    // Sent only when off, for the same one-representation reason. A release
    // time is a hidden challenge's, so it always travels with enabled:false.
    ...(d.enabled && !d.releaseAt ? {} : { enabled: false }),
    ...(d.releaseAt ? { releaseAt: d.releaseAt } : {}),
  };
}

/** The POST body that re-saves an existing row unchanged apart from whatever
 *  the caller already rewrote on it — used by the reorder path, which changes
 *  `order` and nothing else. Goes through the same endpoint (and therefore
 *  the same validation and audit line) as an edit. Carries the row's own
 *  flag: the upsert endpoint requires `flag` as one of `CHALLENGE_KEYS`, and a
 *  reorder must not silently blank or rewrite it. */
export function payloadFromRow({ challenge: c, flag, hints }: AdminChallenge): ChallengePayload {
  // The hint and `caseSensitive` ride along for the same reason the flag
  // does: a reorder re-saves the row through the same endpoint, and omitting
  // a field would clear state the organizer never touched — the route stores
  // an absent `caseSensitive` as false, so a drag used to downgrade a
  // case-sensitive challenge's grading (#279). Present only when true,
  // matching the route's parser and the stored shape.
  return {
    id: c.id,
    title: c.title,
    category: c.category,
    description: c.description,
    points: c.points,
    order: c.order,
    flag,
    hints: hints.map((hint) => ({ text: hint.text, cost: hint.cost })),
    ...(c.caseSensitive ? { caseSensitive: true as const } : {}),
    // A reorder re-saves the row, and the route stores an absent `enabled`
    // as live: dropping it would publish a hidden challenge on a drag.
    ...(c.enabled === false ? { enabled: false } : {}),
    ...(c.releaseAt ? { releaseAt: c.releaseAt } : {}),
  };
}

/** Where a classic row keeps its id and position — the one thing that
 *  distinguishes this panel's list arithmetic from quiz's (see
 *  components/admin/ordered-rows.ts). */
export const CHALLENGE_ROWS: RowAccessors<AdminChallenge> = {
  id: (row) => row.challenge.id,
  order: (row) => row.challenge.order,
  withOrder: (row, order) => ({ ...row, challenge: { ...row.challenge, order } }),
};

/** Moves the row at `from` to index `to` and rewrites EVERY row's `order`
 *  from its new position (1-based) — the shared `reorderRows` over classic
 *  rows. Pure and exported so the drag handlers and Move up/down buttons only
 *  ever work out a pair of indices. */
export function reorderChallenges(list: readonly AdminChallenge[], from: number, to: number): AdminChallenge[] {
  return reorderRows(list, from, to, CHALLENGE_ROWS);
}

/** The rows whose `order` differs between two versions of the list — exactly
 *  the challenges a reorder has to write back. Matched by challenge id. */
export function changedOrderRows(before: readonly AdminChallenge[], after: readonly AdminChallenge[]): AdminChallenge[] {
  return changedRows(before, after, CHALLENGE_ROWS);
}

/** The exact request body a categories POST sends: EXACTLY one key,
 *  `categories`. This is the whole client-side half of the wire contract
 *  Task 7's route pins (`POST /api/admin/classic` dispatches on
 *  `Object.keys(body).length === 1 && keys[0] === "categories"`) — the
 *  route's exported `CATEGORIES_KEYS` names the same single key. A second key
 *  here, however added, would silently fall through to the challenge-upsert
 *  parser and get rejected with a 400 rather than replacing the category
 *  list. Built once, in `useCategoryEditor` (components/admin), and
 *  re-exported here so a test can drive it straight into the real route (see
 *  the route-level wire-contract test in this component's test file). */
export { categoriesRequestBody };

/** How many challenges currently file under `category` — what lets category
 *  removal refuse with an exact count instead of a vague warning, and what
 *  makes that refusal possible at all: `setCategories` (classic-store.ts)
 *  does not itself check for references, so this component is the only place
 *  that does. Exported for direct testing. */
export function categoryUsageCount(challenges: readonly AdminChallenge[], category: string): number {
  return challenges.filter((row) => row.challenge.category === category).length;
}

/** Builds a bundle from the board this component already holds — `rows`
 *  (each carrying its flag, same as `payloadFromRow`'s input) and the current
 *  category list — so the export button's download handler is a thin
 *  binding around a pure function, the same shape `payloadFromEditor`/
 *  `reorderChallenges` are pure for the same reason: `renderToStaticMarkup`
 *  cannot exercise a click handler, so the logic worth testing has to live
 *  outside one. Mirrors `exportBundle` in classic-store.ts field for field —
 *  that one reads the store server-side; this one reads client state — so an
 *  export built here round-trips through `parseBundle` exactly like a
 *  server-side export would. Exported for direct testing. */
export function exportBundleFrom(
  rows: readonly AdminChallenge[],
  categories: readonly string[],
  stories: readonly Story[] = [],
  attachments: Readonly<Record<string, readonly AttachmentMeta[]>> = {},
  files?: readonly AttachmentFile[],
): ClassicBundle {
  // A step must name a challenge in the same file, or parseBundle refuses
  // the file this function just wrote (#463). The store drops a deleted
  // challenge from its story too; this is the same rule at the client door.
  const exported = new Set(rows.map((r) => r.challenge.id));
  // "Include files": the bytes of the uploads this bundle names, and only
  // those — parseBundle refuses a file for an upload the bundle lacks.
  const named = new Set(
    rows.flatMap(({ challenge: { id } }) => (attachments[id] ?? []).flatMap((m) => ("sha256" in m ? [`${id}\n${m.sha256}`] : []))),
  );
  const attachmentFiles = files?.filter((f) => named.has(`${f.item}\n${f.sha256}`));
  const withFiles = attachmentFiles?.length ? attachmentFiles : undefined;
  const ladderBundle = rows.some(({ hints }) => carriesLadder(hints));
  const challenges = rows.map(({ challenge: c, flag, hints }) => ({
    id: c.id,
    title: c.title,
    category: c.category,
    description: c.description,
    points: c.points,
    order: c.order,
    flag,
    // Present-only-when-set, mirroring the server's exportBundle exactly —
    // this client-side path silently DROPPED both fields (CodeRabbit on
    // #210 caught hint; caseSensitive had the same latent hole), and a
    // re-import of such a bundle downgrades grading and deletes hints.
    ...(c.caseSensitive ? { caseSensitive: true as const } : {}),
    ...(hints.length === 0 ? {} : ladderBundle ? { hints } : { hint: hints[0].text }),
    // Visibility (v4), the server export's rule: a backup restores a hidden
    // challenge hidden.
    ...(c.enabled === false ? { enabled: false } : {}),
    ...(c.releaseAt ? { releaseAt: c.releaseAt } : {}),
    // #186: metadata only, and only when present — the server export's rule.
    ...(attachments[c.id]?.length ? { attachments: [...attachments[c.id]] } : {}),
  }));
  return {
    version: bundleVersionFor(
      withFiles !== undefined,
      challenges.some(carriesVisibility),
      ladderBundle,
    ),
    categories: [...categories],
    stories: stories.map((st) => ({ ...st, steps: st.steps.filter((step) => exported.has(step)) })),
    challenges,
    ...(withFiles ? { attachmentFiles: withFiles } : {}),
  };
}

/** Formats an `ImportSummary` into the panel's after-import message. Pure for
 *  the same reason `exportBundleFrom` just above is: `importResult` is
 *  `useState`, which `renderToStaticMarkup` can never reach, so the
 *  pluralization branch (and the created/updated interpolation next to it)
 *  has to live outside a render tree to be exercised by a test at all.
 *  Exported for direct testing. */
export function formatImportSummary({ created, updated, categories, stories, files }: ClassicImportSummary): string {
  const categoryWord = categories === 1 ? "category" : "categories";
  // `stories` is present only for a v2 file (#463); a v1 summary reads as before.
  const storyPart = stories === undefined ? "" : `, ${stories} ${stories === 1 ? "story" : "stories"}`;
  // `files` is present only for a bundle that carried files.
  const filePart = files === undefined ? "" : ` ${files} ${files === 1 ? "file" : "files"} filled from the bundle.`;
  return `Imported: ${created} created, ${updated} updated. (${categories} ${categoryWord}${storyPart} listed in the file.)${filePart}`;
}

/** One challenge's solve counts as GET /api/admin/classic sends them (#595):
 *  teams (the board's figure) and players; null where a count was unread. */
export type ChallengeSolves = { teams: number | null; players: number | null };

/** The list row's solve figure: "3 teams · 5 players", "unsolved" when
 *  nobody has, so a flag nobody can solve stands out; only what is known when
 *  a count was unread; null when nothing is. */
export function solvesLabel(solves: ChallengeSolves | undefined): string | null {
  if (!solves) return null;
  const { teams, players } = solves;
  if (teams === 0 && players === 0) return "unsolved";
  const parts = [
    teams === null ? null : `${teams} team${teams === 1 ? "" : "s"}`,
    players === null ? null : `${players} player${players === 1 ? "" : "s"}`,
  ].filter((p): p is string => p !== null);
  return parts.length ? parts.join(" · ") : null;
}

/** The status chip a row shows: Live, Disabled, or "Releases <time>" on the
 *  event's clock. */
export function statusChip(c: Challenge, nowMs: number, zone: string = "UTC"): { kind: ChallengeStatus["kind"]; label: string } {
  const status = challengeStatus(c, nowMs);
  if (status.kind === "scheduled") return { kind: "scheduled", label: `Releases ${releaseLabel(status.releaseAt, zone)}` };
  return { kind: status.kind, label: status.kind === "live" ? "Live" : "Disabled" };
}
