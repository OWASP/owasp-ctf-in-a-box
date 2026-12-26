"use client";

// The Jeopardy module's admin section: the submission-cooldown knob plus
// full challenge authoring (add/edit/reorder/delete) and category management,
// rendered in place of admin-controls.tsx's old "No settings for this module
// yet." placeholder for the classic module. Modeled directly on
// admin-quiz-controls.tsx — same shape of problem (list, drag-sort, keyboard
// reorder, editor form, delete confirmation) — with the differences classic's
// own shape forces:
//
//   - No choices/correct answer. A challenge has a category (drawn from an
//     organizer-managed list), a Markdown description, a point value, and a
//     flag.
//   - The wire contract is THREE payload shapes on ONE endpoint
//     (`POST /api/admin/classic`), dispatched by the server on exact key set:
//     `{categories: string[]}` (exactly one key) replaces the category list;
//     `{import: <raw text>}` (exactly one key) bulk-imports a pasted/uploaded
//     bundle, parsed and validated by `parseBundle` before anything is
//     written — the panel sends that one to `/api/admin/classic/bundle`,
//     the same shape through the same handler, outside the proxy's 10 MB
//     body cut, because a bundle with files is larger; anything else is parsed as a challenge-plus-flag upsert
//     against `CHALLENGE_KEYS` (see that route's header comment). The shared
//     `useCategoryEditor` (components/admin) builds every categories POST as
//     exactly `{categories}` and nothing else — a stray extra key would fall
//     through to the next parser in line and 400.
//   - Categories can be removed only while nothing references them. The
//     store itself does not enforce this (`setCategories` just validates and
//     dedupes the list), so the refusal lives here, client-side, computed
//     from the challenge list this component already holds.
//
// Settings: `classicCooldownSecInput` reuses `commitNumber` from
// admin-controls.tsx exactly like the quiz retry knobs — passed down as a
// prop, already bound to that component's `settings`/`apply` state.
//
// Challenges: this component owns its own fetch of GET /api/admin/classic and
// its own add/edit/reorder/delete state, independent of the settings
// machinery above. `initialChallenges`/`initialCategories` seed the lists
// synchronously (used by tests, which render with `renderToStaticMarkup` and
// so never run the mount-time fetch below); in the browser they are just the
// pre-hydration paint, immediately replaced by a fresh fetch.
//
// No id field, ever. A challenge id is generated from its title
// (`generateChallengeId`, in classic-keys.ts) when a NEW challenge is saved.
// It is the field name in `ctf:classic:challenges`/`ctf:classic:flag`/
// `ctf:classic:flagnorm` AND the reference every contestant's
// `ctf:classic:solves:<login>` row is recorded against, so on an EXISTING
// challenge it is immutable — changing it would orphan every solve already
// banked against the old one. `ChallengeDraft` — the thing the form edits —
// has NO id field at all, mirroring `QuestionDraft`.
//
// The ORDER is written from list position, same as quiz: organizers drag
// rows (or use the per-row Move up/Move down buttons — the keyboard-operable
// path, and not optional). `reorderChallenges` recomputes `order` from the
// resulting positions and the changed rows are POSTed back.
//
// Secrecy: this component DOES hold the flag, and that is deliberate.
// `GET /api/admin/classic` is behind `requireAdmin` and returns
// `listChallengesForAdmin()`'s output — one `AdminChallenge`
// (`{ challenge, flag }`) per challenge — so opening an existing challenge
// for editing prefills the flag currently in force. The alternative — an
// edit form that starts blank — is worse than the leak it avoids: an
// organizer fixing a typo would have to retype the whole flag from memory,
// and getting it wrong silently redefines what counts as solved for every
// contestant, with no diff and no warning. Anyone through the admin gate can
// already rewrite or delete the flag outright, so withholding it here buys
// nothing. The flag INPUT is still masked (`type="password"`, reveal toggle)
// because an organizer editing this panel may well be screen-sharing it.
//
// What has NOT changed: the contestant path is flagless, absolutely. `/flags`
// calls `listChallenges()`, which never reads `ctf:classic:flag` or
// `ctf:classic:flagnorm`, and the `Challenge` type it returns has nowhere to
// put a flag even if it tried. `AdminChallenge` is deliberately NOT
// assignable to `Challenge` (see classic-store.ts) — reaching the public half
// takes an explicit `.challenge`, so a record from THIS component cannot be
// handed to a contestant-facing component by mistake; it's a compile error,
// not a code-review catch.
//
// Deletion changes live event data mid-flight — the challenge disappears from
// every contestant's board and can no longer be submitted against — so it is
// gated behind the same `ConfirmModal` + `requireType` pattern the master
// reset and quiz's question delete use: Confirm stays disabled until the
// organizer types the challenge's own TITLE. `ConfirmModal` reads an EMPTY
// `requireType` as "no confirmation required" (see its own comment), so a
// challenge with a blank/whitespace-only title would delete on one click if
// the phrase were derived from the title alone — `confirmPhraseFromTitle`
// falls back to the challenge's id (always non-empty, `CLASSIC_ID_RE`) for
// exactly that case.
//
// What deletion does NOT do: it does not clear contestant history. Points
// already banked for the challenge stay on the leaderboard, because
// `deleteChallenge` removes only the challenge and its flag rows (see its doc
// comment in classic-store.ts). Clearing banked points is the master reset's
// job. The confirm copy below says so in as many words; keep the two in step.
//
// The pure model (types, validation, payload builders, confirmation copy) is
// in admin-classic-model.ts and the form in admin-classic-form.tsx; both are
// re-exported here so tests and callers keep one import path.
//
// The RENDERING frame this file used to carry — the settings-card slot, the
// category editor wiring, the Challenges panel shell and list, the form and
// both confirmations — lives in components/admin/challenge-frame.tsx. What is returned below
// is classic's own config for that frame.

