import { Node, type Editor, type JSONContent } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import {
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type NodeViewProps,
} from "@tiptap/react";
import { createSheet, readSheet } from "@multica/core/documents/sheet";
import { documentFence } from "@multica/core/documents/source";
import { NativeSheet } from "../../documents/native-sheet";

export const documentSheetName = "documentSheet";
function SheetNodeView({ node, updateAttributes, editor }: NodeViewProps) {
  return (
    <NodeViewWrapper contentEditable={false}>
      <NativeSheet
        raw={node.attrs.raw}
        onChange={
          editor.isEditable ? (raw) => updateAttributes({ raw }) : undefined
        }
      />
    </NodeViewWrapper>
  );
}
export const DocumentSheetNode = Node.create({
  name: documentSheetName,
  group: "block",
  atom: true,
  isolating: true,
  addAttributes: () => ({ raw: { default: "", rendered: false } }),
  parseHTML: () => [
    {
      tag: "pre[data-native-sheet-source]",
      getAttrs: (element) => {
        const raw = element.textContent ?? "";
        try {
          readSheet(raw);
          return { raw };
        } catch {
          return false;
        }
      },
    },
  ],
  renderHTML: ({ node }) => [
    "pre",
    { "data-native-sheet-source": "" },
    node.attrs.raw,
  ],
  renderMarkdown: (node: JSONContent) =>
    documentFence("multica-sheet", node.attrs?.raw ?? ""),
  addNodeView: () => ReactNodeViewRenderer(SheetNodeView),
});

export function insertDocumentSheet(editor: Editor): boolean {
  const raw = createSheet();
  return insertDocumentBlock(editor, documentSheetName, readSheet(raw).id, raw);
}

export function insertDocumentBlock(
  editor: Editor,
  name: string,
  id: string,
  raw: string,
): boolean {
  const node = editor.state.schema.nodes[name];
  return !!node && insertDocumentNode(editor, node.create({ raw }), id);
}

export function insertDocumentNode(
  editor: Editor,
  node: PMNode,
  id: string = crypto.randomUUID(),
): boolean {
  const { schema, doc, tr } = editor.state;
  const wrapper = schema.nodes.documentSourceBlock,
    header = schema.nodes.documentSourceHeader;
  if (
    !wrapper ||
    !header ||
    doc.firstChild?.type.name === "documentSourceUnrecognized"
  )
    return false;
  const next = wrapper.create({ id }, node);
  if (doc.firstChild?.type.name !== "documentSourceHeader") {
    const blocks = [header.create()];
    doc.forEach((node) =>
      blocks.push(wrapper.create({ id: crypto.randomUUID() }, node)),
    );
    blocks.push(next);
    tr.replaceWith(0, doc.content.size, blocks);
  } else {
    const selection = editor.state.selection.$from;
    let depth = selection.depth;
    while (depth > 0 && selection.node(depth).type.name !== "documentColumn") depth--;
    tr.insert(depth ? selection.end(depth) : doc.content.size, next);
  }
  editor.view.dispatch(tr);
  return true;
}
