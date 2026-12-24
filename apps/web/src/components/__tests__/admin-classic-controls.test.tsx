// @testing-library/react is not a dependency of this repo and must not be
// added just for this test. AdminClassicControls has one effect (the
// mount-time GET /api/admin/classic fetch), which never runs under
// `renderToStaticMarkup` — same pattern as admin-quiz-controls.test.tsx.
//
// The add/edit form and the delete ConfirmModal are gated behind `useState`
// in `AdminClassicControls` itself (`editing`, `deleteTarget`), so neither
// ever appears in a plain static render of that component — clicking "Edit"
// is a browser interaction this repo's test setup cannot simulate. The form
// (`ChallengeForm`) is exported specifically so its masking/preview/no-id
// properties can be proven by rendering it DIRECTLY — the same component
// `AdminClassicControls` mounts once an organizer clicks Edit, not a copy —
// rather than by driving the parent's state. Everything else (list rendering,
// keyboard move buttons, delete-confirmation gating) is proven either through
// the list markup (never gated) or through the exported pure helpers
// (`challengeDeleteConfirm`, `confirmPhraseFromTitle`, `isDraftValid`,
// `draftFromChallenge`, `payloadFromEditor`, `categoryUsageCount`, ...).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { CLASSIC_ID_RE } from "@/lib/classic-keys";
import { parseBundle, serializeBundle } from "@/lib/classic-io";
import type { AdminChallenge, Challenge } from "@/lib/classic-store";
import AdminClassicControls, {
  CLASSIC_POINTS_MAX,
  ChallengeForm,
  ClassicHintPurchasesContext,
  categoriesRequestBody,
  categoryUsageCount,
  changedOrderRows,
  challengeDeleteConfirm,
  confirmPhraseFromTitle,
  describeClassicError,
  draftFromChallenge,
  editorFromChallenge,
  emptyDraft,
  exportBundleFrom,
  formatImportSummary,
  isDraftValid,
  newChallengeEditor,
  payloadFromEditor,
  payloadFromRow,
  reorderChallenges,
  type ChallengeDraft,
} from "@/components/admin-classic-controls";
import { actor } from "@/lib/__tests__/audit-actor";

const noop = () => {};

const c1: Challenge = {
  id: "sql-injection-101-ab12cd",
  title: "SQL Injection 101",
  category: "Web",
  description: "Find the flag in the login form.",
  points: 50,
  order: 1,
};

const c2: Challenge = {
  id: "xss-basics-zz9kq2",
  title: "XSS Basics",
  category: "Web",
  description: "",
  points: 25,
  order: 2,
};

const row1: AdminChallenge = { challenge: c1, flag: "CTF{real}", hints: [] };
const row2: AdminChallenge = { challenge: c2, flag: "CTF{other}", hints: [] };

function renderControls(initialChallenges: AdminChallenge[] = [], initialCategories: string[] = ["Web"], loaded = true) {
  return renderToStaticMarkup(
    <AdminClassicControls
      initialLoaded={loaded}
      pending={false}
      classicCooldownSecInput="5"
      setClassicCooldownSecInput={noop}
      commitNumber={noop}
      initialChallenges={initialChallenges}
      initialCategories={initialCategories}
    />,
  );
}