import { useEffect, useState } from "react";
import { CLASSIC_COOLDOWN_SEC } from "@/lib/classic-defaults";
// Type-only import: `classic-store.ts` is `server-only`, but a `import type`
// is fully erased at compile time — no runtime import ever reaches the
// client bundle. Never change this to a value import.
import type { AdminChallenge, Challenge, ClassicHintPurchaseSummary } from "@/lib/classic-store";
import type { ClassicImportSummary } from "@/lib/attachment-files-store";
import type { AttachmentFile } from "@/lib/attachment-files";
import type { Story } from "@/lib/story-lock";
import type { AttachmentMeta } from "@/lib/attachments-keys";
import { parseBundle, serializeBundle } from "@/lib/classic-io";
import ImportPanel from "@/components/admin/import-panel";
import { downloadJson, useBundleImport } from "@/components/admin/use-bundle-import";
import { NETWORK_ERROR, parseJson } from "@/components/admin/fetch";
import AdminClassicStories, { useDropDeletedSteps } from "@/components/admin-classic-stories";
import { type StoryList, storyListAfterRead } from "@/components/admin-classic-stories-model";
import ChallengeFrame from "@/components/admin/challenge-frame";
import { useCategoryEditor } from "@/components/admin/use-category-editor";
import { useAdminResource } from "@/components/admin/use-admin-resource";
import type { ModuleInventory } from "@/components/admin-module-setup";
import AdminNumberField, { type FieldStatus } from "@/components/admin-number-field";
import type { ModuleSettingsSlot } from "@/components/admin/settings-card";
import { ChallengeForm, ClassicHintPurchasesContext, ClassicTimeZoneContext } from "@/components/admin-classic-form";
import {
  CHALLENGE_ROWS,
  type ChallengeEditor,
  type ChallengePayload,
  type ChallengeSolves,
  categoryUsageCount,
  challengeDeleteConfirm,
  classicInventory,
  describeClassicError,
  editorFromChallenge,
  exportBundleFrom,
  formatImportSummary,
  newChallengeEditor,
  payloadFromEditor,
  payloadFromRow,
  solvesLabel,
  statusChip,
} from "@/components/admin-classic-model";

export * from "@/components/admin-classic-model";
export { ChallengeForm } from "@/components/admin-classic-form";
export { ClassicHintPurchasesContext, ClassicTimeZoneContext } from "@/components/admin-classic-form";

type NumericSettingKey = "classicCooldownSec";

type AdminClassicControlsProps = {
  /** Parent-wide "a settings POST is in flight" flag — shared with every
   *  other section's inputs, same as the quiz retry knobs. */
  pending: boolean;
  classicCooldownSecInput: string;
  setClassicCooldownSecInput: (v: string) => void;
  commitNumber: (key: NumericSettingKey, raw: string, reset: (v: string) => void, label: string) => void;
  /** The shell's per-field save status, by stored key (UX audit F2). Optional
   *  so a static render without a shell still works; idle when absent. */
  statusOf?: (key: string) => FieldStatus;
  /** The module screen's settings card slot (identity editor + Hints link);
   *  absent, the knob renders bare — see components/admin/settings-card.tsx. */
  moduleSettings?: ModuleSettingsSlot;
  /** Test/first-paint seed only — see header comment. */
  initialChallenges?: AdminChallenge[];
  /** Seeds the loaded flag — same test seam as the two above. */
  initialLoaded?: boolean;
  initialCategories?: string[];
  /** Seeds the story list (#463); the mount-time GET replaces it. */
  initialStories?: Story[];
  /** Reports the board's size to the shell for the setup checklist above this
   *  panel — after the mount-time fetch has settled, never from the seed. */
  onInventory?: (inventory: ModuleInventory) => void;
  /** The event's time zone: release times are entered and shown on it. */
  timeZone?: string;
};

