import { afterEach, expect, it } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import { createEditorExtensions } from ".";
import { documentBlock, documentFence, documentSourceDiagrams, documentSourceHeader, parseDocumentSource } from "@multica/core/documents/source";
import fixtures from "./code-block-list-fixtures.json";

const editors: Editor[] = [];
afterEach(() => editors.splice(0).forEach(editor => editor.destroy()));

function load(content: JSONContent | string, documentMode = false) {
  const editor = new Editor({
    extensions: createEditorExtensions({ disableMentions: true, documentMode }),
    content,
    contentType: typeof content === "string" ? "markdown" : "json",
  });
  editors.push(editor);
  return editor;
}

it.each(["", "中", " ", "\\"])("keeps a literal paragraph with %j before dollar delimiters", prefix => {
  const editor = load({ type: "doc", content: [
    { type: "paragraph", content: [{ type: "text", text: prefix + "$$ literal $$" }] },
    { type: "codeBlock", attrs: { language: "mermaid" }, content: [{ type: "text", text: "flowchart LR\nA-->B" }] },
    { type: "paragraph", content: [{ type: "text", text: "Tail" }] },
  ] });
  editor.commands.insertContentAt(editor.state.doc.content.size - 1, " edited");
  const saved = editor.getMarkdown();
  const reloaded = load(saved);
  expect(reloaded.getJSON()).toEqual(editor.getJSON());
  expect(reloaded.getMarkdown()).toBe(saved);
});

it.each(["\n", "\r\n"])("keeps an HTML-origin literal and its code inside a typed column (%j)", newline => {
  const id = (n: number) => `019abcde-4444-7111-8111-${String(n).padStart(12, "0")}`;
  const child = (documentSourceHeader + "\n\n" + documentBlock(id(1), fixtures.find(f => f.name === "html")!.body)).replaceAll("\n", newline);
  const source = documentSourceHeader + "\n\n" + documentBlock(id(2), documentFence("multica-columns", JSON.stringify({
    schemaVersion: 1, id: id(2), columns: [{ id: id(3), body: child }],
  })));
  const editor = load(source, true);
  expect(editor.getMarkdown()).toBe(source);
  const code = (instance: Editor) => {
    const found: JSONContent[] = [];
    instance.state.doc.descendants(node => {
      if (node.type.name === "codeBlock") found.push(node.toJSON());
      expect(node.type.name).not.toBe("blockMath");
    });
    return found;
  };
  expect(code(editor)).toHaveLength(1);
  let before = -1;
  editor.state.doc.descendants((node, pos) => { if (node.isText && node.text?.startsWith("Before")) before = pos; });
  expect(before).toBeGreaterThan(-1);
  editor.commands.insertContentAt(before, "编辑 ");
  const saved = editor.getMarkdown();
  const reloaded = load(saved, true);
  expect(code(editor)).toHaveLength(1);
  expect(code(reloaded)).toEqual(code(editor));
  expect(reloaded.state.doc.textContent).toContain("编辑 Before");
  const parsed = parseDocumentSource(saved);
  expect(parsed.blocks[0]!.columns![0]!.source.blocks[0]!.id).toBe(id(1));
  expect(documentSourceDiagrams(parsed)).toHaveLength(1);
});

it("keeps inline code, actual formulas and currency serialization unchanged", () => {
  const source = "`literal $$`\n\n$$\nx + y\n$$\n\nCost $100 and $120.";
  const editor = load(source);
  expect(editor.getMarkdown()).toBe(source);
  expect(load(editor.getMarkdown()).getJSON()).toEqual(editor.getJSON());
});