describe("AdminClassicControls", () => {

  // Issue #331: an empty list and an unread one are different answers, and only
  // one of them means the organizer's content is gone. Every module tab used to
  // open by telling them it had — for 6-10 seconds on a real deployment.
  it("says Checking… while the first read is in flight, not that the board is empty", () => {
    const html = renderControls([], [], false);
    expect(html).toContain("Checking…");
    expect(html).not.toContain("No challenges yet.");
    expect(html).not.toContain("No categories yet");
  });
  it("renders the cooldown setting input with its current value", () => {
    const html = renderControls();
    expect(html).toContain("Submission cooldown (sec)");
    expect(html).toMatch(/value="5"/);
  });

  it("renders an Add challenge control and a placeholder when there are none", () => {
    const html = renderControls();
    expect(html).toContain("Add challenge");
    expect(html).toContain("No challenges yet.");
  });

  it("renders each challenge with edit and delete controls, never the placeholder", () => {
    const html = renderControls([row1]);
    expect(html).toContain(c1.title);
    expect(html).toContain("Edit");
    expect(html).toContain("Delete");
    expect(html).not.toContain("No challenges yet.");
  });

  // Dragging is a mouse gesture. The reorder controls must also exist as real
  // buttons, or an organizer who navigates by keyboard cannot order their own
  // challenge set at all. (Drag itself is not simulable — no testing-library
  // in this repo — the logic both paths call, `reorderChallenges`, is tested
  // directly below.)
  it("renders a keyboard-operable move control on every challenge", () => {
    const html = renderControls([row1, row2]);
    expect(html).toContain(`Move &quot;${c1.title}&quot; up`);
    expect(html).toContain(`Move &quot;${c2.title}&quot; down`);
    expect(html).toMatch(/Move up/);
    expect(html).toMatch(/Move down/);
  });

  // The component HOLDS the flag (that's the point — the edit form prefills
  // from it), but the collapsed list must not paint it: an organizer browsing
  // their challenges may well be doing it on a projector.
  it("keeps flags out of the collapsed list markup", () => {
    const html = renderControls([row1]);
    expect(html).toContain(c1.title);
    expect(html).not.toContain(row1.flag);
  });

  it("offers no id field in the collapsed view — ids are generated, never typed", () => {
    const html = renderControls([]);
    expect(html).not.toMatch(/name="id"/);
  });

  describe("category editor", () => {
    it("renders the category list with move and remove controls", () => {
      const html = renderControls([], ["Web", "Crypto"]);
      expect(html).toContain("Web");
      expect(html).toContain("Crypto");
      expect(html).toContain("Add category");
      // Inline chips: move left/right.
      expect(html).toContain('aria-label="Move &quot;Web&quot; left"');
      expect(html).toContain('aria-label="Move &quot;Crypto&quot; right"');
      expect(html).toContain("Remove");
    });

    it("shows a placeholder and disables Add challenge when there are no categories", () => {
      const html = renderControls([], []);
      expect(html).toContain("No categories yet");
      // disabled="" is how renderToStaticMarkup serializes a disabled
      // attribute; matched against the specific <button>...Add challenge
      // element rather than anywhere in the document.
      expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Add challenge</);
    });
  });

  // The bulk panel is a <details>/<summary> pair, not a `useState` toggle —
  // its content appears in a static render regardless of open/closed, which
  // is what lets these controls be proven here at all (see this file's own
  // header comment on why a `useState`-gated section cannot be).
  describe("bulk import / export panel", () => {
    it("renders the bulk panel with import and export controls", () => {
      const html = renderControls([row1]);
      expect(html).toMatch(/bulk import/i);
      expect(html).toContain('type="file"');
      expect(html).toMatch(/export/i);
    });

    it("states that import never deletes", () => {
      const html = renderControls([row1]);
      expect(html).toMatch(/never deletes|not delete|leaves .* untouched/i);
    });

    it("builds an export bundle from the loaded board, flags included", () => {
      const bundle = exportBundleFrom([row1], ["Web"]);
      // No files: version 2, so a box on an older build still imports it.
      expect(bundle.version).toBe(2);
      expect(bundle.categories).toEqual(["Web"]);
      expect(bundle.challenges[0].flag).toBe(row1.flag);
      expect(bundle.challenges[0].id).toBe(row1.challenge.id);
    });

    it("produces an export that its own parser accepts", () => {
      const text = serializeBundle(exportBundleFrom([row1], ["Web"]));
      expect(parseBundle(text).ok).toBe(true);
    });

    it("emits hints for both ladder and single-hint challenges when a bundle carries any ladder (v5)", () => {
      const ladderRow = {
        challenge: { id: "c-1", title: "C1", category: "Web", description: "", points: 10, order: 0 },
        flag: "CTF{1}",
        hints: [{ text: "first", cost: 5 }, { text: "second", cost: null }],
      };
      const singleHintRow = {
        challenge: { id: "c-2", title: "C2", category: "Web", description: "", points: 10, order: 1 },
        flag: "CTF{2}",
        hints: [{ text: "only", cost: null }],
      };
      const bundle = exportBundleFrom([ladderRow, singleHintRow], ["Web"]);
      expect(bundle.version).toBe(5);
      expect(bundle.challenges[0].hints).toEqual([{ text: "first", cost: 5 }, { text: "second", cost: null }]);
      expect(bundle.challenges[1].hints).toEqual([{ text: "only", cost: null }]);
      expect(bundle.challenges[1]).not.toHaveProperty("hint");
      const parsed = parseBundle(serializeBundle(bundle));
      expect(parsed.ok).toBe(true);
    });

    it("offers Include files next to Export, unticked by default", () => {
      const html = renderControls([row1]);
      expect(html).toContain("Include files");
      expect(html).not.toMatch(/<input[^>]*type="checkbox"[^>]*checked=""/);
    });

    it("leaves attachmentFiles out of an export without files", () => {
      expect("attachmentFiles" in exportBundleFrom([row1], ["Web"])).toBe(false);
    });

    // "Include files" ticked on a board whose challenges hold no uploads:
    // nothing to embed, so the bundle is the version-2 file an older box reads.
    it("stamps version 2 and omits the key when Include files finds no uploads", () => {
      const bundle = exportBundleFrom([row1], ["Web"], [], {}, []);
      expect(bundle.version).toBe(2);
      expect("attachmentFiles" in bundle).toBe(false);
    });

    it("embeds the files of the uploads it exports, and its own parser accepts the result", () => {
      const sha = "ab".repeat(32);
      const meta = { [row1.challenge.id]: [{ name: "cap.pcap", size: 3, sha256: sha }] };
      const files = [
        { item: row1.challenge.id, sha256: sha, bytes: "AAAA" },
        // A file for a challenge the export does not carry is left out:
        // the parser refuses bytes for an upload the bundle does not name.
        { item: "ghost-zz99zz", sha256: sha, bytes: "AAAA" },
      ];
      const bundle = exportBundleFrom([row1], ["Web"], [], meta, files);
      expect(bundle.attachmentFiles).toEqual([{ item: row1.challenge.id, sha256: sha, bytes: "AAAA" }]);
      // Files alone need version 3; 4 is for visibility, which this board lacks.
      expect(bundle.version).toBe(3);
      const parsed = parseBundle(serializeBundle(bundle));
      if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
      expect(parsed.bundle.attachmentFiles).toHaveLength(1);
    });
  });

  // `formatImportSummary` is the pure function behind the after-import
  // message — pulled out specifically because `importResult` is `useState`
  // and this file's `renderControls` uses `renderToStaticMarkup`, which never
  // runs a click handler or touches post-mount state. Without this extracted,
  // the pluralization ternary (and the created/updated interpolation next to
  // it) would ship untested.
  describe("formatImportSummary", () => {
    it("pluralizes categories for anything other than exactly one", () => {
      expect(formatImportSummary({ created: 1, updated: 0, categories: 0 })).toBe(
        "Imported: 1 created, 0 updated. (0 categories listed in the file.)",
      );
      expect(formatImportSummary({ created: 3, updated: 2, categories: 2 })).toBe(
        "Imported: 3 created, 2 updated. (2 categories listed in the file.)",
      );
    });

    it("says how many files the import filled, when the bundle carried any", () => {
      expect(formatImportSummary({ created: 1, updated: 0, categories: 1, files: 2 })).toBe(
        "Imported: 1 created, 0 updated. (1 category listed in the file.) 2 files filled from the bundle.",
      );
      expect(formatImportSummary({ created: 1, updated: 0, categories: 1, files: 1 })).toMatch(/1 file filled/);
    });

    it("uses the singular for exactly one category", () => {
      expect(formatImportSummary({ created: 0, updated: 5, categories: 1 })).toBe(
        "Imported: 0 created, 5 updated. (1 category listed in the file.)",
      );
    });
  });
});

