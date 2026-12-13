import { Editor } from "@tiptap/core";
import { afterEach, expect, it, vi } from "vitest";
import { createDiagram, readDiagram } from "@multica/core/documents/diagram";
import { createExcalidrawSource, readExcalidrawSource } from "@multica/core/documents/excalidraw";
import { documentBlock, documentFence, documentSourceHeader, parseDocumentSource } from "@multica/core/documents/source";
import { createEditorExtensions } from ".";
import { parseDocumentEditorSource } from "./document-source";

vi.mock("@multica/core/documents/diagram", { spy: true });
vi.mock("@multica/core/documents/excalidraw", { spy: true });

const editors: Editor[] = [];
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  vi.clearAllMocks();
});

function open(body: string, direct: boolean) {
  const editor = new Editor({
    extensions: createEditorExtensions({ disableMentions: true, documentMode: true }),
  });
  editors.push(editor);
  const json = direct
    ? editor.markdown!.parse(body)
    : parseDocumentEditorSource(body, text => editor.markdown!.parse(text), { body, parsed: parseDocumentSource(body) });
  editor.commands.setContent(json, { emitUpdate: false });
  return editor;
}

const header = documentSourceHeader + "\n\n";
const graphic = (raw: string) => documentBlock(JSON.parse(raw).id, documentFence("multica-diagram", raw));

it.each(["\n", "\r\n"])("validates only the matching models in long editable columns (%j)", newline => {
  const scene = createExcalidrawSource().replace('{"schemaVersion"', '{"future":9007199254740993123,"schemaVersion"');
  const uml = createDiagram("uml");
  const flow = createDiagram("flowchart");
  const child = (header + documentBlock(crypto.randomUUID(), "中文 ".repeat(3000) + "Tail") +
    graphic(scene) + graphic(uml)).replaceAll("\n", newline);
  const id = crypto.randomUUID();
  const body = header + documentBlock(id, documentFence("multica-columns", JSON.stringify({
    schemaVersion: 1, id, columns: [
      { id: crypto.randomUUID(), body: child },
      { id: crypto.randomUUID(), body: header + graphic(flow) },
    ],
  })));
  const editor = open(body, newline === "\n");
  expect(editor.getMarkdown()).toBe(body);
  const graphics: string[] = [];
  let tail = -1;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === "documentDiagram" || node.type.name === "documentExcalidraw") graphics.push(node.attrs.raw);
    if (node.text?.endsWith("Tail")) tail = pos + node.text.length;
  });
  expect(graphics).toEqual([scene, uml, flow]);
  expect(tail).toBeGreaterThan(8000);
  expect(vi.mocked(readExcalidrawSource).mock.calls).toEqual([[scene]]);
  expect(vi.mocked(readDiagram).mock.calls).toEqual([[uml], [flow]]);
  editor.commands.insertContentAt(tail, " 编辑");
  const saved = editor.getMarkdown();
  const columns = parseDocumentSource(saved).blocks[0]!.columns!;
  expect(columns[0]!.body).toContain("Tail 编辑");
  expect(columns.flatMap(column => column.source.blocks.map(block => block.payload).filter(Boolean))).toEqual(graphics);
  expect(open(saved, true).getMarkdown()).toBe(saved);
});

it("retains unrecognized, future and invalid graphics as opaque blocks", () => {
  const invalidScene = JSON.stringify({ ...JSON.parse(createExcalidrawSource()), files: { bad: { url: "invalid" } } });
  const invalidFlow = JSON.stringify({ ...JSON.parse(createDiagram("flowchart")), nodes: [{}] });
  const future = createExcalidrawSource().replace('"schemaVersion":1', '"schemaVersion":2');
  const unknown = createDiagram("uml").replace('"uml"', '"future"');
  const body = header + [invalidScene, invalidFlow, future, unknown].map(graphic).join("");
  const editor = open(body, true);
  expect(editor.getMarkdown()).toBe(body);
  expect(editor.getJSON().content!.filter(node => node.type === "documentSourceBlock").map(block => block.content?.[0]?.type)).toEqual(Array(4).fill("documentSourceOpaque"));
  expect(vi.mocked(readDiagram).mock.calls).toEqual([[invalidFlow]]);
  expect(vi.mocked(readExcalidrawSource).mock.calls).toEqual([[invalidScene]]);
});
