// A deliberately small markdown subset for organizer-authored challenge
// descriptions. It parses to a NODE TREE and never to an HTML string — the
// renderer (components/markdown.tsx) turns nodes into React elements, so
// `dangerouslySetInnerHTML` is never involved and injected markup is
// structurally impossible rather than filtered out. `<` is just a character
// here with no special handling anywhere in the pipeline.
//
// Keep it that way. Any future feature that needs raw HTML needs a different
// design, not a hole in this one.

export type MdInline =
  | { kind: "text"; text: string }
  | { kind: "strong"; children: MdInline[] }
  | { kind: "em"; children: MdInline[] }
  | { kind: "code"; text: string }
  | { kind: "link"; href: string; children: MdInline[] };

export type MdBlock =
  | { kind: "paragraph"; children: MdInline[] }
  | { kind: "codeblock"; lang: string | null; text: string }
  /** `start` is the first item's number on an ordered list that does not
   *  start at 1, so steps split by a code block keep counting. */
  | { kind: "list"; ordered: boolean; start?: number; items: MdInline[][] };

/** Cap on a stored description. Bounds both parse work and payload size. */
export const MARKDOWN_MAX = 4000;

const ALLOWED_SCHEMES = new Set(["http:", "https:", "mailto:"]);

/** Returns the href to render, or `null` when the target is not one this
 *  renderer will link to — in which case the caller renders the label as
 *  plain text.
 *
 *  Control characters and whitespace are stripped BEFORE parsing: `java\nscript:`,
 *  `java\tscript:` and `java script:` are historic browser-normalization
 *  bypasses, and a check on the raw string sees a scheme `new URL` never will.
 *  Scheme-relative `//host` is rejected explicitly because `new URL` cannot
 *  parse it standalone and it inherits the page's scheme in an `href` — the
 *  one case where "unparseable" and "harmless" diverge.
 *
 *  Relative and fragment targets are rejected too. The allowlist is the
 *  whole contract: three absolute schemes, nothing else. */
export function safeHref(raw: string): string | null {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f\s]/g, "");
  if (cleaned.startsWith("//")) return null;
  try {
    const url = new URL(cleaned);
    return ALLOWED_SCHEMES.has(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

/** One code span or link, masked out of the emphasis pass as `ATOM`. */
const CODE_RE = /^`([^`]+)`/;
// The destination allows one level of balanced parentheses, as CommonMark
// does, so `Salt_(cryptography)` stays inside the URL instead of ending it.
// Each alternative starts on a different character, so the match stays linear
// on hostile input.
const LINK_RE = /^\[([^\]]*)\]\(((?:[^()]|\([^()]*\))*)\)/;

/** Stands in for one code span or link while emphasis is matched. A private-use
 *  character: not `*`, not whitespace, so a span next to a marker counts as
 *  the non-space text the flanking rule asks for. */
const ATOM = "\uE000";

function buildLink(label: string, rawHref: string): MdInline | null {
  const href = safeHref(rawHref);
  // No href we will link to: keep the LABEL as text. Dropping it would
  // silently delete organizer copy over a link problem.
  if (!href) return label ? { kind: "text", text: label } : null;
  return { kind: "link", href, children: parseInline(label) };
}

/** Inline pass, in two steps.
 *
 *  First, every code span and link is built and replaced by one `ATOM`, left
 *  to right, so whichever opens first wins. Code and links bind tighter than
 *  emphasis, as in CommonMark: a `*` inside `` `x*y` `` or a link label is
 *  never an emphasis marker, and an emphasis match can never cut a span in
 *  two. A literal `ATOM` in the source is masked too, as plain text, so every
 *  `ATOM` in the masked string maps to exactly one entry in `atoms`.
 *
 *  Then emphasis is matched on the masked string, and each `ATOM` is put back
 *  in order. Every builder below reads its groups left to right, so the
 *  shared cursor hands each `ATOM` its own node. */
function parseInline(src: string): MdInline[] {
  const atoms: (MdInline | null)[] = [];
  let masked = "";
  for (let i = 0; i < src.length; ) {
    const rest = src.slice(i);
    const code = rest[0] === "`" ? CODE_RE.exec(rest) : null;
    const link = !code && rest[0] === "[" ? LINK_RE.exec(rest) : null;
    if (code) {
      atoms.push({ kind: "code", text: code[1] });
      i += code[0].length;
    } else if (link) {
      atoms.push(buildLink(link[1], link[2]));
      i += link[0].length;
    } else if (rest[0] === ATOM) {
      atoms.push({ kind: "text", text: ATOM });
      i += 1;
    } else {
      masked += rest[0];
      i += 1;
      continue;
    }
    masked += ATOM;
  }
  const cursor = { next: 0 };
  return parseEmphasis(masked, atoms, cursor);
}