describe("ChallengeForm — the masking/preview/no-id properties an organizer actually sees", () => {
  function renderForm(overrides: Partial<Parameters<typeof ChallengeForm>[0]> = {}) {
    const editor = editorFromChallenge(row1);
    return renderToStaticMarkup(
      <ChallengeForm
        editor={editor}
        categories={["Web"]}
        pending={false}
        error={null}
        flagRevealed={false}
        setFlagRevealed={noop}
        onChange={noop}
        onCancel={noop}
        onSubmit={noop}
        {...overrides}
      />,
    );
  }

  // Present the stored flag as a value the organizer can edit — the whole
  // argument for storing it in plaintext — but never rendered in the clear.
  it("prefills the existing flag when editing, masked until revealed", () => {
    const html = renderForm();
    expect(html).toContain('type="password"');
    expect(html).toMatch(/value="CTF{real}"/);
    expect(html).toMatch(/reveal/i);
  });

  it("switches to a plain text input once revealed", () => {
    const html = renderForm({ flagRevealed: true });
    expect(html).toContain('type="text"');
    expect(html).not.toContain('type="password"');
    expect(html).toMatch(/hide/i);
  });

  // No input the organizer can type an id into, on a NEW challenge either.
  it("offers no id input on a new challenge — the id is generated at save", () => {
    const html = renderToStaticMarkup(
      <ChallengeForm
        editor={newChallengeEditor(1, "Web")}
        categories={["Web"]}
        pending={false}
        error={null}
        flagRevealed={false}
        setFlagRevealed={noop}
        onChange={noop}
        onCancel={noop}
        onSubmit={noop}
      />,
    );
    expect(html).not.toMatch(/<input[^>]*name="id"/);
    // id shows nowhere as an editable value; it's stated as generated.
    expect(html).toMatch(/generated from the title/i);
  });

  it("shows the fixed, non-editable id on an existing challenge", () => {
    const html = renderForm();
    expect(html).toContain(c1.id);
    expect(html).toMatch(/fixed for the life of the challenge/i);
  });

  it("warns when a purchased ladder is reordered, but not while its shape is unchanged", () => {
    const editor = editorFromChallenge({
      challenge: c1,
      flag: "f",
      hints: [{ text: "one", cost: null }, { text: "two", cost: null }],
    });
    const render = (current: typeof editor, byId: Record<string, { count: number; maxLevel: number }> = { [c1.id]: { count: 2, maxLevel: 2 } }) =>
      renderToStaticMarkup(
        <ClassicHintPurchasesContext.Provider value={{ known: true, byId }}>
          <ChallengeForm
            editor={current}
            categories={["Web"]}
            pending={false}
            error={null}
            flagRevealed={false}
            setFlagRevealed={noop}
            onChange={noop}
            onCancel={noop}
            onSubmit={noop}
          />
        </ClassicHintPurchasesContext.Provider>,
      );

    expect(render(editor)).not.toMatch(/purchase.*point at these rungs/i);

    const reordered = {
      ...editor,
      draft: { ...editor.draft, hints: [editor.draft.hints[1], editor.draft.hints[0]] },
    };
    expect(render(reordered)).toMatch(/2 purchases already point at these rungs by position/i);

    const cleared = {
      ...editor,
      draft: { ...editor.draft, hints: [editor.draft.hints[0], { ...editor.draft.hints[1], text: "" }] },
    };
    expect(render(cleared)).toMatch(/2 purchases already point at these rungs by position/i);

    // Removing an unpurchased trailing rung (level 2 when maxLevel is 1) does not warn;
    // removing the purchased rung (level 1) still warns.
    expect(render(cleared, { [c1.id]: { count: 1, maxLevel: 1 } })).not.toMatch(/purchase.*point at these rungs/i);
    const removedFirst = {
      ...editor,
      draft: { ...editor.draft, hints: [editor.draft.hints[1]] },
    };
    expect(render(removedFirst, { [c1.id]: { count: 1, maxLevel: 1 } })).toMatch(
      /1 purchase already point at these rungs by position/i,
    );

    const filledAppend = {
      ...editor,
      draft: {
        ...editor.draft,
        hints: [...editor.draft.hints, { id: "hint-row-new", text: "three", cost: "" }],
      },
    };
    expect(render(filledAppend)).not.toMatch(/purchase.*point at these rungs/i);

    // Appending into a level that was previously purchased and deleted reuses that position.
    expect(render(filledAppend, { [c1.id]: { count: 3, maxLevel: 3 } })).toMatch(
      /3 purchases already point at these rungs by position/i,
    );

    const blankAppend = {
      ...editor,
      draft: {
        ...editor.draft,
        hints: [...editor.draft.hints, { id: "hint-row-blank", text: "", cost: "" }],
      },
    };
    expect(render(blankAppend)).not.toMatch(/purchase.*point at these rungs/i);

    // A challenge id like `constructor` must not read Object.prototype.constructor.
    const ctorEditor = editorFromChallenge({
      challenge: { ...c1, id: "constructor" },
      flag: "f",
      hints: [{ text: "one", cost: null }, { text: "two", cost: null }],
    });
    const ctorReordered = {
      ...ctorEditor,
      draft: { ...ctorEditor.draft, hints: [ctorEditor.draft.hints[1], ctorEditor.draft.hints[0]] },
    };
    expect(render(ctorReordered, {})).not.toMatch(/purchase.*point at these rungs/i);
  });

  it("warns that purchase history is unknown instead of implying there are none", () => {
    const editor = editorFromChallenge({
      challenge: c1,
      flag: "f",
      hints: [{ text: "one", cost: null }],
    });
    const html = renderToStaticMarkup(
      <ClassicHintPurchasesContext.Provider value={{ known: false, byId: {} }}>
        <ChallengeForm
          editor={editor}
          categories={["Web"]}
          pending={false}
          error={null}
          flagRevealed={false}
          setFlagRevealed={noop}
          onChange={noop}
          onCancel={noop}
          onSubmit={noop}
        />
      </ClassicHintPurchasesContext.Provider>,
    );
    expect(html).toMatch(/purchase history could not be read/i);
  });

  // The preview renders through the SAME <Markdown> component the contestant
  // board uses. A second renderer here would drift and stop being a preview
  // of anything real.
  it("previews the description through the same renderer the board uses", () => {
    const editor = editorFromChallenge({ challenge: { ...c1, description: "**b**" }, flag: "f", hints: [] });
    const html = renderToStaticMarkup(
      <ChallengeForm
        editor={editor}
        categories={["Web"]}
        pending={false}
        error={null}
        flagRevealed={false}
        setFlagRevealed={noop}
        onChange={noop}
        onCancel={noop}
        onSubmit={noop}
      />,
    );
    expect(html).toMatch(/<strong[^>]*>b<\/strong>/);
  });
});

