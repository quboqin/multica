import { markdownDiagramFences } from "@multica/core/documents/source";
import listCodeFixtures from "./code-block-list-fixtures.json";
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import { createEditorExtensions } from ".";
import { preprocessMarkdown } from "../utils/preprocess";
import {
  MARKDOWN_CHUNK_THRESHOLD,
  parseMarkdownChunked,
  type MarkdownManagerLike,
} from "../utils/parse-markdown-chunked";

const editors: Editor[] = [];

afterEach(() => {
  editors.forEach((editor) => editor.destroy());
  editors.length = 0;
  document.body.innerHTML = "";
});

function load(markdown: string): Editor {
  const element = document.createElement("div");
  document.body.appendChild(element);
  const processed = preprocessMarkdown(markdown, { cdnDomain: "" });
  const chunked = processed.length > MARKDOWN_CHUNK_THRESHOLD;
  const editor = new Editor({
    element,
    extensions: createEditorExtensions({ disableMentions: true }),
    content: chunked ? "" : processed,
    contentType: chunked ? undefined : "markdown",
  });
  if (chunked) {
    const manager = (editor.storage as { markdown: { manager: MarkdownManagerLike } })
      .markdown.manager;
    editor.commands.setContent(parseMarkdownChunked(manager, processed), {
      emitUpdate: false,
    });
  }
  editors.push(editor);
  return editor;
}

function roundTrip(source: string, content: string, language: string | null) {
  const editor = load(source);
  expect(editor.state.doc.child(1).type.name).toBe("codeBlock");
  expect(editor.state.doc.child(1).textContent).toBe(content);
  expect(editor.state.doc.child(1).attrs.language).toBe(language);

  // Editing an unrelated paragraph saves every block in ContentEditor.
  editor.commands.setTextSelection(1);
  editor.commands.insertContent("Edited ");
  const beforeSave = editor.getJSON();
  const saved = editor.getMarkdown();
  const reloaded = load(saved);
  expect(reloaded.getJSON()).toEqual(beforeSave);
  expect(reloaded.getMarkdown()).toBe(saved);
  return saved;
}

describe("code block Markdown save and reload", () => {
  for (const length of [3, 4, 6]) {
    for (const language of ["", "markdown", "typescript", "unknown-language"]) {
      it(`preserves a ${length}-backtick line with language '${language}'`, () => {
        const inner = "`".repeat(length);
        const outer = "`".repeat(length + 1);
        const content = `before\n${inner}\n# still code\n\n<tag> & *literal*\nafter`;
        const source = `Intro\n\n${outer}${language}\n${content}\n${outer}\n\nOutro`;
        const saved = roundTrip(source, content, language || null);
        expect(saved).toContain(`${outer}${language}\n${content}\n${outer}`);
      });
    }
  }

  it.each([
    ["", ""],
    ["javascript", "console.log('hello');"],
    ["", "one `tick` and ``two``"],
    ["text", "first\n\nlast\n"],
  ])("keeps ordinary '%s' blocks unchanged (%j)", (language, content) => {
    const source = `Intro\n\n\`\`\`${language}\n${content}\n\`\`\`\n\nOutro`;
    expect(roundTrip(source, content, language || null)).toBe(`Edited ${source}`);
  });

  it("safely serializes tilde-fenced input containing backtick fences", () => {
    const content = "```js\nconst value = 1;\n```\ntail";
    roundTrip(`Intro\n\n~~~markdown\n${content}\n~~~\n\nOutro`, content, "markdown");
  });

  it("preserves nested fences in a blockquote", () => {
    const source = "Intro\n\n> `````markdown\n> before\n> ````\n> after\n> `````\n\nOutro";
    const editor = load(source);
    const saved = editor.getMarkdown();
    expect(load(saved).getJSON()).toEqual(editor.getJSON());
  });
});

