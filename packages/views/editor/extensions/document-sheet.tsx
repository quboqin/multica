import { Node, type Editor, type JSONContent } from "@tiptap/core";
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
  const { schema, doc, tr } = editor.state;
  const wrapper = schema.nodes.documentSourceBlock,
    header = schema.nodes.documentSourceHeader,
    sheetNode = schema.nodes[documentSheetName];
  if (
    !wrapper ||
    !header ||
    !sheetNode ||
    doc.firstChild?.type.name === "documentSourceUnrecognized"
  )
    return false;
  const raw = createSheet(),
    id = readSheet(raw).id;
  const next = wrapper.create({ id }, sheetNode.create({ raw }));
  if (doc.firstChild?.type.name !== "documentSourceHeader") {
    const blocks = [header.create()];
    doc.forEach((node) =>
      blocks.push(wrapper.create({ id: crypto.randomUUID() }, node)),
    );
    blocks.push(next);
    tr.replaceWith(0, doc.content.size, blocks);
  } else tr.insert(doc.content.size, next);
  editor.view.dispatch(tr);
  return true;
}