function parseEmphasis(src: string, atoms: (MdInline | null)[], cursor: { next: number }): MdInline[] {
  const out: MdInline[] = [];
  let rest = src;
  const inner = (s: string) => parseEmphasis(s, atoms, cursor);

  const PATTERNS: { re: RegExp; build: (m: RegExpExecArray) => MdInline }[] = [
    // Emphasis needs non-space text right inside both markers, as CommonMark
    // asks of an opening and closing `*`, so `p * q * r` and `2 ** 8 ** 2`
    // keep their asterisks instead of italicising or bolding the middle term.
    // Bold may hold a lone `*` and italic a whole `**...**` run, so either
    // nests inside the other. Each group's alternatives start on different
    // characters, which keeps the match linear on hostile input.
    //
    // A `***` run shared by both markers is split by the two patterns below,
    // which run first: `**bold *italic***` closes the italic and then the
    // bold, and `***bold** italic*` opens the italic and then the bold. The
    // general patterns would take the first `**` of the run and leave the
    // inner marker as literal text. The bold text before a closing run may
    // hold whole `*...*` spans (`**a *b* and *c***`), and the italic text
    // after an opening run whole `**...**` spans, each alternative again
    // starting on its own character.
    {
      re: /^\*\*(?!\s)((?:[^*]|\*[^*\s](?:[^*]*[^*\s])?\*(?!\*))*?)\*(?![\s*])([^*]*?)(?<!\s)\*\*\*/,
      build: (m) => {
        const bold = inner(m[1]);
        return { kind: "strong", children: [...bold, { kind: "em", children: inner(m[2]) }] };
      },
    },
    {
      re: /^\*\*\*(?![\s*])([^*]+?)(?<!\s)\*\*((?:[^*]|\*\*[^*\s](?:[^*]*[^*\s])?\*\*)*?)(?<!\s)\*(?!\*)/,
      build: (m) => {
        const bold = inner(m[1]);
        return { kind: "em", children: [{ kind: "strong", children: bold }, ...inner(m[2])] };
      },
    },
    // Bold text may open with `*` only when that `*` starts a whole italic
    // span (`***a* b**`). Otherwise the first `*` of a `***` run is left over,
    // as in `***bold**`: it stays literal text before the bold, not inside it.
    {
      re: /^\*\*(?!\s)(?!\*(?![^*\s](?:[^*]*[^*\s])?\*(?!\*)))((?:[^*]|\*(?!\*))+?)(?<!\s)\*\*/,
      build: (m) => ({ kind: "strong", children: inner(m[1]) }),
    },
    {
      re: /^\*(?![\s*])((?:[^*]|\*\*[^*\s](?:[^*]*[^*\s])?\*\*)+)(?<!\s)\*/,
      build: (m) => ({ kind: "em", children: inner(m[1]) }),
    },
  ];

  let buffer = "";
  const flush = () => {
    if (buffer) {
      out.push({ kind: "text", text: buffer });
      buffer = "";
    }
  };

  while (rest.length > 0) {
    if (rest[0] === ATOM) {
      flush();
      const node = atoms[cursor.next++];
      if (node) out.push(node);
      rest = rest.slice(1);
      continue;
    }
    let matched = false;
    for (const { re, build } of PATTERNS) {
      const m = re.exec(rest);
      if (!m) continue;
      flush();
      out.push(build(m));
      rest = rest.slice(m[0].length);
      matched = true;
      break;
    }
    if (!matched) {
      buffer += rest[0];
      rest = rest.slice(1);
    }
  }
  flush();
  return out;
}

const UL_RE = /^[-*]\s+(.*)$/;
// At most nine digits, CommonMark's limit, so a start number stays a safe
// integer and a long number reads as text, not a list.
const OL_RE = /^(\d{1,9})\.\s+(.*)$/;

/** Block pass: fenced code first (its contents are never re-parsed), then
 *  lists, then paragraphs. */
export function parseMarkdown(src: string): MdBlock[] {
  const lines = src.slice(0, MARKDOWN_MAX).split(/\r?\n/);
  const blocks: MdBlock[] = [];
  let para: string[] = [];

  const flushPara = () => {
    if (para.length === 0) return;
    blocks.push({ kind: "paragraph", children: parseInline(para.join(" ").trim()) });
    para = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    if (line.startsWith("```")) {
      flushPara();
      const lang = line.slice(3).trim() || null;
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].startsWith("```")) {
        body.push(lines[i]);
        i += 1;
      }
      blocks.push({ kind: "codeblock", lang, text: body.join("\n") });
      continue;
    }

    const ul = UL_RE.exec(line);
    const ol = OL_RE.exec(line);
    if (ul || ol) {
      flushPara();
      const ordered = Boolean(ol);
      const items: MdInline[][] = [];
      while (i < lines.length) {
        const m = ordered ? OL_RE.exec(lines[i]) : UL_RE.exec(lines[i]);
        if (!m) break;
        items.push(parseInline(ordered ? m[2] : m[1]));
        i += 1;
      }
      i -= 1;
      const start = ol ? Number(ol[1]) : 1;
      blocks.push(start === 1 ? { kind: "list", ordered, items } : { kind: "list", ordered, start, items });
      continue;
    }

    if (line.trim() === "") {
      flushPara();
      continue;
    }
    para.push(line);
  }
  flushPara();
  return blocks;
}
