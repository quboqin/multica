import { describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { createEditorExtensions } from "../extensions";
import { preprocessMarkdown } from "./preprocess";
import { highlightToHtml } from "./highlight-markdown";
import { preprocessLinks } from "@multica/ui/markdown/linkify";
import { preprocessIssueIdentifiers } from "@multica/ui/markdown";

describe("code boundaries in editor and read-only preprocessing", () => {
  it("keeps tab-indented list code literal through editor preprocessing", () => {
    const source =
      "Intro\n\n- ```\n\thttps://example.com ==keep==\n\t```\n\nOutro";
    const editor = new Editor({
      extensions: createEditorExtensions({ disableMentions: true }),
      content: source,
      contentType: "markdown",
    });
    try {
      const raw = editor.getJSON();
      expect(JSON.stringify(raw)).toContain('"type":"codeBlock"');
      expect(editor.getText()).toContain("https://example.com ==keep==");
      const processed = preprocessMarkdown(source, { cdnDomain: "" });
      editor.commands.setContent(processed, { contentType: "markdown" });
      expect.soft(editor.getJSON()).toEqual(raw);
      expect
        .soft(editor.getMarkdown())
        .not.toContain("[https://example.com](https://example.com)");
      expect.soft(highlightToHtml(source)).toBe(source);
      expect.soft(preprocessLinks(source)).toBe(source);
    } finally {
      editor.destroy();
    }
  });

  it("ends an unclosed fence opened on a list continuation line", () => {
    const source = "- item\n\n  ```\n  code\n\n==outside== MUL-123 ./foo.ts";
    expect.soft(preprocessLinks(source)).toContain("[./foo.ts](./foo.ts)");
    expect.soft(highlightToHtml(source)).toContain("<mark>outside</mark>");
    expect
      .soft(preprocessIssueIdentifiers(source))
      .toContain("[MUL-123](mention://issue/MUL-123)");
  });
});

describe("file card block boundaries", () => {
  const card = "!file[预算__甲__.txt](/uploads/report.txt)";

  it.each(["\n", "\r\n"])("round-trips lists, quotes and following prose with %j", (eol) => {
    const editor = new Editor({
      extensions: createEditorExtensions({ disableMentions: true }),
    });
    try {
      for (const lines of [
        ["Intro", card, "**After**"],
        ["> Intro", "> " + card, "> **After**"],
        ["- Intro", "  " + card, "  **After**"],
        ["- [ ] Intro", "  " + card, "  **After**"],
        ["> - [x] Intro", ">   " + card, ">   **After**"],
        ["> > - [ ] Intro", "> >   " + card, "> >   **After**"],
        ["1. Intro", "   " + card, "   **After**"],
        ["- a", "  - b", "    " + card, "    **After**"],
        ["- " + card],
        ["> - " + card],
        ["1. " + card, "2. Next"],
      ]) {
        const parse = (value: string) => {
          editor.commands.setContent(preprocessMarkdown(value, { cdnDomain: "" }), { contentType: "markdown" });
          editor.state.doc.check();
          const cards: string[] = [];
          editor.state.doc.descendants(node => {
            if (node.type.name === "fileCard") cards.push(node.attrs.filename);
          });
          expect(cards, value).toEqual(["预算__甲__.txt"]);
          if (value.includes("After")) expect(editor.getHTML()).toContain("<strong>After</strong>");
          return editor.getMarkdown();
        };
        const saved = parse(lines.join(eol));
        const reloaded = parse(saved);
        expect(reloaded).toBe(saved);
        expect(parse(reloaded)).toBe(saved);
      }
    } finally {
      editor.destroy();
    }
  });

  it("keeps literal file examples outside the card tokenizer", () => {
    const editor = new Editor({
      extensions: createEditorExtensions({ disableMentions: true }),
    });
    try {
      for (const input of [
        "~~~md\n" + card + "\n~~~", "    " + card, "> ~~~\n> " + card + "\n> ~~~",
        "`open\n" + card + "\nclose`", "<pre>\n" + card + "\n</pre>",
        "$$\n" + card + "\n$$", card + " inline", "prefix " + card, "x" + card,
      ]) {
        expect(preprocessMarkdown(input, { cdnDomain: "" })).toBe(input);
        editor.commands.setContent(input, { contentType: "markdown" });
        expect(editor.getHTML()).not.toContain('data-type="fileCard"');
      }
      // Structured blocks bypass preprocessing, including when the first
      // character omitted by marked is the inline code delimiter.
      editor.commands.setContent("`open\n" + card + "\nclose`\n" + card, { contentType: "markdown" });
      expect(editor.getHTML()).toContain("<code>open " + card + " close</code>");
      expect(editor.getHTML().match(/data-type="fileCard"/g)).toHaveLength(1);
    } finally {
      editor.destroy();
    }
  });
});

describe("list continuation paragraphs", () => {
  it.each(["\n", "\r\n"])("keeps the parsed blocks through seven saves with %j", (eol) => {
    const editor = new Editor({ extensions: createEditorExtensions({ disableMentions: true }) });
    const load = (source: string) => {
      editor.commands.setContent(preprocessMarkdown(source, { cdnDomain: "" }), { contentType: "markdown" });
      editor.state.doc.check();
      return editor.getJSON();
    };
    try {
      for (const lines of [
        ["- [ ] Item", "  **After**"],
        ["- [x] Item", "", "  **After**", "", "  More"],
        ["> - [x] Item", ">   **After**"],
        ["- Item", "", "  **After**"],
        ["- Item", "", "   **Leading space**"],
        ["1. Item", "", "   **After**"],
        ["10. Item", "", "    **After**"],
        ["- [ ] Item", "  - [x] Child", "    **After**"],
        ["- Item", "", "  **After**", "", "  1. One", "     1. Two"],
        ["- [x] Item", "", "      **Code**"],
        ["- Item", "", "  ~~~text", "  **Code**", "  ~~~", "", "  **After**"],
      ]) {
        const source = [...lines, "", "End"].join(eol);
        const original = load(source);
        for (let pass = 1; pass <= 7; pass++) {
          expect(load(editor.getMarkdown()), source + " on reload " + pass).toEqual(original);
        }
      }
    } finally {
      editor.destroy();
    }
  });
});

it("expands only the task continuation for editing, preserving raw line endings and example tabs", () => {
  const source = [
    "- Item", "", "- [ ] Task", "", "  1. Step", "", "\t\tPending",
    "", "     ```js", "     first", "", "     \t\tsecond", "     ```",
    "", "End", "", "~~~", "- [x] Example", "", "  1. Step", "", "\t\tSample", "~~~",
  ].join("\r\n");
  expect(preprocessMarkdown(source, { cdnDomain: "", target: "markdown" })).toBe(source);
  expect(preprocessMarkdown(source, { cdnDomain: "" })).toBe(source.replace("\t\tPending", " ".repeat(8) + "Pending"));
});

it("only resolves typed marker tabs on confirmed item lines in the editor", () => {
  const literal = [
    "~~~text", "a.\texample", "", "        1. literal", "~~~",
    "", "$$", "IV)\tx", "", "    > y", "$$", "", "Start", "a.\tprose", "",
  ].join("\r\n");
  const list = "- Parent\r\n\r\n  IV)\tChild\r\n\r\n            a.\tliteral";
  const raw = literal + "\r\n" + list;
  expect(preprocessMarkdown(raw, { cdnDomain: "", target: "markdown" })).toBe(raw);
  expect(preprocessMarkdown(raw, { cdnDomain: "" })).toBe(raw.replace("IV)\tChild", "IV)   Child"));
});
