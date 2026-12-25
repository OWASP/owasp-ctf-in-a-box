import { describe, expect, it } from "vitest";
import { parseMarkdown, safeHref } from "@/lib/markdown";

describe("safeHref", () => {
  it("allows http, https and mailto", () => {
    expect(safeHref("https://owasp.org/x")).toBe("https://owasp.org/x");
    expect(safeHref("http://example.com/")).toBe("http://example.com/");
    expect(safeHref("mailto:ctf@example.com")).toBe("mailto:ctf@example.com");
  });

  // Each of these is a real, catalogued XSS vector. They must return null so
  // the caller renders the label as plain text with no anchor at all.
  it("rejects every non-allowlisted scheme, including obfuscated ones", () => {
    for (const hostile of [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "  javascript:alert(1)",
      "java\nscript:alert(1)",
      "java\tscript:alert(1)",
      "java script:alert(1)",
      "data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==",
      "vbscript:msgbox(1)",
      "//evil.example.com/x",
      "/leaderboard",
      "#anchor",
      "not a url at all",
    ]) {
      expect(safeHref(hostile), hostile).toBeNull();
    }
  });
});

describe("parseMarkdown", () => {
  it("splits paragraphs on blank lines", () => {
    expect(parseMarkdown("one\n\ntwo")).toEqual([
      { kind: "paragraph", children: [{ kind: "text", text: "one" }] },
      { kind: "paragraph", children: [{ kind: "text", text: "two" }] },
    ]);
  });

  it("parses bold, italic and inline code", () => {
    expect(parseMarkdown("a **b** *c* `d`")).toEqual([
      {
        kind: "paragraph",
        children: [
          { kind: "text", text: "a " },
          { kind: "strong", children: [{ kind: "text", text: "b" }] },
          { kind: "text", text: " " },
          { kind: "em", children: [{ kind: "text", text: "c" }] },
          { kind: "text", text: " " },
          { kind: "code", text: "d" },
        ],
      },
    ]);
  });

  it("keeps a spaced asterisk as text, so multiplication survives", () => {
    expect(parseMarkdown("n = p * q * r")).toEqual([
      { kind: "paragraph", children: [{ kind: "text", text: "n = p * q * r" }] },
    ]);
    expect(parseMarkdown("key = 2 ** 8 ** 2 mod n")).toEqual([
      { kind: "paragraph", children: [{ kind: "text", text: "key = 2 ** 8 ** 2 mod n" }] },
    ]);
  });

  it("does not emphasise text that starts or ends with a space inside the markers", () => {
    expect(parseMarkdown("a * b* and *c *")).toEqual([
      { kind: "paragraph", children: [{ kind: "text", text: "a * b* and *c *" }] },
    ]);
    expect(parseMarkdown("** x** and **y **")).toEqual([
      { kind: "paragraph", children: [{ kind: "text", text: "** x** and **y **" }] },
    ]);
  });

  it("still emphasises a single character and text with inner spaces", () => {
    expect(parseMarkdown("*x* **two words**")).toEqual([
      {
        kind: "paragraph",
        children: [
          { kind: "em", children: [{ kind: "text", text: "x" }] },
          { kind: "text", text: " " },
          { kind: "strong", children: [{ kind: "text", text: "two words" }] },
        ],
      },
    ]);
  });

  it("nests italic inside bold and bold inside italic", () => {
    expect(parseMarkdown("**bold with *em* inside**")).toEqual([
      {
        kind: "paragraph",
        children: [
          {
            kind: "strong",
            children: [
              { kind: "text", text: "bold with " },
              { kind: "em", children: [{ kind: "text", text: "em" }] },
              { kind: "text", text: " inside" },
            ],
          },
        ],
      },
    ]);
    expect(parseMarkdown("*em with **bold** inside*")).toEqual([
      {
        kind: "paragraph",
        children: [
          {
            kind: "em",
            children: [
              { kind: "text", text: "em with " },
              { kind: "strong", children: [{ kind: "text", text: "bold" }] },
              { kind: "text", text: " inside" },
            ],
          },
        ],
      },
    ]);
  });

  it("splits a *** run shared by a closing italic and a closing bold", () => {
    expect(parseMarkdown("**bold *italic***")).toEqual([
      {
        kind: "paragraph",
        children: [
          {
            kind: "strong",
            children: [
              { kind: "text", text: "bold " },
              { kind: "em", children: [{ kind: "text", text: "italic" }] },
            ],
          },
        ],
      },
    ]);
  });

  it("splits a *** run shared by an opening italic and an opening bold", () => {
    expect(parseMarkdown("***bold** italic*")).toEqual([
      {
        kind: "paragraph",
        children: [
          {
            kind: "em",
            children: [
              { kind: "strong", children: [{ kind: "text", text: "bold" }] },
              { kind: "text", text: " italic" },
            ],
          },
        ],
      },
    ]);
  });

  it("closes a *** run after more than one italic span inside the bold", () => {
    expect(parseMarkdown("**bold *one* and *two***")).toEqual([
      {
        kind: "paragraph",
        children: [
          {
            kind: "strong",
            children: [
              { kind: "text", text: "bold " },
              { kind: "em", children: [{ kind: "text", text: "one" }] },
              { kind: "text", text: " and " },
              { kind: "em", children: [{ kind: "text", text: "two" }] },
            ],
          },
        ],
      },
    ]);
  });

  it("opens a *** run before a bold span inside the italic", () => {
    expect(parseMarkdown("***one** and **two** after*")).toEqual([
      {
        kind: "paragraph",
        children: [
          {
            kind: "em",
            children: [
              { kind: "strong", children: [{ kind: "text", text: "one" }] },
              { kind: "text", text: " and " },
              { kind: "strong", children: [{ kind: "text", text: "two" }] },
              { kind: "text", text: " after" },
            ],
          },
        ],
      },
    ]);
  });

  // Code spans and links bind tighter than emphasis: a `*` inside one is
  // never an emphasis marker, so no match can cut the span in two.
  it("keeps a code span whole when it holds an asterisk next to a *** run", () => {
    expect(parseMarkdown("***bold** `x*y`")).toEqual([
      {
        kind: "paragraph",
        children: [
          { kind: "text", text: "*" },
          { kind: "strong", children: [{ kind: "text", text: "bold" }] },
          { kind: "text", text: " " },
          { kind: "code", text: "x*y" },
        ],
      },
    ]);
  });

  it("leaves the first star of an unclosed *** run outside the bold", () => {
    expect(parseMarkdown("***bold**")).toEqual([
      {
        kind: "paragraph",
        children: [{ kind: "text", text: "*" }, { kind: "strong", children: [{ kind: "text", text: "bold" }] }],
      },
    ]);
  });

  it("still opens bold on a whole italic span", () => {
    expect(parseMarkdown("***a* b**")).toEqual([
      {
        kind: "paragraph",
        children: [
          {
            kind: "strong",
            children: [{ kind: "em", children: [{ kind: "text", text: "a" }] }, { kind: "text", text: " b" }],
          },
        ],
      },
    ]);
  });

  it("keeps a link whole when its label holds an asterisk inside a *** run", () => {
    expect(parseMarkdown("**[a*b](https://example.com)***")).toEqual([
      {
        kind: "paragraph",
        children: [
          {
            kind: "strong",
            children: [{ kind: "link", href: "https://example.com/", children: [{ kind: "text", text: "a*b" }] }],
          },
          { kind: "text", text: "*" },
        ],
      },
    ]);
  });

  it("keeps a code span whole inside bold and italic", () => {
    expect(parseMarkdown("**run `a*b` now** and *see `c**d`*")).toEqual([
      {
        kind: "paragraph",
        children: [
          { kind: "strong", children: [{ kind: "text", text: "run " }, { kind: "code", text: "a*b" }, { kind: "text", text: " now" }] },
          { kind: "text", text: " and " },
          { kind: "em", children: [{ kind: "text", text: "see " }, { kind: "code", text: "c**d" }] },
        ],
      },
    ]);
  });

  it("renders a private-use character in the source as itself", () => {
    expect(parseMarkdown("a \uE000 `b` \uE000")).toEqual([
      {
        kind: "paragraph",
        children: [
          { kind: "text", text: "a " },
          { kind: "text", text: "\uE000" },
          { kind: "text", text: " " },
          { kind: "code", text: "b" },
          { kind: "text", text: " " },
          { kind: "text", text: "\uE000" },
        ],
      },
    ]);
  });

  it("stays linear on long unclosed runs of italic spans in bold and bold spans in italic", () => {
    const started = Date.now();
    parseMarkdown(`**${"a *b* ".repeat(500)}`);
    parseMarkdown(`***a**${" **b**".repeat(500)}`);
    parseMarkdown(`**${"*b* ".repeat(900)}*c`);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("stays linear on a long unclosed *** run", () => {
    const started = Date.now();
    parseMarkdown(`**${"a ".repeat(1300)}*b${" c".repeat(1300)}`);
    parseMarkdown(`***${"a ".repeat(1300)}**${" b".repeat(1300)}`);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("keeps a lone asterisk inside bold as text", () => {
    expect(parseMarkdown("**2 * 3 = 6**")).toEqual([
      { kind: "paragraph", children: [{ kind: "strong", children: [{ kind: "text", text: "2 * 3 = 6" }] }] },
    ]);
  });

  it("stays linear on a long run of unclosed emphasis", () => {
    const started = Date.now();
    parseMarkdown(`**${"a *".repeat(1300)}`);
    parseMarkdown(`*${"a **b** ".repeat(400)}`);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("parses a fenced code block with its language", () => {
    expect(parseMarkdown("```js\nlet x = 1;\n```")).toEqual([
      { kind: "codeblock", lang: "js", text: "let x = 1;" },
    ]);
  });

  it("never treats content inside a fenced block as markup", () => {
    expect(parseMarkdown("```\n**not bold** <script>\n```")).toEqual([
      { kind: "codeblock", lang: null, text: "**not bold** <script>" },
    ]);
  });

  it("parses unordered and ordered lists", () => {
    expect(parseMarkdown("- a\n- b")).toEqual([
      { kind: "list", ordered: false, items: [[{ kind: "text", text: "a" }], [{ kind: "text", text: "b" }]] },
    ]);
    expect(parseMarkdown("1. a\n2. b")).toEqual([
      { kind: "list", ordered: true, items: [[{ kind: "text", text: "a" }], [{ kind: "text", text: "b" }]] },
    ]);
  });

  it("keeps counting when a code block splits numbered steps", () => {
    expect(parseMarkdown("1. a\n2. b\n\n```\ncode\n```\n\n3. c")).toEqual([
      { kind: "list", ordered: true, items: [[{ kind: "text", text: "a" }], [{ kind: "text", text: "b" }]] },
      { kind: "codeblock", lang: null, text: "code" },
      { kind: "list", ordered: true, start: 3, items: [[{ kind: "text", text: "c" }]] },
    ]);
  });

  it("reads a number longer than nine digits as text, not a list", () => {
    expect(parseMarkdown("1234567890. x")).toEqual([
      { kind: "paragraph", children: [{ kind: "text", text: "1234567890. x" }] },
    ]);
  });

  it("keeps a safe link and degrades an unsafe one to plain text", () => {
    expect(parseMarkdown("[ok](https://owasp.org)")).toEqual([
      {
        kind: "paragraph",
        children: [{ kind: "link", href: "https://owasp.org/", children: [{ kind: "text", text: "ok" }] }],
      },
    ]);
    // The LABEL survives; the anchor does not. Dropping the text entirely
    // would silently delete organizer copy.
    expect(parseMarkdown("[bad](javascript:evil)")).toEqual([
      { kind: "paragraph", children: [{ kind: "text", text: "bad" }] },
    ]);
  });

  it("keeps balanced parentheses inside a link destination", () => {
    expect(parseMarkdown("Read about [salts](https://en.wikipedia.org/wiki/Salt_(cryptography)) first.")).toEqual([
      {
        kind: "paragraph",
        children: [
          { kind: "text", text: "Read about " },
          { kind: "link", href: "https://en.wikipedia.org/wiki/Salt_(cryptography)", children: [{ kind: "text", text: "salts" }] },
          { kind: "text", text: " first." },
        ],
      },
    ]);
    // An unsafe destination with parentheses degrades to its label and
    // leaves no stray ")" behind.
    expect(parseMarkdown("[bad](javascript:alert(1)) after")).toEqual([
      { kind: "paragraph", children: [{ kind: "text", text: "bad" }, { kind: "text", text: " after" }] },
    ]);
  });

  it("stays linear on a long run of unclosed parentheses", () => {
    const hostile = `[x](${"(".repeat(3000)}`;
    const started = Date.now();
    parseMarkdown(hostile);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("treats raw HTML as literal text, never as markup", () => {
    const blocks = parseMarkdown("<script>alert(1)</script>");
    expect(blocks).toEqual([
      { kind: "paragraph", children: [{ kind: "text", text: "<script>alert(1)</script>" }] },
    ]);
  });

  it("truncates past MARKDOWN_MAX rather than parsing unbounded input", () => {
    const blocks = parseMarkdown("x".repeat(5000));
    const [block] = blocks;
    if (block.kind !== "paragraph" || block.children[0].kind !== "text") throw new Error("shape");
    expect(block.children[0].text.length).toBe(4000);
  });
});
