import orderedMathDiagrams from "../../../core/documents/testdata/ordered-math-diagrams.json";
import prefixMathDiagrams from "../../../core/documents/testdata/prefix-math-diagrams.json";
import containerMathDiagrams from "../../../core/documents/testdata/container-math-diagrams.json";
import mathDiagrams from "../../../core/documents/testdata/math-diagrams.json";
import { afterEach, describe, expect, it } from "vitest";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { BlockMathExtension, InlineMathExtension } from "./math";
import { parseMarkdownChunked } from "../utils/parse-markdown-chunked";
import { documentHeadings, ensureDocumentHeadingIds } from "@multica/core/documents/headings";
import { documentBlock, documentSourceHeader, parseDocumentSource } from "@multica/core/documents/source";
import { createDocumentSourceExtensions, parseDocumentEditorSource } from "./document-source";

const FINANCE_TEXT =
  "Revenue increased from $100~$120 in Q1 to $140~$160 in Q2.";

interface JsonNode {
  type?: string;
  attrs?: Record<string, unknown>;
  content?: JsonNode[];
}

function makeEditor() {
  const element = document.createElement("div");
  document.body.appendChild(element);
  return new Editor({
    element,
    extensions: [
      StarterKit,
      BlockMathExtension,
      InlineMathExtension,
      Markdown.configure({ indentation: { style: "space", size: 3 } }),
    ],
  });
}

function findAll(node: JsonNode, type: string, acc: JsonNode[] = []): JsonNode[] {
  if (node.type === type) acc.push(node);
  for (const child of node.content ?? []) findAll(child, type, acc);
  return acc;
}

