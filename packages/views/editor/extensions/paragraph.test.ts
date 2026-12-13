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

it.each(["$$ literal $$", "$$ with ` tick", "$$ with `` ticks", "$$ ends`", "$$ 中文 😀"])("preserves authored leading code %j beside a formula", text => {
  const editor = load("Seed\n\nTail");
  editor.commands.setTextSelection({ from: 1, to: 5 });
  editor.commands.setCode();
  editor.commands.insertContent(text);
  editor.commands.unsetCode();
  editor.commands.insertContentAt(editor.state.doc.firstChild!.nodeSize, { type: "blockMath", attrs: { expression: "x + y" } });
  editor.commands.insertContentAt(editor.state.doc.content.size - 1, " edited");
  expect(editor.state.doc.firstChild!.firstChild!.marks.map(mark => mark.type.name)).toEqual(["code"]);
  expect(editor.state.doc.firstChild!.textContent).toBe(text);
  const saved = editor.getMarkdown();
  const reloaded = load(saved);
  expect(reloaded.getJSON()).toEqual(editor.getJSON());
  expect(reloaded.getMarkdown()).toBe(saved);
});

it.each(["\n", "\r\n"])("keeps authored code and an adjacent formula inside columns (%j)", newline => {
  const id = (n: number) => `019abcde-5555-7111-8111-${String(n).padStart(12, "0")}`;
  const child = (documentSourceHeader + "\n\n" + documentBlock(id(1), "Seed\n\n$$\nx + y\n$$\n\n```mermaid\nflowchart LR\nA-->B\n```\n\nTail")).replaceAll("\n", newline);
  const opaque = documentBlock(id(4), documentFence("multica-future", "opaque 9007199254740993123"));
  const source = documentSourceHeader + "\n\n" + documentBlock(id(2), documentFence("multica-columns",
    `{"schemaVersion":1,"id":"${id(2)}","future":9007199254740993123,"columns":[{"id":"${id(3)}","body":${JSON.stringify(child)}}]}`)) + opaque;
  const editor = load(source, true);
  expect(editor.getMarkdown()).toBe(source);
  let seed = -1;
  editor.state.doc.descendants((node, pos) => { if (node.isText && node.text === "Seed") seed = pos; });
  expect(seed).toBeGreaterThan(-1);
  editor.commands.setTextSelection({ from: seed, to: seed + 4 });
  editor.commands.setCode();
  editor.commands.insertContent("$$ 中文 `code`");
  editor.commands.unsetCode();
  const saved = editor.getMarkdown();
  const reloaded = load(saved, true);
  const values = (instance: Editor) => {
    const result: unknown[] = [];
    instance.state.doc.descendants(node => {
      if (node.type.name === "blockMath") result.push(node.toJSON());
      if (node.isText && node.marks.some(mark => mark.type.name === "code")) result.push(node.toJSON());
    });
    return result;
  };
  expect(values(editor)).toHaveLength(2);
  expect(values(reloaded)).toEqual(values(editor));
  const parsed = parseDocumentSource(saved);
  expect(parsed.blocks[0]!.columns![0]!.source.blocks[0]!.id).toBe(id(1));
  expect(parsed.blocks[1]!.raw).toBe(opaque);
  expect(saved).toContain("9007199254740993123");
  expect(documentSourceDiagrams(parsed)).toHaveLength(1);
  expect(reloaded.getMarkdown()).toBe(saved);
});

it.each(["\n", "\r\n"])("reads a leading code span before real display math and retains both after editing (%j)", newline => {
  const source = ["`$$ literal $$`", "", "$$", "x + y", "$$", "", "Tail"].join(newline);
  const editor = load(source);
  expect(editor.state.doc.firstChild!.firstChild!.marks.map(mark => mark.type.name)).toEqual(["code"]);
  expect(editor.state.doc.firstChild!.textContent).toBe("$$ literal $$");
  expect(editor.getJSON().content?.map(node => node.type)).toEqual(["paragraph", "blockMath", "paragraph"]);
  expect(editor.state.doc.child(1).attrs.expression).toBe("x + y");
  editor.commands.insertContentAt(editor.state.doc.content.size - 1, " edited");
  expect(load(editor.getMarkdown()).getJSON()).toEqual(editor.getJSON());
});

it.each(["\n", "\r\n"])("keeps inline code and formulas local to a column during initial parsing (%j)", newline => {
  const id = (n: number) => `019abcde-6666-7111-8111-${String(n).padStart(12, "0")}`;
  const column = (n: number, text: string) => ({
    id: id(n),
    body: (documentSourceHeader + "\n\n" + documentBlock(id(n + 1), text)).replaceAll("\n", newline),
  });
  const source = documentSourceHeader + "\n\n" + documentBlock(id(1), documentFence("multica-columns", JSON.stringify({
    schemaVersion: 1, id: id(1), columns: [
      column(2, "`$$ literal $$`\n\n~~~mermaid\nflowchart LR\nA-->B\n~~~\n\n$$\nx+y\n$$\n\nleft `"),
      column(4, "right`\n\n$$\nz\n$$\n\nTail"),
    ],
  })));
  const editor = load(source, true);
  expect(editor.getMarkdown()).toBe(source);
  const code: string[] = [], formulas: string[] = [];
  editor.state.doc.descendants(node => {
    if (node.isText && node.marks.some(mark => mark.type.name === "code")) code.push(node.textContent);
    if (node.type.name === "blockMath") formulas.push(node.attrs.expression);
  });
  expect(code).toEqual(["$$ literal $$"]);
  expect(formulas).toEqual(["x+y", "z"]);
  expect(documentSourceDiagrams(parseDocumentSource(source))).toHaveLength(1);
});