describe("fence info string beyond the language", () => {
  // The language is the info string's first word; the rest (a title, line
  // marks) is metadata the editor keeps and writes back unchanged (#10255).
  it.each([
    ['mermaid title="Request flow"', "mermaid", 'title="Request flow"'],
    ["ts title='client.ts' {1,3}", "ts", "title='client.ts' {1,3}"],
    ["html title=Report", "html", "title=Report"],
  ])("splits %j into language and metadata, and saves it verbatim", (info, language, meta) => {
    const content = "graph LR\n  A --> B";
    const source = `Intro\n\n\`\`\`${info}\n${content}\n\`\`\`\n\nOutro`;
    const saved = roundTrip(source, content, language);
    expect(load(source).state.doc.child(1).attrs.meta).toBe(meta);
    expect(saved).toBe(`Edited ${source}`);
  });

  it("has no metadata for a bare language", () => {
    const editor = load("Intro\n\n```ts\nconst a = 1;\n```\n\nOutro");
    expect(editor.state.doc.child(1).attrs.meta).toBeNull();
  });

  it("keeps the metadata through the HTML clipboard path", () => {
    const editor = load('Intro\n\n```mermaid title="Request flow"\ngraph LR\n```\n\nOutro');
    const html = editor.getHTML();
    const pasted = load("");
    pasted.commands.setContent(html);
    const block = pasted.state.doc.child(1);
    expect(block.attrs.language).toBe("mermaid");
    expect(block.attrs.meta).toBe('title="Request flow"');
  });
});

describe("production preprocessing and large-document loading", () => {
  it("keeps a URL literal after serialization grows the outer fence", () => {
    const content = "https://example.com\nconst ticks = '`````';";
    const source = `Intro\n\n\`\`\`javascript\n${content}\n\`\`\`\n\nOutro`;
    roundTrip(source, content, "javascript");
  });

  it("keeps URLs literal between nested fences on initial load", () => {
    const content = "```\nhttps://example.com\n```\nafter";
    const source = `Intro\n\n\`\`\`\`markdown\n${content}\n\`\`\`\`\n\nOutro`;
    roundTrip(source, content, "markdown");
  });

  it.each(["```", "~~~", "````javascript"])(
    "does not split a large code block at an inner %s line",
    (inner) => {
      const content = `${"x".repeat(4_100)}\n${inner}\n\n# still literal\n${"y".repeat(4_100)}`;
      const source = `Intro\n\n\`\`\`\`markdown\n${content}\n\`\`\`\`\n\nOutro`;
      expect(source.length).toBeGreaterThan(MARKDOWN_CHUNK_THRESHOLD);
      roundTrip(source, content, "markdown");
    },
  );
});

describe("space-indented fenced code retention", () => {
  for (const width of [1, 2, 3]) for (const fence of ["```", "~~~"]) {
    it(`retains ${width}-space ${fence} code after an unrelated edit`, () => {
      const pad = " ".repeat(width);
      const source = `Intro\n\n${pad}${fence}typescript\n${pad}const value = 42;\n${pad}${fence}\n\nOutro`;
      // The upstream tokenizer retains content indentation for tilde fences.
      roundTrip(source, (fence === "~~~" ? pad : "") + "const value = 42;", "typescript");
    });
  }
});

it.each(listCodeFixtures)("retains actual nested code tokens: $name", fixture => {
  const editor = load(fixture.body);
  const code = (instance: Editor) => {
    const found: unknown[] = [];
    instance.state.doc.descendants(node => {
      if (node.type.name === "codeBlock") found.push(node.toJSON());
    });
    return found;
  };
  const original = code(editor);
  expect(original).toHaveLength(1);
  expect(original[0]).toMatchObject({ attrs: { language: "mermaid" } });
  editor.commands.setTextSelection(3);
  editor.commands.insertContent("Edited ");
  const saved = editor.getMarkdown();
  expect(saved).toContain("flowchart LR");
  expect(code(load(saved))).toEqual(original);
});

it("accepts the code token following a loose HTML block in an ordered item", () => {
  const fixture = listCodeFixtures.find(fixture => fixture.name === "html")!;
  const editor = load(fixture.body);
  const languages: string[] = [];
  editor.state.doc.descendants(node => {
    if (node.type.name === "codeBlock") languages.push(node.attrs.language);
  });
  expect(languages).toEqual(["mermaid"]);
});

