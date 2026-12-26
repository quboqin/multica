import { createElement } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { EditorContent } from "@tiptap/react";
import { afterEach, expect, it, vi } from "vitest";
import * as documentSource from "@multica/core/documents/source";
import * as commonmark from "mdast-util-from-markdown";
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import Image from "@tiptap/extension-image";
import { documentBlock, documentBlocks, documentFence, documentSourceHeader, parseDocumentSource } from "@multica/core/documents/source";
import { createDocumentSourceExtensions, parseDocumentEditorSource } from "./document-source";
import { insertDocumentSheet, documentSheetName } from "./document-sheet";
import { editSheetCell, readSheet } from "@multica/core/documents/sheet";
import { insertDocumentDiagram, insertDocumentMermaid, documentDiagramName } from "./document-diagram";
import { addDiagramNode, readDiagram } from "@multica/core/documents/diagram";
import { insertDocumentExcalidraw, documentExcalidrawName } from "./document-excalidraw";
import { readExcalidrawSource, updateExcalidrawSource } from "@multica/core/documents/excalidraw";
import { documentHeadings, ensureDocumentHeadingIds } from "@multica/core/documents/headings";
import { updateDocumentReading } from "@multica/core/documents/reading";
import { DocumentReading } from "./document-reading";

vi.mock("mdast-util-from-markdown", { spy: true });

const a = "019abcde-1111-7111-8111-111111111111";
const b = "019abcde-2222-7111-8111-111111111111";
const prefix = documentSourceHeader + "\n\n";
const editors: Editor[] = [];
function editorFor(source: string, scope?: string) {
  const editor = new Editor({
    extensions: [StarterKit.configure({ document: false, trailingNode: false, heading: false }), ...createDocumentSourceExtensions(), Markdown, ...(scope ? [DocumentReading.configure({ scope })] : [])],
  });
  editor.commands.setContent(parseDocumentEditorSource(source, (body) => editor.markdown!.parse(body)), { emitUpdate: false });
  editors.push(editor);
  return editor;
}
afterEach(() => { cleanup(); for (const editor of editors.splice(0)) editor.destroy(); vi.restoreAllMocks(); });

it.each(["block", "column"])("keeps the %s DOM and its children when a modal hides and reveals the editor", async (kind) => {
  const child = prefix + documentBlock(a, "Initial text");
  const body = kind === "block" ? child : prefix + documentBlock(b, documentFence("multica-columns", JSON.stringify({
    schemaVersion: 1, id: b, columns: [{ id: "019abcde-3333-7111-8111-111111111111", body: child }],
  })));
  const editor = editorFor(body);
  render(createElement(EditorContent, { editor }));
  const root = editor.view.dom;
  const selector = kind === "block" ? "[data-document-block-id]" : "[data-document-column]";
  const container = root.querySelector(selector)!;
  const paragraph = container.querySelector("p")!;
  const initial = editor.state.doc;
  for (const hidden of [true, false]) {
    if (hidden) container.setAttribute("aria-hidden", "true");
    else container.removeAttribute("aria-hidden");
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(root.querySelector(selector)).toBe(container);
    expect(container.getAttribute("aria-hidden")).toBe(hidden ? "true" : null);
    expect(container.querySelector("p")).toBe(paragraph);
    expect(editor.state.doc).toBe(initial);
    expect(editor.getMarkdown()).toBe(body);
  }

  // A text mutation in the same observer batch must still enter editor state.
  await act(async () => {
    container.setAttribute("aria-hidden", "true");
    paragraph.firstChild!.textContent = "Edited 中文";
  });
  await vi.waitFor(() => expect(editor.state.doc.textContent).toContain("Edited 中文"));
  expect(editor.getMarkdown()).toContain("Edited 中文");
});

