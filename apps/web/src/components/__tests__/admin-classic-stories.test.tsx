// The story editor's static render (#463). Transitions are the model's and
// are tested there; this pins what an organizer sees: each story's title and
// intro fields, its steps by challenge title with ↑ ↓ ✕, the "Add step"
// options (only challenges in no story), and New story / Save.

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import AdminClassicStories, { draftOnLoad } from "@/components/admin-classic-stories";

const challenges = [
  { id: "a-1", title: "Recon" },
  { id: "b-2", title: "Foothold" },
  { id: "c-3", title: "Loot" },
];
const render = (stories: Parameters<typeof AdminClassicStories>[0]["stories"], loading = false) =>
  renderToStaticMarkup(
    <AdminClassicStories challenges={challenges} stories={stories} loading={loading} onSaved={() => {}} />,
  );

describe("AdminClassicStories", () => {
  it("renders each step with its move and remove controls, ends disabled", () => {
    const html = render([{ id: "op", title: "Operation", intro: "Go.", steps: ["a-1", "b-2"] }]);
    expect(html).toContain('value="Operation"');
    expect(html).toContain("Go.");
    expect(html).toMatch(/aria-label="Move &quot;Recon&quot; up"[^>]*disabled/);
    expect(html).toMatch(/aria-label="Move &quot;Foothold&quot; down"[^>]*disabled/);
    expect(html).toContain('aria-label="Remove &quot;Recon&quot; from Operation"');
  });

  it("offers only challenges no story holds as a new step", () => {
    const html = render([{ id: "op", title: "Operation", intro: "", steps: ["a-1"] }]);
    const select = html.slice(html.indexOf("<select"), html.indexOf("</select>"));
    expect(select).toContain("Loot");
    expect(select).toContain("Foothold");
    expect(select).not.toContain("Recon");
  });

  it("drops a step whose challenge no longer exists", () => {
    const html = render([{ id: "op", title: "Operation", intro: "", steps: ["gone-zz", "a-1"] }]);
    expect(html).not.toContain("gone-zz");
    expect(html).toContain("Recon");
  });

  it("says so when there are no stories, and Checking… while loading", () => {
    expect(render([])).toMatch(/No stories yet/);
    expect(render([], true)).toContain("Checking…");
  });

  // A failed list read leaves the panel unloaded with an empty draft, and a
  // Save replaces the stored stories: nothing is editable until a read
  // succeeds.
  it("holds New story and Save until the list is read", () => {
    const newStory = (html: string) => html.slice(html.lastIndexOf("<button", html.indexOf(">New story<")), html.indexOf(">New story<"));
    expect(newStory(render([], true))).toContain('disabled=""');
    expect(render([], true)).toMatch(/<input[^>]*placeholder="New story title"[^>]*disabled=""/);
    expect(render([])).toMatch(/<input[^>]*placeholder="New story title"/);
    expect(render([])).not.toMatch(/<input[^>]*placeholder="New story title"[^>]*disabled=""/);
  });

  // Mounted while loading, the editor holds the unread (empty) list; the first
  // read landing on the same instance must hand it the stored stories before
  // the controls unlock, and nothing else may replace the draft.
  it("takes the stored stories when the first read lands, and only then", () => {
    const stored = [{ id: "op", title: "Operation", intro: "", steps: ["a-1"] }];
    expect(draftOnLoad(true, false, stored)).toEqual(stored);
    expect(draftOnLoad(true, false, stored)).not.toBe(stored);
    expect(draftOnLoad(false, true, stored)).toBeNull();
    expect(draftOnLoad(false, false, stored)).toBeNull();
    expect(draftOnLoad(true, true, stored)).toBeNull();
  });

  // Save is held by `dirty` until an edit, so what keeps it held while
  // loading is that no edit control is live: a stored story's fields and
  // step controls are all disabled, and Save itself renders disabled.
  it("holds every edit control and Save while loading, with stories on screen", () => {
    const stored = [{ id: "op", title: "Operation", intro: "Go.", steps: ["a-1", "b-2"] }];
    const saveButton = (html: string) => html.slice(html.lastIndexOf("<button", html.indexOf(">Save stories<")), html.indexOf(">Save stories<"));
    const loading = render(stored, true);
    expect(saveButton(loading)).toContain('disabled=""');
    expect(loading).toMatch(/<input[^>]*aria-label="Title of story op"[^>]*disabled=""/);
    expect(loading).toMatch(/<textarea[^>]*aria-label="Intro of Operation"[^>]*disabled=""/);
    expect(loading).toMatch(/aria-label="Remove &quot;Recon&quot; from Operation"[^>]*disabled=""/);
    expect(loading).toMatch(/<select[^>]*aria-label="Challenge to add to Operation"[^>]*disabled=""/);
    const loaded = render(stored);
    expect(loaded).not.toMatch(/<input[^>]*aria-label="Title of story op"[^>]*disabled=""/);
    expect(loaded).not.toMatch(/aria-label="Remove &quot;Recon&quot; from Operation"[^>]*disabled=""/);
  });
});