export default function AdminClassicControls({
  pending,
  classicCooldownSecInput,
  setClassicCooldownSecInput,
  commitNumber,
  statusOf = () => ({ state: "idle" }),
  moduleSettings,
  initialChallenges = [],
  initialCategories = [],
  initialStories = [],
  initialLoaded = false,
  onInventory,
  timeZone = "UTC",
}: AdminClassicControlsProps) {
  // The board, the category list, the open editor, the delete target and
  // every write over them live in the shared resource hook
  // (components/admin/use-admin-resource.ts). What is classic-shaped is the
  // config: the endpoint, where a row keeps its id/order, how the route's
  // replies map to rows, and the payload builders above. The seeds are the
  // first paint; the hook's mount-time GET replaces them in the browser
  // (never under `renderToStaticMarkup`).
  // The story list (#463) rides the same GET as the board: every read of it
  // (mount, a category rename, an import's refresh) hands the stories over
  // here. When the stored stories changed, a new `rev` remounts the editor on
  // the fresh list rather than leaving a stale draft on screen; when they did
  // not, an unsaved draft stays.
  const [{ stories, rev: storiesRev }, setStoryList] = useState<StoryList>({ stories: initialStories, rev: 0 });
  // #186: attachment metadata, for the Export button — same GET, same capture.
  const [attachmentMetaById, setAttachmentMetaById] = useState<Record<string, AttachmentMeta[]>>({});
  // #595: how many teams and players solved each challenge — same GET.
  const [solvesById, setSolvesById] = useState<Record<string, ChallengeSolves>>({});
  // Ordered hint purchases are position-based; the editor warns before a
  // ladder is reshaped. Null from the route means the history is unknown.
  const [hintPurchases, setHintPurchases] = useState<{ known: boolean; byId: Record<string, ClassicHintPurchaseSummary> }>({
    known: true,
    byId: {},
  });
  // Kept separate from list-load `hintPurchases` so a delayed `resource.reload()`
  // response cannot overwrite a fresher edit-session read.
  const [editHintPurchases, setEditHintPurchases] = useState<{
    id: string;
    known: boolean;
    byId: Record<string, ClassicHintPurchaseSummary>;
  } | null>(null);
  // The clock the status chips read, taken once per mount: a chip is a
  // statement about the stored state, not a live countdown.
  const [nowMs] = useState(() => Date.now());

  const resource = useAdminResource<AdminChallenge, Challenge, ChallengeEditor, ChallengePayload>({
    endpoint: "/api/admin/classic",
    describeError: describeClassicError,
    rows: CHALLENGE_ROWS,
    parseList: (data) => {
      const rows = Array.isArray(data.challenges) ? (data.challenges as AdminChallenge[]) : [];
      if (Array.isArray(data.stories)) {
        const read = data.stories as Story[];
        setStoryList((prev) => storyListAfterRead(prev, read, rows.map((row) => row.challenge.id)));
      }
      if (data.attachments && typeof data.attachments === "object") {
        setAttachmentMetaById(data.attachments as Record<string, AttachmentMeta[]>);
      }
      if (data.solves && typeof data.solves === "object") setSolvesById(data.solves as Record<string, ChallengeSolves>);
      if (data.hintPurchases === null) setHintPurchases({ known: false, byId: {} });
      else if (data.hintPurchases && typeof data.hintPurchases === "object") {
        setHintPurchases({ known: true, byId: data.hintPurchases as Record<string, ClassicHintPurchaseSummary> });
      }
      return {
        rows,
        categories: Array.isArray(data.categories) ? (data.categories as string[]) : [],
      };
    },
    loadErrorMessage: "Couldn't load challenges — check your connection and try again.",
    // The route echoes the STORED (trimmed) flag alongside the challenge;
    // falling back to the payload's own flag would leave the list holding
    // something the store never actually wrote.
    parseUpsert: (data, payload) => {
      const challenge = data.challenge as Challenge | undefined;
      if (!challenge) return null;
      return {
        challenge,
        flag: (data.flag as string | undefined) ?? payload.flag,
        hints: Array.isArray(data.hints) ? (data.hints as AdminChallenge["hints"]) : [],
      };
    },
    toPayload: payloadFromEditor,
    rowPayload: payloadFromRow,
    initialRows: initialChallenges,
    initialLoaded,
    initialCategories,
    // A summary of a write does not outlive the next write (#127).
    onWrite: () => bundleImport.retire(),
  });
  const { rows: challenges, categories, loaded, reorderPending } = resource;
  useDropDeletedSteps(
    challenges.map((row) => row.challenge.id),
    (drop) => setStoryList((prev) => ({ ...prev, stories: drop(prev.stories) })),
  );

  // Ordered hint purchases are position-based; the editor warns before a
  // ladder is reshaped. Refresh hint purchases when entering edit mode so
  // purchases made after mount are not missed; if refresh fails, mark
  // purchases as unknown to fail safe.
  const editingId = resource.editing?.mode === "edit" ? resource.editing.id : null;
  useEffect(() => {
    if (!editingId) return;
    let cancelled = false;
    fetch("/api/admin/classic")
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        const data = await parseJson<{ hintPurchases?: Record<string, ClassicHintPurchaseSummary> | null }>(res);
        if (cancelled) return;
        if (data.hintPurchases === null) setEditHintPurchases({ id: editingId, known: false, byId: {} });
        else if (data.hintPurchases && typeof data.hintPurchases === "object") {
          setEditHintPurchases({ id: editingId, known: true, byId: data.hintPurchases });
        }
      })
      .catch((err) => {
        if (cancelled) return;
        console.error("Failed to refresh hint purchases:", err);
        setEditHintPurchases({ id: editingId, known: false, byId: {} });
      });
    return () => {
      cancelled = true;
    };
  }, [editingId]);

  // Category editing (input, in-flight flag, refusal) and its writes; the
  // list itself is the resource's because the same GET and a bulk import own
  // it.
  const categoryEditor = useCategoryEditor({
    endpoint: "/api/admin/classic",
    describeError: describeClassicError,
    categories,
    setCategories: resource.setCategories,
    usageCount: (name) => categoryUsageCount(challenges, name),
    // A rename rewrites every challenge in the category, so the rows on
    // screen still carry the old name until the list is re-read. Without
    // this the panel keeps grouping them under a heading the store no
    // longer has.
    afterRename: resource.reload,
  });

  // The bulk import/export flow (textarea, file pick, `{import}` POST,
  // after-import summary) — see components/admin/use-bundle-import.ts. On
  // success both lists are re-read from the server, never hand-patched.
  // The import goes to `/api/admin/classic/bundle`, which sits outside the
  // Next proxy and reads a body of tens of MB: a bundle with files would be
  // cut at the proxy's 10 MB on `/api/admin/classic`.
  const bundleImport = useBundleImport<ClassicImportSummary>({
    endpoint: "/api/admin/classic/bundle",
    describeError: describeClassicError,
    parse: parseBundle,
    parseSummary: (reply) => ({
      created: reply.created ?? 0,
      updated: reply.updated ?? 0,
      categories: reply.categories ?? 0,
      ...(reply.stories !== undefined ? { stories: reply.stories } : {}),
      ...(reply.files !== undefined ? { files: reply.files } : {}),
    }),
    afterImport: resource.reload,
  });

  // "Include files": off by default, so an export stays the small
  // metadata-only file unless the organizer asks for the bytes. Those are
  // not in the panel's state, so an export with them reads them first.
  const [includeFiles, setIncludeFiles] = useState(false);
  const [exportPending, setExportPending] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  async function exportChallenges() {
    setExportError(null);
    let files: AttachmentFile[] | undefined;
    if (includeFiles) {
      setExportPending(true);
      try {
        const res = await fetch("/api/admin/classic/bundle");
        const data = await parseJson<{ attachmentFiles?: AttachmentFile[]; error?: string }>(res);
        if (!res.ok || !Array.isArray(data.attachmentFiles)) {
          setExportError(`Couldn't read the files: ${describeClassicError(res.status, data.error)}`);
          return;
        }
        files = data.attachmentFiles;
      } catch {
        setExportError(NETWORK_ERROR);
        return;
      } finally {
        setExportPending(false);
      }
    }
    downloadJson(serializeBundle(exportBundleFrom(challenges, categories, stories, attachmentMetaById, files)), "classic-challenges.json");
  }

  // Report upward whenever the board changes, once it is real. A report to
  // the parent's subscriber, not a setState of this component's own.
  useEffect(() => {
    if (loaded) onInventory?.(classicInventory(challenges, categories));
  }, [loaded, challenges, categories, onInventory]);

  const knob = (
    <AdminNumberField
      id="classic-cooldown-sec"
      label="Submission cooldown (sec)"
      help="Seconds a contestant must wait between flag submissions on the same challenge. 0 = no cooldown. Counted per contestant, not per team: each teammate has their own."
      value={classicCooldownSecInput}
      placeholder={String(CLASSIC_COOLDOWN_SEC)}
      disabled={pending}
      status={statusOf("classicCooldownSec")}
      onChange={setClassicCooldownSecInput}
      onBlur={() =>
        commitNumber("classicCooldownSec", classicCooldownSecInput, setClassicCooldownSecInput, "Submission cooldown (sec)")
      }
    />
  );

  // The settings-card slot, the category editor, the Challenges panel
  // (heading, Add, list-error line, the list) and the form plus both
  // confirmations below it are the shared frame — see its header for why the
  // pieces below are classic's and not the frame's.
  return (
    <ClassicTimeZoneContext.Provider value={timeZone}>
      <ClassicHintPurchasesContext.Provider
      value={
        editingId && editHintPurchases?.id === editingId
          ? { known: editHintPurchases.known, byId: editHintPurchases.byId }
          : hintPurchases
      }
    >
        <ChallengeFrame
          resource={resource}
          categoryEditor={categoryEditor}
          moduleSettings={moduleSettings}
          knob={knob}
          newEditor={newChallengeEditor}
          editorFromRow={editorFromChallenge}
          deleteConfirm={challengeDeleteConfirm}
          meta={(row) => {
            const solves = solvesLabel(solvesById[row.challenge.id]);
            const chip = statusChip(row.challenge, nowMs, timeZone);
            return (
              <>
                <span
                  data-status={chip.kind}
                  className={`mr-1.5 rounded border px-1.5 py-0.5 text-[10px] uppercase tracking-wide ${
                    chip.kind === "live"
                      ? "border-[#14b8a6]/40 text-[#14b8a6]"
                      : chip.kind === "scheduled"
                        ? "border-[#d4a017]/40 text-[#d4a017]"
                        : "border-white/15 text-zinc-400"
                  }`}
                >
                  {chip.label}
                </span>
                {row.challenge.points} pt
                {row.challenge.points === 1 ? "" : "s"}
                {solves && <> · {solves}</>}
              </>
            );
          }}
          Form={ChallengeForm}
          beforePanel={
            <AdminClassicStories
              key={storiesRev}
              loading={!resource.loaded}
              challenges={challenges.map((row) => ({ id: row.challenge.id, title: row.challenge.title }))}
              stories={stories}
              onSaved={(saved) => setStoryList((prev) => ({ stories: saved, rev: prev.rev + 1 }))}
            />
          }
          afterPanel={
            <ImportPanel
              exportDescription="Downloads every challenge currently on the board as one JSON file, flags included. Include files adds every uploaded file's bytes, so another box needs no re-upload."
              exportLabel="Export challenges"
              exportDisabled={challenges.length === 0}
              onExport={() => void exportChallenges()}
              exportPending={exportPending}
              exportError={exportError}
              includeFiles={includeFiles}
              onIncludeFiles={setIncludeFiles}
              notice={
                <>
                  Import never deletes existing challenges — anything already on the board that isn&rsquo;t in the file
                  is left untouched. Categories the bundle mentions are added to the existing list, never used to
                  replace it.
                </>
              }
              text={bundleImport.text}
              pending={bundleImport.pending}
              clientErrors={bundleImport.clientErrors}
              importErrors={bundleImport.importErrors}
              summary={bundleImport.result ? formatImportSummary(bundleImport.result) : null}
              canImport={bundleImport.canImport}
              onText={bundleImport.setText}
              onFile={(e) => void bundleImport.handleFile(e)}
              onSubmit={() => void bundleImport.submit()}
            />
          }
          intro="Drag a challenge to reorder it, or use Move up / Move down from its ⋯ menu. Contestants see them in this order within each category."
          reorderPending={reorderPending}
          onMove={(from, to) => void resource.move(from, to)}
        />
      </ClassicHintPurchasesContext.Provider>
    </ClassicTimeZoneContext.Provider>
  );
}