it.each([false, true].flatMap(nested => ["\n", "\r\n"].map(newline => ({ nested, newline }))))("reuses the tokenizer's validated source when converting Markdown ($nested, $newline)", ({ nested, newline }) => {
  const child = (prefix + documentBlock(a, "# 中文 😀\n\n**Keep** [link](https://example.test)\n\n```javascript\nconst 中文 = 1;\nconsole.log(中文);\n```")).replaceAll("\n", newline);
  const source = nested ? prefix + documentBlock(b, documentFence("multica-columns", JSON.stringify({
    schemaVersion: 1, id: b, columns: [{ id: "019abcde-3333-7111-8111-111111111111", body: child }],
  }))) : child;
  const editor = new Editor({ extensions: [StarterKit.configure({ document: false, trailingNode: false, heading: false }), ...createDocumentSourceExtensions(), Markdown] });
  editors.push(editor);
  const parse = vi.mocked(commonmark.fromMarkdown).mockClear();
  const converted = editor.markdown!.parse(source);
  expect(parse).toHaveBeenCalledTimes(nested ? 2 : 1);
  editor.commands.setContent(converted, { emitUpdate: false });
  // The direct Markdown entry normalizes outer newlines, but JSON-encoded column bodies retain their bytes.
  expect(editor.getMarkdown()).toBe(nested ? source : source.replace(/\r\n|\r/g, "\n"));
  const marks: string[] = [];
  let codes = 0;
  editor.state.doc.descendants(node => {
    if (node.type.name === "codeBlock") {
      codes++;
      expect(node.attrs.language).toBe("javascript");
      expect(node.textContent).toBe("const 中文 = 1;\nconsole.log(中文);");
    }
    if (node.text === "Keep") marks.push(...node.marks.map(mark => mark.type.name));
    if (node.text === "link") expect(node.marks.find(mark => mark.type.name === "link")?.attrs.href).toBe("https://example.test");
  });
  expect(codes).toBe(1);
  expect(marks).toContain("bold");
  expect(editor.state.doc.textContent).toContain("link");
  expect(() => editor.markdown!.parse(prefix + documentBlock(a, "One") + documentBlock(a, "Duplicate"))).toThrow("duplicate block ID");
});

it.each(["\n", "\r\n"])("converts validated nested columns without rebuilding their unchanged source (%j)", (newline) => {
  const id = (n: number) => `019abcde-4444-7111-8111-${String(n).padStart(12, "0")}`;
  const leaf = (prefix + documentBlock(a, "# 中文 😀\n\n**Keep** [link](https://example.test)\n\nTail\n\n")).replaceAll("\n", newline);
  const wrap = (n: number, child: string) => prefix + documentBlock(id(n), documentFence("multica-columns",
    `{"schemaVersion":1,"id":"${id(n)}","future":9007199254740993123,"columns":[{"id":"${id(n + 1)}","body":${JSON.stringify(child)}}]}`));
  const opaque = documentBlock(b, documentFence("multica-future", "opaque 9007199254740993123"));
  const source = wrap(1, wrap(3, leaf)) + opaque;
  const parsed = parseDocumentSource(source);
  const snapshot = JSON.stringify(parsed);
  const editor = new Editor({ extensions: [StarterKit.configure({ document: false, trailingNode: false, heading: false }), ...createDocumentSourceExtensions(), Markdown] });
  editors.push(editor);
  const parse = vi.mocked(commonmark.fromMarkdown).mockClear();
  const converted = parseDocumentEditorSource(source, body => editor.markdown!.parse(body), { body: source, parsed });
  expect(parse).not.toHaveBeenCalled();
  editor.commands.setContent(converted, { emitUpdate: false });
  expect(editor.getMarkdown()).toBe(source);
  expect(JSON.stringify(parsed)).toBe(snapshot);
  const changed = source.replace("Tail", "Changed");
  const next = parseDocumentEditorSource(changed, body => editor.markdown!.parse(body), { body: source, parsed });
  expect(parse).toHaveBeenCalledTimes(3);
  editor.commands.setContent(next, { emitUpdate: false });
  expect(editor.getMarkdown()).toBe(changed);
  expect(editor.state.doc.textContent).toContain("Changed");
  expect(editor.getMarkdown()).toContain("9007199254740993123");
});