describe("draftFromChallenge", () => {
  it("prefills the flag, title, category and description when editing an existing challenge", () => {
    const draft = draftFromChallenge(row1);
    expect(draft.flag).toBe(row1.flag);
    expect(draft.title).toBe(c1.title);
    expect(draft.category).toBe(c1.category);
    expect(draft.description).toBe(c1.description);
    expect(draft.points).toBe(String(c1.points));
  });

  it("carries no id or order field for the form to change", () => {
    expect(Object.keys(draftFromChallenge(row1))).not.toContain("id");
    expect(Object.keys(draftFromChallenge(row1))).not.toContain("order");
    expect(Object.keys(emptyDraft())).not.toContain("id");
    expect(Object.keys(emptyDraft())).not.toContain("order");
  });
});

// A challenge's id is the field name in `ctf:classic:challenges`,
// `ctf:classic:flag` and `ctf:classic:flagnorm` AND the reference every
// contestant's `ctf:classic:solves:<login>` row is recorded against. Change
// it on an existing challenge and every banked solve is orphaned.
describe("payloadFromEditor — an edit can never change a challenge's id", () => {
  it("submits the stored id even when every other field has been rewritten", () => {
    const editor = editorFromChallenge(row1);
    const draft: ChallengeDraft = {
      title: "A completely different title",
      category: "Web",
      description: "New description",
      points: "999",
      flag: "CTF{changed}",
      caseSensitive: false,
      hints: [],
      enabled: true,
      releaseAt: "",
    };
    const payload = payloadFromEditor({ ...editor, draft }, () => "generated-from-the-new-title");
    expect(payload.id).toBe(c1.id);
    // Non-vacuity: the rewrite really did land.
    expect(payload.title).toBe("A completely different title");
    expect(payload.points).toBe(999);
    expect(payload.flag).toBe("CTF{changed}");
  });

  it("keeps the id across a title that would generate a different one", () => {
    const editor = editorFromChallenge({ challenge: { ...c1, id: "legacy-hand-typed-id" }, flag: "f", hints: [] });
    const payload = payloadFromEditor({ ...editor, draft: { ...editor.draft, title: "New title entirely" } });
    expect(payload.id).toBe("legacy-hand-typed-id");
  });

  it("keeps the challenge's existing position rather than re-deriving one", () => {
    const editor = editorFromChallenge({ challenge: { ...c1, order: 7 }, flag: "f", hints: [] });
    expect(payloadFromEditor(editor).order).toBe(7);
  });

  it("generates an id from the title for a NEW challenge", () => {
    const editor = newChallengeEditor(4, "Web");
    const draft: ChallengeDraft = { ...editor.draft, title: "SQL Injection 101", flag: "CTF{x}" };
    const payload = payloadFromEditor({ ...editor, draft });
    expect(payload.id).toMatch(CLASSIC_ID_RE);
    expect(payload.id).toContain("sql-injection-101");
    expect(payload.order).toBe(4);
  });

  it("mints a DIFFERENT id for each new challenge with the same title", () => {
    const editor = newChallengeEditor(1, "Web");
    const draft: ChallengeDraft = { ...editor.draft, title: "Same title twice", flag: "f" };
    const first = payloadFromEditor({ ...editor, draft }).id;
    const second = payloadFromEditor({ ...editor, draft }).id;
    expect(first).not.toBe(second);
  });

  it("carries exactly the wire contract's challenge keys, nothing more", () => {
    const payload = payloadFromEditor(editorFromChallenge(row1));
    expect(Object.keys(payload).sort()).toEqual(
      ["category", "description", "flag", "hints", "id", "order", "points", "title"].sort(),
    );
  });
});

