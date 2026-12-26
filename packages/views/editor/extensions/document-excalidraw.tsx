import { Node, type Editor, type JSONContent } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from "@tiptap/react";
import { createExcalidrawSource, readExcalidrawSource } from "@multica/core/documents/excalidraw";
import { documentFence } from "@multica/core/documents/source";
import { NativeExcalidraw } from "../../documents/native-excalidraw";
import { insertDocumentBlock } from "./document-sheet";

export const documentExcalidrawName = "documentExcalidraw";
function CanvasNodeView({ node, updateAttributes, editor }: NodeViewProps) {
  return <NodeViewWrapper contentEditable={false}><NativeExcalidraw raw={node.attrs.raw} onChange={editor.isEditable ? (raw) => updateAttributes({ raw }) : undefined} /></NodeViewWrapper>;
}
export const DocumentExcalidrawNode = Node.create({
  name: documentExcalidrawName, group: "block", atom: true, isolating: true,
  addAttributes: () => ({ raw: { default: "", rendered: false } }),
  parseHTML: () => [{ tag: "pre[data-excalidraw-source]", getAttrs: (element) => {
    const raw = element.textContent ?? "";
    try { readExcalidrawSource(raw); return { raw }; } catch { return false; }
  } }],
  renderHTML: ({ node }) => ["pre", { "data-excalidraw-source": "" }, node.attrs.raw],
  renderMarkdown: (node: JSONContent) => documentFence("multica-diagram", node.attrs?.raw ?? ""),
  addNodeView: () => ReactNodeViewRenderer(CanvasNodeView, {
    // Canvas gestures and text editing own their selection, not ProseMirror's.
    stopEvent: ({ event }) => event.target instanceof HTMLElement && !!event.target.closest(".excalidraw"),
  }),
});
export function insertDocumentExcalidraw(editor: Editor): boolean {
  const raw = createExcalidrawSource();
  return insertDocumentBlock(editor, documentExcalidrawName, readExcalidrawSource(raw).id, raw);
}