it("rejects conflicting column identities before converting any Markdown nodes", () => {
  const child = prefix + documentBlock(a, "Child");
  const source = prefix + documentBlock(b, documentFence("multica-columns", JSON.stringify({
    schemaVersion: 1, id: b, columns: [{ id: "019abcde-3333-7111-8111-111111111111", body: child }],
  }))) + documentBlock(a, "Conflicting sibling");
  const parse = vi.fn(() => ({ type: "doc", content: [] }));
  expect(() => parseDocumentEditorSource(source, parse)).toThrow("duplicate block ID");
  expect(parse).not.toHaveBeenCalled();
});

it("reuses exact source block boundaries without a second CommonMark parse", () => {
  const content = Array.from({ length: 100 }, () => "**Formatted** [link](https://example.com) " + "text ".repeat(25)).join("\n\n");
  const source = prefix + documentBlock(a, content);
  const editor = new Editor({ extensions: [StarterKit.configure({ document: false, trailingNode: false, heading: false }), ...createDocumentSourceExtensions(), Markdown] });
  editors.push(editor);
  const parse = vi.mocked(commonmark.fromMarkdown).mockClear();
  const parsed = parseDocumentSource(source);
  const boundaries = JSON.stringify(parsed.blocks.map(block => block.markdownRanges));
  expect(parse).toHaveBeenCalledTimes(1);
  const converted = parseDocumentEditorSource(source, body => editor.markdown!.parse(body), { body: source, parsed });
  expect(parse).toHaveBeenCalledTimes(1);
  editor.commands.setContent(converted, { emitUpdate: false });
  expect(JSON.stringify(parsed.blocks.map(block => block.markdownRanges))).toBe(boundaries);
  expect(editor.getMarkdown()).toBe(source);
  expect(editor.view.dom.querySelectorAll("strong")).toHaveLength(100);
  expect(editor.view.dom.querySelectorAll("a")).toHaveLength(100);
});

it("reuses the exact body parse but reparses changed or malformed incoming content", () => {
  const source = prefix + documentBlock(a, "# Original\n\nOriginal body");
  const editor = editorFor(source);
  const parsedBody = { body: source, parsed: parseDocumentSource(source) };
  const parse = vi.spyOn(documentSource, "parseDocumentSource");
  const current = parseDocumentEditorSource(source, (body) => editor.markdown!.parse(body), parsedBody);
  expect(parse).not.toHaveBeenCalled();
  editor.commands.setContent(current, { emitUpdate: false });
  expect(editor.getMarkdown()).toBe(source);
  const changed = source.replaceAll("Original", "Changed");
  editor.commands.setContent(parseDocumentEditorSource(changed, (body) => editor.markdown!.parse(body), parsedBody), { emitUpdate: false });
  expect(parse).toHaveBeenCalledWith(changed);
  expect(editor.getMarkdown()).toBe(changed);
  expect(() => parseDocumentEditorSource(prefix + "invalid", (body) => editor.markdown!.parse(body), parsedBody)).toThrow("stable block markers");
});

it("bounds large structured Markdown parsing without losing source bytes or paragraphs", () => {
  const paragraphs = Array.from({ length: 300 }, (_, index) => `Paragraph ${index} ${"text ".repeat(25)}`);
  const source = prefix + documentBlock(a, paragraphs.join("\n\n"));
  const editor = new Editor({ extensions: [StarterKit.configure({ document: false, trailingNode: false, heading: false }), ...createDocumentSourceExtensions(), Markdown] });
  editors.push(editor);
  const sizes: number[] = [];
  const parsed = parseDocumentEditorSource(source, (body) => {
    sizes.push(body.length);
    return editor.markdown!.parse(body);
  });
  expect(Math.max(...sizes)).toBeLessThan(8000);
  const ordinary = editor.markdown!.parse(parseDocumentSource(source).blocks[0]!.content);
  expect(parsed.content![1]!.content).toEqual(ordinary.content);
  editor.commands.setContent(parsed, { emitUpdate: false });
  expect(editor.view.dom.textContent).toContain(paragraphs.at(-1));
  expect(editor.getMarkdown()).toBe(source);
});