describe("exportBundleFrom", () => {
  // The CLIENT-side export must emit exactly what the server's exportBundle
  // emits — this path silently dropped caseSensitive AND hints, and a
  // re-import of such a bundle downgrades grading and deletes hints
  // (CodeRabbit #210; the same #196 downgrade class, in the client door).
  it("round-trips caseSensitive and hints, present only when set", () => {
    const rows: AdminChallenge[] = [
      { challenge: { ...c1, caseSensitive: true }, flag: "CTF{real}", hints: [{ text: "Look closer.", cost: null }] },
      { challenge: c2, flag: "CTF{other}", hints: [] },
    ];
    const bundle = exportBundleFrom(rows, ["Web"]);
    expect(bundle.version).toBe(2);
    expect(bundle.challenges[0]).toMatchObject({ caseSensitive: true, hint: "Look closer." });
    expect(bundle.challenges[0]).not.toHaveProperty("hints");
    expect(bundle.challenges[1]).not.toHaveProperty("caseSensitive");
    expect(bundle.challenges[1]).not.toHaveProperty("hint");
  });
});

// #463: the client export is the organizer's backup door, so it must carry
// the stories the server's exportBundle carries — or a re-import silently
// flattens every chain.
describe("exportBundleFrom — stories (#463)", () => {
  const story = { id: "op", title: "Operation", intro: "Begin here.", steps: [c1.id] };
  it("carries the stories, and its own parser accepts the result", () => {
    const bundle = exportBundleFrom([row1], ["Web"], [story]);
    expect(bundle.stories).toEqual([story]);
    const parsed = parseBundle(serializeBundle(bundle));
    expect(parsed.ok && parsed.bundle.stories).toEqual([story]);
  });
  it("drops a step whose challenge is not in the export, so the file still parses", () => {
    const bundle = exportBundleFrom([row1], ["Web"], [{ ...story, steps: [c1.id, "gone-zz99zz"] }]);
    expect(bundle.stories?.[0].steps).toEqual([c1.id]);
    expect(parseBundle(serializeBundle(bundle)).ok).toBe(true);
  });
});

describe("exportBundleFrom — attachments (#186)", () => {
  it("carries each challenge's attachment metadata, and parses", () => {
    const meta = [{ name: "cap.pcap", size: 10, sha256: "ab".repeat(32) }];
    const bundle = exportBundleFrom([row1], ["Web"], [], { [c1.id]: meta });
    expect(bundle.challenges[0].attachments).toEqual(meta);
    expect(parseBundle(serializeBundle(bundle)).ok).toBe(true);
    expect(exportBundleFrom([row1], ["Web"]).challenges[0]).not.toHaveProperty("attachments");
  });
});

describe("formatImportSummary — stories (#463)", () => {
  it("names the stories a v2 file carried, and stays silent for a v1 file", () => {
    expect(formatImportSummary({ created: 1, updated: 0, categories: 1, stories: 2 })).toBe(
      "Imported: 1 created, 0 updated. (1 category, 2 stories listed in the file.)",
    );
    expect(formatImportSummary({ created: 1, updated: 0, categories: 1, stories: 1 })).toMatch(/1 story listed/);
    expect(formatImportSummary({ created: 1, updated: 0, categories: 1 })).not.toMatch(/stor/);
  });
});

describe("AdminClassicControls — stories editor (#463)", () => {
  it("renders the story editor below the categories, with the seeded story and its steps", () => {
    const html = renderToStaticMarkup(
      <AdminClassicControls
        initialLoaded
        pending={false}
        classicCooldownSecInput="5"
        setClassicCooldownSecInput={noop}
        commitNumber={noop}
        initialChallenges={[row1, row2]}
        initialCategories={["Web"]}
        initialStories={[{ id: "op", title: "Operation Red", intro: "", steps: [c2.id, c1.id] }]}
      />,
    );
    const categoriesAt = html.indexOf(">Categories<");
    const storiesAt = html.indexOf(">Stories<");
    expect(categoriesAt).toBeGreaterThan(-1);
    expect(storiesAt).toBeGreaterThan(categoriesAt);
    expect(html).toContain("Operation Red");
    // Steps in story order, by challenge title.
    expect(html.indexOf(c2.title, storiesAt)).toBeLessThan(html.indexOf(c1.title, storiesAt));
  });
});

describe("payloadFromRow", () => {
  it("round-trips a stored row unchanged, so a reorder re-saves only the order", () => {
    const payload = payloadFromRow({ challenge: { ...c1, order: 3 }, flag: "CTF{real}", hints: [] });
    expect(payload).toEqual({
      id: c1.id,
      title: c1.title,
      category: c1.category,
      description: c1.description,
      points: c1.points,
      order: 3,
      flag: "CTF{real}",
      hints: [],
    });
  });

  // #279: the reorder write-back re-saves the row through the upsert route,
  // which treats an absent caseSensitive as false — so dragging a
  // case-sensitive challenge used to silently downgrade its grading.
  it("carries caseSensitive when it is on, so a reorder cannot downgrade the grading", () => {
    const payload = payloadFromRow({ challenge: { ...c1, caseSensitive: true }, flag: "CTF{real}", hints: [] });
    expect(payload.caseSensitive).toBe(true);
  });

  it("omits caseSensitive when it is off, matching the stored shape", () => {
    expect("caseSensitive" in payloadFromRow({ challenge: c1, flag: "CTF{real}", hints: [] })).toBe(false);
  });
});