describe("ordered list fences", () => {
  it.each(["\n", "\r\n"])("preserves code columns through repeated saves with %j", (eol) => {
    const editor = load("");
    for (const [marker, prefix] of [["1.", ""], ["10.", ""], ["a.", ""], ["iv.", ""], ["1.", "   "]] as const) {
      const pad = prefix + " ".repeat(marker.length + 1);
      const lines = [
        ...(prefix ? ["1. Parent"] : []),
        prefix + marker + " Item",
        "",
        pad + "~~~text",
        pad + "Hello",
        "",
        pad + "  indented",
        pad + "~~~",
        "",
        pad + "```js",
        pad + "  same",
        pad + "```",
        "",
        "End",
      ];
      let body = lines.join(eol);
      for (let i = 0; i < 4; i++) {
        editor.commands.setContent(preprocessMarkdown(body, { cdnDomain: "" }), { contentType: "markdown" });
        editor.state.doc.check();
        const values: string[] = [];
        editor.state.doc.descendants(node => {
          if (node.type.name === "codeBlock") values.push(node.textContent);
        });
        expect(values, body).toEqual(["Hello\n\n  indented", "  same"]);
        body = editor.getMarkdown();
      }
    }
  });

  it("keeps a second paragraph, a deeper opening fence and a literal shorter run", () => {
    const source = "1. First\n\n   Next\n\n    ~~~~text\n    **plain**\n      ~~~\n    ~~~~\n\nEnd";
    const editor = load(source);
    for (let i = 0; i < 4; i++) {
      editor.state.doc.check();
      const item = editor.state.doc.firstChild!.firstChild!;
      expect(item.child(2).textContent).toBe("**plain**\n  ~~~");
      editor.commands.setContent(editor.getMarkdown(), { contentType: "markdown" });
    }
  });

  it("preserves tabs, trailing code spaces and blank lines before a padded closer", () => {
    const editor = load("1. Item\n\n   ~~~ts\n      data  \n   \ttext\n     \n   ~~~  \n\nEnd");
    for (let i = 0; i < 3; i++) {
      expect(editor.state.doc.firstChild!.firstChild!.child(1).textContent).toBe("   data  \n\ttext\n  ");
      editor.commands.setContent(editor.getMarkdown(), { contentType: "markdown" });
    }
  });

  it("keeps the literal indentation when the same fence occurs twice", () => {
    const fence = "   ```text\n     identical\n   ```";
    const editor = load("1. First\n\n" + fence + "\n\n" + fence + "\n\nEnd");
    for (let i = 0; i < 3; i++) {
      const item = editor.state.doc.firstChild!.firstChild!;
      expect(item.child(1).textContent).toBe("  identical");
      expect(item.child(2).textContent).toBe("  identical");
      editor.commands.setContent(editor.getMarkdown(), { contentType: "markdown" });
    }
  });

  it.each(["```", "~~~"])("keeps an indented %s diagram after literal code in the same item", run => {
    const body = "10. Item\n\n    ```text\n      note\n    ```\n\n    " + run + "mermaid\n    flowchart LR\n      A-->B\n    " + run + "\n\nEnd";
    const editor = load(body);
    expect(markdownDiagramFences(body).map(fence => fence.source)).toEqual(["flowchart LR\n  A-->B"]);
    for (let i = 0; i < 3; i++) {
      const item = editor.state.doc.firstChild!.firstChild!;
      expect(item.child(1).textContent).toBe("  note");
      expect(item.child(2).textContent).toBe("flowchart LR\n  A-->B");
      const saved = editor.getMarkdown();
      expect(markdownDiagramFences(saved).map(fence => fence.source)).toEqual([item.child(2).textContent]);
      editor.commands.setContent(saved, { contentType: "markdown" });
    }
  });

  it("keeps relative indentation when a new diagram has no shared prefix", () => {
    const editor = load("1. First\n\n   ```mermaid\n   flowchart LR\n     A-->B\n   ```\n\nEnd");
    const first = editor.state.doc.firstChild!.firstChild!.child(1);
    let start = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node === first) start = pos + 1;
    });
    editor.commands.insertContentAt({ from: start, to: start + first.content.size }, {
      type: "text", text: "flowchart LR\n  X-->Y",
    });
    const saved = editor.getMarkdown();
    expect(saved).toContain("   flowchart LR\n     X-->Y");
    editor.commands.setContent(saved, { contentType: "markdown" });
    expect(editor.getMarkdown()).toBe(saved);
  });

  it.each(["mermaid", "plantuml"])("retains preflight and editor source for %s", language => {
    const source = language === "mermaid" ? "flowchart LR\n   A-->B" : "@startuml\n   A -> B\n   @enduml";
    const body = "1. First\n\n   ```" + language + "\n   " + source + "\n   ```\n\nEnd";
    const editor = load(body);
    const original = markdownDiagramFences(body).map(fence => fence.source);
    expect(original).toHaveLength(1);
    for (let i = 0; i < 4; i++) {
      editor.state.doc.check();
      expect(editor.state.doc.firstChild!.firstChild!.child(1).textContent).toBe(original[0]);
      const saved = editor.getMarkdown();
      expect(markdownDiagramFences(saved).map(fence => fence.source)).toEqual(original);
      editor.commands.setContent(saved, { contentType: "markdown" });
    }
  });
});