it("preserves a loose list across large-document chunk boundaries and subsequent edits", () => {
  const items = Array.from({ length: 75 }, (_, index) => `${index + 1}. Item ${index} ${"text ".repeat(25)}`);
  const content = items.join("\n\n") + "\n\nAfter the list";
  const source = prefix + documentBlock(a, content);
  const editor = editorFor(source);
  expect(editor.view.dom.querySelectorAll("ol")).toHaveLength(1);
  expect(editor.view.dom.querySelectorAll("ol > li")).toHaveLength(75);
  const ordinary = editor.markdown!.parse(parseDocumentSource(source).blocks[0]!.content);
  const parsed = parseDocumentEditorSource(source, body => editor.markdown!.parse(body));
  expect(parsed.content![1]!.content).toEqual(ordinary.content);
  editor.commands.insertContentAt(editor.state.doc.content.size - 2, " edited");
  const saved = parseDocumentSource(editor.getMarkdown()).blocks[0]!.content;
  expect(editor.markdown!.parse(saved).content?.filter(node => node.type === "orderedList")).toHaveLength(1);
});

it.each(["before", "after", "nested", "duplicate"])("preserves document-wide reference links with definitions %s the chunks", (placement) => {
  const paragraphs = Array.from({ length: 100 }, (_, index) => `Paragraph ${index} ${"text ".repeat(25)}`).join("\n\n");
  const definition = '[Manual]: https://example.com/guide "Guide"';
  const links = "Read [the **manual**][MANUAL], [manual][] and [Manual].";
  const content = placement === "duplicate" ? `${definition}\n\n${paragraphs}\n\n[manual]: https://example.com/wrong\n\n${links}`
    : placement === "before" ? `${definition}\n\n${paragraphs}\n\n${links}`
    : placement === "nested" ? `${links}\n\n${paragraphs}\n\n> ${definition}`
    : `${links}\n\n${paragraphs}\n\n${definition}`;
  const source = prefix + documentBlock(a, content + "\n\nAfter the references");
  const editor = editorFor(source);
  expect(editor.view.dom.querySelectorAll('a[href="https://example.com/guide"]')).toHaveLength(3);
  const body = parseDocumentSource(source).blocks[0]!.content;
  expect(parseDocumentEditorSource(source, text => editor.markdown!.parse(text)).content![1]!.content)
    .toEqual(editor.markdown!.parse(body).content);
  expect(editor.getMarkdown()).toBe(source);
  editor.commands.insertContentAt(editor.state.doc.content.size - 2, " edited");
  const saved = editor.getMarkdown();
  const reloaded = editorFor(saved);
  expect(reloaded.view.dom.querySelectorAll('a[href="https://example.com/guide"]')).toHaveLength(3);
});

it("preserves image references, normalized identifiers and unresolved literal text", () => {
  const padding = Array.from({ length: 100 }, () => "Padding " + "text ".repeat(25)).join("\n\n");
  const source = prefix + documentBlock(a, `![Diagram][Team   Plan]\n\n[Missing]\n\n${padding}\n\n[team plan]: https://example.com/diagram.png "Diagram title"`);
  const editor = new Editor({ extensions: [StarterKit.configure({ document: false, trailingNode: false, heading: false }), ...createDocumentSourceExtensions(), Image, Markdown] });
  editors.push(editor);
  const body = parseDocumentSource(source).blocks[0]!.content;
  const parsed = parseDocumentEditorSource(source, text => editor.markdown!.parse(text));
  expect(parsed.content![1]!.content).toEqual(editor.markdown!.parse(body).content);
  editor.commands.setContent(parsed, { emitUpdate: false });
  expect(editor.view.dom.querySelector('img[src="https://example.com/diagram.png"]')?.getAttribute("title")).toBe("Diagram title");
  expect(editor.view.dom.textContent).toContain("[Missing]");
  expect(editor.getMarkdown()).toBe(source);
});