describe("reorderChallenges", () => {
  const rows = (...ids: string[]): AdminChallenge[] =>
    ids.map((id, i) => ({ challenge: { ...c1, id, title: `Title ${id}`, order: i + 1 }, flag: "f", hints: [] }));

  const shape = (list: AdminChallenge[]) => list.map((r) => [r.challenge.id, r.challenge.order] as const);

  it("moves a row down and renumbers every position from 1", () => {
    expect(shape(reorderChallenges(rows("a", "b", "c", "d"), 0, 2))).toEqual([
      ["b", 1],
      ["c", 2],
      ["a", 3],
      ["d", 4],
    ]);
  });

  it("moves a row up and renumbers every position from 1", () => {
    expect(shape(reorderChallenges(rows("a", "b", "c", "d"), 3, 0))).toEqual([
      ["d", 1],
      ["a", 2],
      ["b", 3],
      ["c", 4],
    ]);
  });

  it("never mutates the list it was given", () => {
    const before = rows("a", "b", "c");
    reorderChallenges(before, 0, 2);
    expect(shape(before)).toEqual([
      ["a", 1],
      ["b", 2],
      ["c", 3],
    ]);
  });

  it("treats an out-of-range index as a no-op rather than a silent renumbering", () => {
    const sparse: AdminChallenge[] = [
      { challenge: { ...c1, id: "a", order: 0 }, flag: "f", hints: [] },
      { challenge: { ...c1, id: "b", order: 40 }, flag: "f", hints: [] },
    ];
    expect(shape(reorderChallenges(sparse, 0, 5))).toEqual([
      ["a", 0],
      ["b", 40],
    ]);
  });
});

describe("changedOrderRows", () => {
  const rows = (...ids: string[]): AdminChallenge[] =>
    ids.map((id, i) => ({ challenge: { ...c1, id, order: i + 1 }, flag: "f", hints: [] }));

  it("names exactly the challenges a move has to write back", () => {
    const before = rows("a", "b", "c", "d");
    const after = reorderChallenges(before, 0, 1);
    expect(changedOrderRows(before, after).map((r) => r.challenge.id).sort()).toEqual(["a", "b"]);
  });

  it("is empty when nothing moved, so a no-op drag writes nothing", () => {
    const before = rows("a", "b", "c");
    expect(changedOrderRows(before, reorderChallenges(before, 1, 1))).toEqual([]);
  });
});

describe("isDraftValid", () => {
  const base: ChallengeDraft = { ...emptyDraft("Web"), title: "t", flag: "f" };
  const categories = ["Web"];

  it("accepts a fully-filled draft", () => {
    expect(isDraftValid(base, categories)).toBe(true);
  });

  it("rejects a missing title", () => {
    expect(isDraftValid({ ...base, title: "" }, categories)).toBe(false);
    expect(isDraftValid({ ...base, title: "   " }, categories)).toBe(false);
  });

  it("rejects a category not in the current category list", () => {
    expect(isDraftValid({ ...base, category: "Crypto" }, categories)).toBe(false);
  });

  it("rejects a missing flag", () => {
    expect(isDraftValid({ ...base, flag: "" }, categories)).toBe(false);
    expect(isDraftValid({ ...base, flag: "   " }, categories)).toBe(false);
  });

  it("rejects a non-integer or out-of-range points value", () => {
    expect(isDraftValid({ ...base, points: "1.5" }, categories)).toBe(false);
    expect(isDraftValid({ ...base, points: "" }, categories)).toBe(false);
    expect(isDraftValid({ ...base, points: "-1" }, categories)).toBe(false);
    expect(isDraftValid({ ...base, points: String(CLASSIC_POINTS_MAX + 1) }, categories)).toBe(false);
  });

  it("rejects a hint price the browser can't read, but accepts a blank one", () => {
    const hint = { id: "h", text: "look here", cost: "" };
    expect(isDraftValid({ ...base, hints: [hint] }, categories)).toBe(true);
    expect(isDraftValid({ ...base, hints: [{ ...hint, costUnreadable: true }] }, categories)).toBe(false);
  });

  it("accepts points at the maximum", () => {
    expect(isDraftValid({ ...base, points: String(CLASSIC_POINTS_MAX) }, categories)).toBe(true);
  });

  it("rejects a description longer than MARKDOWN_MAX", () => {
    expect(isDraftValid({ ...base, description: "x".repeat(4001) }, categories)).toBe(false);
  });
});

describe("confirmPhraseFromTitle", () => {
  it("uses a short title verbatim", () => {
    expect(confirmPhraseFromTitle("SQL Injection 101", "fallback-id")).toBe("SQL Injection 101");
  });

  it("collapses whitespace", () => {
    expect(confirmPhraseFromTitle("  SQL   Injection\n101 ", "fallback-id")).toBe("SQL Injection 101");
  });

  it("truncates a long title at a word boundary rather than mid-word", () => {
    const long = "A Very Long Challenge Title That Goes On For Quite A While Indeed Truly";
    const phrase = confirmPhraseFromTitle(long, "fallback-id");
    expect(phrase.length).toBeLessThanOrEqual(48);
    expect(long.startsWith(phrase)).toBe(true);
    expect(phrase.endsWith(" ")).toBe(false);
  });

  // THE guard: `ConfirmModal` treats an empty `requireType` as "no
  // confirmation required" (see its own comment), so a blank/whitespace-only
  // title must never produce an empty phrase — it must fall back to
  // something that is always non-empty.
  it("falls back to the id for a blank title, never returning an empty string", () => {
    expect(confirmPhraseFromTitle("", "sql-injection-101-ab12cd")).toBe("sql-injection-101-ab12cd");
    expect(confirmPhraseFromTitle("   ", "sql-injection-101-ab12cd")).toBe("sql-injection-101-ab12cd");
  });
});