function unescapeMarkdownSyntax(md: string): string {
  return md.replace(/\\([\\`*_[\]~])/g, "$1");
}

function typeText(editor: Editor, text: string) {
  for (const ch of text) {
    const { from, to } = editor.state.selection;
    const handled = editor.view.someProp("handleTextInput", (handler) =>
      handler(editor.view, from, to, ch, () => editor.state.tr),
    );
    if (!handled) editor.view.dispatch(editor.state.tr.insertText(ch, from, to));
  }
}

let editor: Editor | null = null;

afterEach(() => {
  editor?.destroy();
  editor = null;
  document.body.innerHTML = "";
});

describe("math editor extension", () => {
  it.each([...mathDiagrams, ...containerMathDiagrams, ...prefixMathDiagrams, ...orderedMathDiagrams])("renders the shared root formula contract: $name", fixture => {
    editor = makeEditor();
    const rendered = editor.markdown!.parse(fixture.body);
    expect(findAll(rendered, "blockMath")).toHaveLength(fixture.math);
    expect(findAll(rendered, "codeBlock").map(node => node.attrs?.language).filter(language => language === "mermaid" || language === "plantuml")).toEqual(fixture.languages);
  });

  it.each(["\n", "\r\n"])("preserves a prefixed long formula and excludes its heading (%j)", newline => {
    editor = makeEditor();
    const expression = ("x\n\n# Formula text\n\n" + "x + y + z + a + b + c ".repeat(600) + "\n\nz").replaceAll("\n", newline);
    const body = "中$$" + newline + expression + newline + "$$" + newline + newline + "## After";
    const whole = findAll(editor.markdown!.parse(body), "blockMath");
    expect(whole).toHaveLength(1);
    expect.soft(documentHeadings(body).map(h => h.text)).toEqual(["After"]);
    const chunked = parseMarkdownChunked(editor.markdown!, body);
    expect.soft(findAll(chunked, "blockMath")).toEqual(whole);
    const structured = documentSourceHeader + "\n\n" + documentBlock("00000000-0000-4000-8000-000000000001", body);
    expect.soft(findAll(parseDocumentEditorSource(structured, text => editor!.markdown!.parse(text)), "blockMath")).toEqual(whole);
    const upgraded = ensureDocumentHeadingIds(body);
    expect.soft(upgraded).toContain(expression);
  });

  it.each(["\n", "\r\n"])("keeps marker-looking formula text through actual document editing (%j)", newline => {
    const id = "00000000-0000-4000-8000-000000000001";
    const tailId = "00000000-0000-4000-8000-000000000002";
    editor = new Editor({ extensions: [StarterKit.configure({ document: false, trailingNode: false, heading: false }), ...createDocumentSourceExtensions(), BlockMathExtension, Markdown] });
    const formula = ["$$", "x", "", `<!-- multica:block ${id} -->`, "", `<!-- multica:block ${tailId} -->`, "", "<!-- multica:block invalid -->", "", "z", "$$"].join(newline);
    const body = documentSourceHeader + newline + newline + documentBlock(id, formula + newline + newline) + documentBlock(tailId, "Tail");
    const wholeMath = findAll(editor.markdown!.parse(formula), "blockMath");
    expect(wholeMath).toHaveLength(1);
    editor.commands.setContent(parseDocumentEditorSource(body, text => editor!.markdown!.parse(text)), { emitUpdate: false });
    expect(findAll(editor.getJSON(), "blockMath")).toEqual(wholeMath);
    expect(editor.getMarkdown()).toBe(body);
    let tail = -1;
    editor.state.doc.descendants((node, position) => {
      if (node.type.name === "paragraph" && node.textContent === "Tail") tail = position + node.nodeSize - 1;
    });
    expect(tail).toBeGreaterThan(0);
    editor.commands.insertContentAt(tail, " 中文");
    const edited = editor.getMarkdown();
    expect(parseDocumentSource(edited).blocks.map(block => block.id)).toEqual([id, tailId]);
    expect(edited).toContain("Tail 中文");
    expect(findAll(parseDocumentEditorSource(edited, text => editor!.markdown!.parse(text)), "blockMath")).toEqual(wholeMath);
  });

  it.each(["\n", "\r\n"])("keeps outline identities outside complete formulas (%j)", (newline) => {
    editor = makeEditor();
    const formula = "$$ x + y\n\n# formula text\n\nz $$".replaceAll("\n", newline);
    const body = ["# Before", formula, "## After", "$$", "## Unclosed is text"].join(newline + newline);
    const whole = editor.markdown!.parse(body);
    expect(findAll(whole, "blockMath")).toHaveLength(1);
    const headings = findAll(whole, "heading").map(h => h.content?.map(n => (n as { text?: string }).text ?? "").join(""));
    expect(headings).toEqual(["Before", "After", "Unclosed is text"]);
    expect(documentHeadings(body).map(h => h.text)).toEqual(headings);
    const upgraded = ensureDocumentHeadingIds(body);
    expect(upgraded).toContain(formula);
    const parsed = editor.markdown!.parse(parseDocumentSource(upgraded).blocks[0]!.content);
    expect(findAll(parsed, "blockMath")).toEqual(findAll(whole, "blockMath"));
    expect(documentHeadings(upgraded).every(h => h.id)).toBe(true);
  });

  it("keeps typed single-dollar amounts as literal text", () => {
    editor = makeEditor();

    typeText(editor, FINANCE_TEXT);

    expect(findAll(editor.getJSON() as JsonNode, "inlineMath")).toHaveLength(0);
    expect(editor.getText()).toBe(FINANCE_TEXT);
    expect(unescapeMarkdownSyntax(editor.getMarkdown().trim())).toBe(FINANCE_TEXT);
  });

  it("parses single-dollar markdown as literal text", () => {
    editor = makeEditor();

    editor.commands.setContent(FINANCE_TEXT, { contentType: "markdown" });

    expect(findAll(editor.getJSON() as JsonNode, "inlineMath")).toHaveLength(0);
    expect(editor.getText()).toBe(FINANCE_TEXT);
    expect(unescapeMarkdownSyntax(editor.getMarkdown().trim())).toBe(FINANCE_TEXT);
  });

  it("still parses explicit display math blocks", () => {
    editor = makeEditor();
    const markdown = "$$\nx^2 + y^2 = z^2\n$$";

    editor.commands.setContent(markdown, { contentType: "markdown" });

    const blocks = findAll(editor.getJSON() as JsonNode, "blockMath");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.attrs?.expression).toBe("x^2 + y^2 = z^2");
    expect(editor.getMarkdown().trim()).toBe(markdown);
  });

  it.each(["multiline", "inline close"])("preserves long display math with blank lines and %s delimiters across chunks", (style) => {
    editor = makeEditor();
    const expression = Array.from({ length: 100 }, (_, index) => `x_{${index}} + ${"y + ".repeat(24)}z`).join("\n\n");
    const math = style === "multiline" ? `$$\n${expression}\n$$` : `$$ ${expression}$$`;
    const padding = Array.from({ length: 100 }, () => "Ordinary text ".repeat(10)).join("\n\n");
    const markdown = `${padding}\n\n${math}\n\n${padding}\n\nTail`;
    const whole = editor.markdown!.parse(markdown);
    expect(findAll(whole, "blockMath")).toHaveLength(1);
    const chunks: string[] = [];
    const parsed = parseMarkdownChunked({ parse(chunk) { chunks.push(chunk); return editor!.markdown!.parse(chunk); } }, markdown);
    expect(findAll(parsed, "blockMath")).toEqual(findAll(whole, "blockMath"));
    expect(parsed).toEqual(whole);
    expect(chunks.length).toBeGreaterThan(4);
    editor.commands.setContent(parsed, { emitUpdate: false });
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, " edited");
    const reloaded = editor.markdown!.parse(editor.getMarkdown());
    expect(findAll(reloaded, "blockMath")).toEqual(findAll(whole, "blockMath"));
    expect(editor.getText()).toContain("Tail edited");
  });

  it.each([
    ["consecutive formulas", "$$\na + b\n$$\n\n$$c + d$$"],
    ["formula in a quote", "> $$\n> a + b\n>\n> c + d\n> $$"],
    ["fenced literal", "```text\n$$\na + b\n\n$$\n```"],
    ["indented literal", "    $$\n    a + b\n\n    $$"],
    ["unclosed delimiter", "$$\na + b\n\nc + d"],
    ["escaped delimiter", "\\$\\$\na + b\n\n\\$\\$"],
    ["single dollar amounts", FINANCE_TEXT],
  ])("keeps %s equivalent to the full editor parser", (_name, source) => {
    editor = makeEditor();
    const padding = Array.from({ length: 100 }, () => "Ordinary text ".repeat(10)).join("\n\n");
    const markdown = `${padding}\n\n${source}\n\n${padding}\n\nTail`;
    const whole = editor.markdown!.parse(markdown);
    expect(parseMarkdownChunked(editor.markdown!, markdown)).toEqual(whole);
  });
});

it.each(["\n", "\r\n"])("separates an inline dollar example from the following long formula (%j)", eol => {
  editor = makeEditor();
  const example = "示例 😀 ``a" + eol + "$$ x ` y``";
  const padding = ("paragraph ".repeat(40) + eol + eol).repeat(24);
  const expression = ("x + y +" + eol + eol).repeat(650) + "z";
  const body = example + eol + eol + padding + "$$" + eol + expression + eol + "$$" + eol + eol + "Tail";
  const chunks: string[] = [];
  const parsed = parseMarkdownChunked({ parse(chunk) {
    chunks.push(chunk);
    return editor!.markdown!.parse(chunk);
  } }, body);
  expect(chunks.length).toBeGreaterThan(2);
  expect(chunks[0]).toContain(example);
  expect(chunks[0]).not.toContain(expression);
  expect(chunks.filter(chunk => chunk.includes(expression))).toHaveLength(1);
  expect(findAll(parsed, "blockMath").map(node => node.attrs?.expression)).toEqual([expression.replaceAll("\r\n", "\n")]);
  expect(parsed).toEqual(editor.markdown!.parse(body));
});