it("folds and searches real editor nodes without changing source, deleting DOM or emitting edits", () => {
  const source = ensureDocumentHeadingIds(prefix + documentBlock(a, "# Same\n\nFirst body\n\n## Nested") + documentBlock(b, "Needle\n\n# Same\n\nLast body"));
  const scope = "reading-editor";
  const editor = editorFor(source, scope);
  const [first, nested] = documentHeadings(source);
  let updates = 0;
  editor.on("update", () => updates++);
  updateDocumentReading(scope, { collapsed: [first!.id!, nested!.id!] });
  expect([...editor.view.dom.querySelectorAll("[data-document-section-hidden]")].map((node) => node.textContent).filter(Boolean)).toEqual(["First body", "Nested", "Needle"]);
  expect(editor.view.dom.textContent).toContain("Needle");
  updateDocumentReading(scope, { query: "Needle", match: 0 });
  expect(editor.view.dom.querySelectorAll("[data-document-section-hidden]")).toHaveLength(0);
  expect(editor.view.dom.querySelector("[data-document-search-active]")?.textContent).toBe("Needle");
  updateDocumentReading(scope, { query: "" });
  expect([...editor.view.dom.querySelectorAll("[data-document-section-hidden]")].map((node) => node.textContent).filter(Boolean)).toEqual(["First body", "Nested", "Needle"]);
  expect(editor.getMarkdown()).toBe(source);
  expect(updates).toBe(0);
});

it("keeps heading identities through rename and reopen, and renews pasted identities", () => {
  const source = ensureDocumentHeadingIds("# Chapter\n\n## Same\n\n## Same");
  const editor = editorFor(source);
  expect(editor.getMarkdown()).toBe(source);
  const headings = documentHeadings(source);
  const target = editor.view.dom.querySelector(`[data-document-heading-id="${headings[1]!.id}"]`)!;
  expect(target.textContent).toBe("Same");
  let position = 0;
  editor.state.doc.descendants((node, pos) => { if (node.attrs.headingId === headings[1]!.id) position = pos; });
  editor.commands.insertContentAt({ from: position + 1, to: position + 5 }, "Renamed");
  expect(documentHeadings(editor.getMarkdown())[1]).toMatchObject({ id: headings[1]!.id, text: "Renamed" });
  const moved = editor.state.doc.nodeAt(position)!;
  const move = editor.state.tr.delete(position, position + moved.nodeSize);
  move.insert(move.doc.content.size - 1, moved);
  editor.view.dispatch(move);
  expect(documentHeadings(editor.getMarkdown()).map((heading) => heading.id)).toEqual([headings[0]!.id, headings[2]!.id, headings[1]!.id]);
  const block = editor.state.doc.lastChild!;
  editor.commands.insertContentAt(editor.state.doc.content.size, block.toJSON());
  const pasted = documentHeadings(editor.getMarkdown());
  expect(pasted).toHaveLength(6);
  expect(new Set(pasted.map((heading) => heading.id)).size).toBe(6);
  expect(editorFor(editor.getMarkdown()).getMarkdown()).toBe(editor.getMarkdown());
});

it("reopens and copies a whiteboard with fresh scene and element IDs", () => {
  const editor = editorFor("Existing text");
  expect(insertDocumentExcalidraw(editor)).toBe(true);
  const block = parseDocumentSource(editor.getMarkdown()).blocks.at(-1)!;
  expect(editor.state.doc.lastChild!.firstChild?.type.name).toBe(documentExcalidrawName);
  const raw = updateExcalidrawSource(block.payload!, [{id:"shape",type:"rectangle",x:0,y:0,width:100,height:100}], {}, {});
  const last = editor.state.doc.lastChild!;
  editor.view.dispatch(editor.state.tr.setNodeMarkup(editor.state.doc.content.size-last.nodeSize+1,undefined,{raw}));
  expect(editorFor(editor.getMarkdown()).getMarkdown()).toBe(editor.getMarkdown());
  editor.commands.insertContentAt(editor.state.doc.content.size, editor.state.doc.lastChild!.toJSON());
  const copies = parseDocumentSource(editor.getMarkdown()).blocks.filter(block => block.kind === "multica-diagram").map(block => readExcalidrawSource(block.payload!));
  expect(copies).toHaveLength(2);
  expect(copies[0]!.id).not.toBe(copies[1]!.id);
  expect(copies[0]!.elements[0]!.id).not.toBe(copies[1]!.elements[0]!.id);
});