describe("challengeDeleteConfirm", () => {
  it("requires typing the challenge's own title to confirm — not a generic phrase", () => {
    const copy = challengeDeleteConfirm(c1);
    expect(copy.requireType).toBe(c1.title);
    expect(copy.title).toContain(c1.title);
  });

  it("still shows the id, so a shared title prefix is never ambiguous", () => {
    expect(challengeDeleteConfirm(c1).body).toContain(c1.id);
  });

  it("promises only what deletion actually does — the challenge goes, banked points stay", () => {
    const { body } = challengeDeleteConfirm(c1);
    expect(body).toMatch(/removes the challenge/i);
    expect(body).toMatch(/points already banked.*(stay|remain)/i);
    expect(body).toMatch(/master reset/i);
  });

  // The non-negotiable guard, exercised end to end through the real function
  // a click handler calls: a whitespace-only title must never leave
  // `requireType` empty, or `ConfirmModal` treats the confirmation as not
  // required at all and the challenge deletes on a single click.
  it("never produces an empty requireType, even for a whitespace-only title", () => {
    const blank: Challenge = { ...c1, title: "   " };
    const copy = challengeDeleteConfirm(blank);
    expect(copy.requireType.length).toBeGreaterThan(0);
    expect(copy.requireType).toBe(c1.id);
  });
});

describe("describeClassicError", () => {
  it("surfaces a 400 validation error as the store's own message", () => {
    expect(describeClassicError(400, "Invalid challenge id: !!")).toBe("Invalid challenge id: !!");
  });

  it("surfaces a 503 infrastructure failure distinctly from a validation error", () => {
    const msg = describeClassicError(503, "classic store write failed");
    expect(msg).not.toBe("classic store write failed");
    expect(msg).toMatch(/unavailable/i);
  });

  it("never claims the payload was bad when the store itself failed", () => {
    const msg = describeClassicError(503, "classic store write failed");
    expect(msg.toLowerCase()).not.toContain("invalid");
  });
});

describe("categoryUsageCount", () => {
  it("counts exactly the challenges filed under a category", () => {
    expect(categoryUsageCount([row1, row2], "Web")).toBe(2);
    expect(categoryUsageCount([row1, row2], "Crypto")).toBe(0);
  });

  it("is case-sensitive against the exact stored category string", () => {
    expect(categoryUsageCount([row1], "web")).toBe(0);
  });
});

// Wire-contract test: drives `categoriesRequestBody` — the EXACT function
// `postCategories` builds every categories POST body from — straight into
// the REAL `/api/admin/classic` route handler, with only the route's own
// dependencies (auth, the store, the audit pipeline) faked out. This is
// deliberately NOT a reimplementation of the route's dispatch rule as a local
// assertion: it proves the actual server-side parser (Task 7's
// `Object.keys(body).length === 1 && keys[0] === "categories"` check, see
// route.ts) accepts what this client sends. Mirrors
// api/admin/classic/__tests__/route.test.ts's own mocking setup.
const {
  requireAdmin: wireRequireAdmin,
  setCategories: wireSetCategories,
  upsertChallenge: wireUpsertChallenge,
  listChallengesForAdmin: wireListChallengesForAdmin,
  listCategories: wireListCategories,
  deleteChallenge: wireDeleteChallenge,
  writeAdminAudit: wireWriteAdminAudit,
} = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  setCategories: vi.fn(),
  upsertChallenge: vi.fn(),
  listChallengesForAdmin: vi.fn(),
  listCategories: vi.fn(),
  deleteChallenge: vi.fn(),
  writeAdminAudit: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/admin-auth", () => ({ requireAdmin: wireRequireAdmin }));