it("inserts Mermaid as editable code with a stable source block identity", () => {
  const editor=editorFor("Existing text");
  expect(insertDocumentMermaid(editor)).toBe(true);
  const source=parseDocumentSource(editor.getMarkdown());
  const block=source.blocks.at(-1)!;
  expect(block.kind).toBe("mermaid");
  expect(editor.state.doc.lastChild!.firstChild?.type.name).toBe("codeBlock");
  expect(editorFor(editor.getMarkdown()).getMarkdown()).toBe(editor.getMarkdown());
});

it("upgrades, reopens and copies editable diagram source with fresh identities", () => {
  const editor=editorFor("Existing text");
  expect(insertDocumentDiagram(editor,"uml")).toBe(true);
  const block=parseDocumentSource(editor.getMarkdown()).blocks.at(-1)!;
  expect(editor.state.doc.lastChild!.firstChild?.type.name).toBe(documentDiagramName);
  const raw=addDiagramNode(block.payload!,"class","用户");
  const last=editor.state.doc.lastChild!;
  editor.view.dispatch(editor.state.tr.setNodeMarkup(editor.state.doc.content.size-last.nodeSize+1,undefined,{raw}));
  expect(editorFor(editor.getMarkdown()).getMarkdown()).toBe(editor.getMarkdown());
  editor.commands.insertContentAt(editor.state.doc.content.size,editor.state.doc.lastChild!.toJSON());
  const copies=parseDocumentSource(editor.getMarkdown()).blocks.filter(block=>block.kind==="multica-diagram");
  expect(copies).toHaveLength(2);
  const a=readDiagram(copies[0]!.payload!),b=readDiagram(copies[1]!.payload!);
  expect(a.id).not.toBe(b.id); expect(b.id).toBe(copies[1]!.id);
  expect(a.nodes[0]!.id).not.toBe(b.nodes[0]!.id);
  expect(b.nodes[0]!.label).toBe("用户");
});

it("upgrades on explicit sheet insertion and preserves editable sheet identities on reopen", () => {
  const editor=editorFor("# Existing\n\nBody");
  expect(insertDocumentSheet(editor)).toBe(true);
  const saved=editor.getMarkdown(), source=parseDocumentSource(saved);
  expect(source.format).toBe(1);
  expect(saved).toContain("# Existing");
  const block=source.blocks.find(block=>block.kind==="multica-sheet")!;
  const sheet=readSheet(block.payload!);
  expect(sheet.id).toBe(block.id);
  const last=editor.state.doc.lastChild!;
  expect(last.firstChild?.type.name).toBe(documentSheetName);
  const raw=editSheetCell(block.payload!,sheet.rows[0]!,sheet.columns[0]!,"=2+3");
  editor.view.dispatch(editor.state.tr.setNodeMarkup(editor.state.doc.content.size-last.nodeSize+1,undefined,{raw}));
  expect(editorFor(editor.getMarkdown()).getMarkdown()).toBe(editor.getMarkdown());
  editor.commands.insertContentAt(editor.state.doc.content.size,editor.state.doc.lastChild!.toJSON());
  const copies=parseDocumentSource(editor.getMarkdown()).blocks.filter(block=>block.kind==="multica-sheet");
  expect(copies).toHaveLength(2);
  expect(copies[1]!.id).not.toBe(copies[0]!.id);
  const clone=readSheet(copies[1]!.payload!);
  expect(clone.id).toBe(copies[1]!.id);
  expect(clone.rows[0]).not.toBe(sheet.rows[0]);
  expect(Object.values(clone.cells)[0]?.formula).toBe("=2+3");
});

it("preserves raw source and stable IDs while editing an adjacent block", () => {
  const untouched = documentBlock(b, "__bold__  \nsoft line\n\n> quote");
  const source = prefix + documentBlock(a, "Hello") + untouched;
  const editor = editorFor(source);
  expect(editor.getMarkdown()).toBe(source);
  editor.commands.insertContentAt(3, "New ");
  const saved = editor.getMarkdown();
  expect(saved).toBe(prefix + documentBlock(a, "New Hello") + untouched);
  expect(parseDocumentSource(saved).blocks.map((block) => block.id)).toEqual([a, b]);
  expect(editorFor(saved).getMarkdown()).toBe(saved);
});