vi.mock("@/lib/classic-store", async () => {
  const actual = await vi.importActual<typeof import("@/lib/classic-store")>("@/lib/classic-store");
  return {
    ...actual,
    setCategories: wireSetCategories,
    upsertChallenge: wireUpsertChallenge,
    listChallengesForAdmin: wireListChallengesForAdmin,
    listCategories: wireListCategories,
    deleteChallenge: wireDeleteChallenge,
  };
});
// `adminErrorLabel` is the real (name+message, capped) implementation, not a
// mock — mirrors admin/classic/route.test.ts's idiom.
vi.mock("@/lib/admin-store", () => ({
  writeAdminAudit: wireWriteAdminAudit,
  adminErrorLabel: (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}`.slice(0, 200) : "non-Error throw"),
}));

const { POST: wirePOST } = await import("@/app/api/admin/classic/route");

describe("categories POST wire contract, proven against the real route", () => {
  beforeEach(() => {
    wireRequireAdmin.mockReset().mockResolvedValue({ ok: true, login: "alice", player: { ...actor("alice"), image: null, githubLogin: "alice" } });
    wireSetCategories.mockReset().mockImplementation(async (names: string[]) => names);
    wireWriteAdminAudit.mockReset().mockResolvedValue(undefined);
  });

  const post = (body: unknown) =>
    wirePOST(new Request("http://x/api/admin/classic", { method: "POST", body: JSON.stringify(body) }));

  it("the exact body this component sends is accepted by the real route", async () => {
    const res = await post(categoriesRequestBody(["Web", "Crypto"]));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ categories: ["Web", "Crypto"] });
  });

  // THE required mutation check: if `categoriesRequestBody` ever grows a
  // second key, this same call — through the SAME real route, not a
  // reimplementation of its rule — must start failing. Proven here directly
  // rather than only asserted about, so a future change to
  // `categoriesRequestBody` is caught by an actual protocol rejection.
  it("a body carrying one extra key alongside categories is rejected by the real route", async () => {
    const withExtraKey = { ...categoriesRequestBody(["Web"]), extra: true };
    const res = await post(withExtraKey);
    expect(res.status).toBe(400);
    expect(wireSetCategories).not.toHaveBeenCalled();
  });
});

// Case-sensitive flags (issue #193). The field passes through four hands —
// form draft, payload, route parser, store — and the failure mode of dropping
// it anywhere is silent: the challenge simply grades the forgiving way and
// nobody finds out until a contestant submits the right characters in the
// wrong case and is told they are wrong.
describe("caseSensitive survives the form round trip", () => {
  it("is omitted from the payload when off, so an unchanged challenge re-saves identically", () => {
    const editor = editorFromChallenge(row1);
    const payload = payloadFromEditor({ ...editor, draft: { ...editor.draft, caseSensitive: false } });
    expect("caseSensitive" in payload).toBe(false);
  });

  it("is sent as true when on", () => {
    const editor = editorFromChallenge(row1);
    const payload = payloadFromEditor({ ...editor, draft: { ...editor.draft, caseSensitive: true } });
    expect(payload.caseSensitive).toBe(true);
  });

  it("seeds the edit form as a real boolean, never undefined", () => {
    // The stored field is absent-when-false. Handing `undefined` to a checkbox
    // makes React flip the input from controlled to uncontrolled the first
    // time it is ticked, which is a console warning and a form that stops
    // tracking its own state.
    const draft = draftFromChallenge(row1);
    expect(typeof draft.caseSensitive).toBe("boolean");
  });

  it("seeds true from a stored case-sensitive challenge", () => {
    const draft = draftFromChallenge({
      ...row1,
      challenge: { ...row1.challenge, caseSensitive: true },
    });
    expect(draft.caseSensitive).toBe(true);
  });
});

// What the panel reports up to the shell for the setup checklist above it
// (see `ModuleInventory` in admin-module-setup.tsx): challenges AND
// categories, because "add a category first" is the classic board's first
// setup step and the checklist has to be able to tick it.
describe("classicInventory", () => {
  it("counts challenges and categories separately", async () => {
    const { classicInventory } = await import("@/components/admin-classic-controls");
    expect(classicInventory([], [])).toEqual({ items: 0, categories: 0, unlisted: 0, onBoard: 0 });
    expect(classicInventory([], ["Web", "Crypto"])).toEqual({ items: 0, categories: 2, unlisted: 0, onBoard: 0 });
  });

  // `unlisted` is what lets the checklist warn that authored challenges are
  // off the board — the state issue #344's seed produced, and one an organizer
  // can still reach by removing a category by hand.
  it("counts challenges the board will not render", async () => {
    const { classicInventory } = await import("@/components/admin-classic-controls");
    // Both rows are in "Web"; a list without it renders neither.
    expect(classicInventory([row1, row2], ["Crypto"])).toEqual({ items: 2, categories: 1, unlisted: 2, onBoard: 0 });
    expect(classicInventory([row1, row2], ["Web"])).toEqual({ items: 2, categories: 1, unlisted: 0, onBoard: 2 });
  });

  it("matches the category EXACTLY, because that is what the board filters on", async () => {
    const { classicInventory } = await import("@/components/admin-classic-controls");
    // challenge-board.tsx filters with `categories.includes(c.category)`, so a
    // row spelled "Web" against a stored "web" is invisible there. Counting it
    // as listed here would leave the organizer with no sign of it at all.
    expect(classicInventory([row1, row2], ["web"]).unlisted).toBe(2);
  });

  // The Hints warning (#828) needs the board contestants get: a disabled
  // challenge with no release time is not on it, a scheduled one will be, and
  // `items` (the setup checklist's "author a challenge" step) counts every row.
  it("counts listed challenges that are live or scheduled as on the board", async () => {
    const { classicInventory } = await import("@/components/admin-classic-controls");
    const now = Date.parse("2026-06-01T12:00:00Z");
    const disabled = { ...row2, challenge: { ...row2.challenge, enabled: false } };
    const scheduled = { ...row2, challenge: { ...row2.challenge, enabled: false, releaseAt: "2026-06-02T12:00:00Z" } };
    const released = { ...row2, challenge: { ...row2.challenge, enabled: false, releaseAt: "2026-05-31T12:00:00Z" } };
    expect(classicInventory([row1, disabled], ["Web"], now)).toMatchObject({ items: 2, onBoard: 1 });
    expect(classicInventory([row1, scheduled], ["Web"], now)).toMatchObject({ items: 2, onBoard: 2 });
    expect(classicInventory([row1, released], ["Web"], now)).toMatchObject({ items: 2, onBoard: 2 });
    expect(classicInventory([row1, row2], ["Crypto"], now)).toMatchObject({ items: 2, onBoard: 0 });
  });
});