it("keeps unknown JSON integers and fenced markers verbatim and refuses to delete their block", () => {
  const raw = documentBlock(b, '```multica-future\n{"future":90071992547409931234}\n```');
  const source = prefix + documentBlock(a, "Editable") + raw;
  const editor = editorFor(source);
  expect(editor.getMarkdown()).toBe(source);
  editor.commands.insertContentAt(3, "Still ");
  expect(editor.getMarkdown()).toContain(raw);
  const before = editor.getMarkdown();
  const last = editor.state.doc.lastChild!;
  editor.commands.deleteRange({ from: editor.state.doc.content.size - last.nodeSize, to: editor.state.doc.content.size });
  expect(editor.getMarkdown()).toBe(before);
  editor.commands.insertContentAt(editor.state.doc.content.size, last.toJSON());
  expect(editor.getMarkdown()).toBe(before);
});

it("accepts an explicit remote reload without retaining an earlier block baseline", () => {
  const editor = editorFor(prefix + documentBlock(a, "old"));
  const remote = prefix + documentBlock(a, "_remote_");
  editor.commands.setContent(remote, { contentType: "markdown", emitUpdate: false });
  expect(editor.getMarkdown()).toBe(remote);
  editor.commands.insertContentAt(3, "new ");
  expect(editor.getMarkdown()).toContain("new");
  expect(editor.getMarkdown()).not.toBe(remote);
});

it("makes future document formats an immutable raw node", () => {
  const source = "<!-- multica-document:28 -->\nunknown format";
  const editor = editorFor(source);
  expect(editor.getMarkdown()).toBe(source);
  editor.commands.selectAll();
  editor.commands.deleteSelection();
  expect(editor.getMarkdown()).toBe(source);
  editor.commands.insertContentAt(editor.state.doc.content.size, "new content");
  expect(editor.getMarkdown()).toBe(source);
});

it("wraps newly inserted blocks and gives a pasted ordinary block a fresh ID", () => {
  const editor = editorFor(prefix + documentBlock(a, "one"));
  editor.commands.insertContentAt(editor.state.doc.content.size, { type: "paragraph", content: [{ type: "text", text: "two" }] });
  const first = editor.state.doc.child(1).toJSON();
  editor.commands.insertContentAt(editor.state.doc.content.size, first);
  const blocks = parseDocumentSource(editor.getMarkdown()).blocks;
  expect(blocks).toHaveLength(3);
  expect(new Set(blocks.map((block) => block.id)).size).toBe(3);
  expect(blocks[0]?.id).toBe(a);
  expect(blocks[1]?.content).toContain("two");
});

it("leaves legacy Markdown in its original format", () => {
  const editor = editorFor("# Legacy\n\nHello");
  expect(editor.getMarkdown()).toBe("# Legacy\n\nHello");
  editor.commands.insertContentAt(2, "new ");
  expect(editor.getMarkdown()).not.toContain("multica-document");
});

it("preserves CRLF, final whitespace and source-like examples inside code", () => {
  const source = (prefix + documentBlock(a, "```text\n<!-- multica:block " + b + " -->\n```\n\ntext") + documentBlock(b, "unchanged")).replaceAll("\n", "\r\n") + "\r\n";
  const editor = editorFor(source);
  expect(editor.getMarkdown()).toBe(source);
  expect(parseDocumentSource(editor.getMarkdown()).blocks).toHaveLength(2);
});


it("edits a native column and reorders it while preserving nested source and future numeric fields", async () => {
  const { createColumns, readColumns, writeColumns } = await import("@multica/core/documents/columns");
  let raw = createColumns().replace('"schemaVersion":1', '"future":9007199254740993123,"schemaVersion":1');
  const columns = readColumns(raw).columns;
  raw = writeColumns(raw, columns.map((column, i) => ({ ...column, body: ensureDocumentHeadingIds(i ? "# Right\n\nRight text" : "# Left\n\nLeft text") })));
  const source = prefix + documentBlock(readColumns(raw).id, documentFence("multica-columns", raw));
  const editor = editorFor(source, "native-columns");
  expect(editor.getMarkdown()).toBe(source);
  let position = 0;
  editor.state.doc.descendants((node,pos) => { if (node.isText && node.text === "Left text") position=pos; });
  editor.commands.insertContentAt({from:position,to:position+9},"Edited left");
  const parse = vi.mocked(commonmark.fromMarkdown).mockClear();
  const edited = editor.getMarkdown();
  expect(parse).toHaveBeenCalledTimes(3);
  let saved = parseDocumentSource(edited).blocks[0]!;
  expect(saved.payload).toContain("9007199254740993123");
  expect(saved.columns![0]!.body).toContain("Edited left");
  expect(saved.columns![1]!.body).toBe(readColumns(raw).columns[1]!.body);
  const node = editor.state.doc.child(1).firstChild!;
  const pos = editor.state.doc.child(0).nodeSize + 1;
  editor.view.dispatch(editor.state.tr.replaceWith(pos+1,pos+node.nodeSize-1,[node.child(1),node.child(0)]));
  parse.mockClear();
  const reordered = editor.getMarkdown();
  expect(parse).toHaveBeenCalledTimes(3);
  saved = parseDocumentSource(reordered).blocks[0]!;
  expect(saved.columns!.map(c => c.id)).toEqual([columns[1]!.id,columns[0]!.id]);
  const reopened = editorFor(editor.getMarkdown());
  expect(reopened.getMarkdown()).toBe(editor.getMarkdown());
  const sourceBlock = editor.state.doc.child(1);
  editor.view.dispatch(editor.state.tr.insert(editor.state.doc.content.size, sourceBlock));
  const duplicate = parseDocumentSource(editor.getMarkdown());
  expect(new Set(documentBlocks(duplicate).map(b => b.id)).size).toBe(documentBlocks(duplicate).length);
  expect(duplicate.blocks[1]!.columns![0]!.id).not.toBe(duplicate.blocks[0]!.columns![0]!.id);
  expect(duplicate.blocks[1]!.payload).toContain("9007199254740993123");
});

it("renews graph-local identities independently when copying two columns sharing endpoint names", () => {
  const columns = ["flowchart", "uml"].map((kind, i) => {
    const id = crypto.randomUUID();
    const raw = JSON.stringify({
      schemaVersion: 1, kind, id,
      nodes: ["first", "second"].map((name) => ({
        id: name, type: i ? "class" : "rectangle", label: name,
        position: { x: 0, y: 1 }, width: 120, height: 60,
      })),
      edges: [{ id: "link", source: "second", target: "first", label: "first", relation: i ? "inheritance" : "arrow", extra: "large" }],
    }).replace('"large"', "900719925474099312345");
    return { id: crypto.randomUUID(), body: prefix + documentBlock(id, documentFence("multica-diagram", raw)) };
  });
  const raw = JSON.stringify({ schemaVersion: 1, id: a, columns });
  const editor = editorFor(prefix + documentBlock(a, documentFence("multica-columns", raw)));
  editor.commands.insertContentAt(editor.state.doc.content.size, editor.state.doc.lastChild!.toJSON());
  const saved = editor.getMarkdown();
  const source = parseDocumentSource(saved);
  expect(source.blocks).toHaveLength(2);
  expect(source.blocks[0]!.payload).toBe(raw);
  const columnIds = source.blocks.flatMap(block => block.columns!.map(column => column.id));
  expect(new Set(columnIds).size).toBe(4);
  const blocks = documentBlocks(source).filter(block => block.kind === "multica-diagram");
  expect(blocks).toHaveLength(4);
  const ids = new Set(["first", "second", "link"]);
  for (const block of blocks.slice(2)) {
    expect(block.payload).toContain("900719925474099312345");
    const copy = readDiagram(block.payload!);
    expect(copy.id).toBe(block.id);
    expect(copy.edges[0]).toMatchObject({ source: copy.nodes[1]!.id, target: copy.nodes[0]!.id, label: "first" });
    for (const item of [...copy.nodes, ...copy.edges]) ids.add(item.id);
  }
  expect(ids.size).toBe(9);
  expect(editorFor(saved).getMarkdown()).toBe(saved);
});
