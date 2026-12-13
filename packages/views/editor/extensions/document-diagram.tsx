import { useCallback } from "react";
import { Node, type Editor, type JSONContent } from "@tiptap/core";
import {
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type NodeViewProps,
} from "@tiptap/react";
import {
  createDiagram,
  readDiagram,
  type Diagram,
} from "@multica/core/documents/diagram";
import { documentFence } from "@multica/core/documents/source";
import { NativeDiagram } from "../../documents/native-diagram";
import { insertDocumentBlock, insertDocumentNode } from "./document-sheet";

export const documentDiagramName = "documentDiagram";
function DiagramNodeView({ node, updateAttributes, editor }: NodeViewProps) {
  const write = useCallback((raw: string) => {
    if (!editor.isDestroyed && editor.isEditable) updateAttributes({ raw });
  }, [editor, updateAttributes]);
  return (
    <NodeViewWrapper contentEditable={false}>
      <NativeDiagram raw={node.attrs.raw} onChange={editor.isEditable ? write : undefined} />
    </NodeViewWrapper>
  );
}
export const DocumentDiagramNode = Node.create({
  name: documentDiagramName,
  group: "block",
  atom: true,
  isolating: true,
  addAttributes: () => ({ raw: { default: "", rendered: false } }),
  parseHTML: () => [
    {
      tag: "pre[data-native-diagram-source]",
      getAttrs: (element) => {
        const raw = element.textContent ?? "";
        try {
          readDiagram(raw);
          return { raw };
        } catch {
          return false;
        }
      },
    },
  ],
  renderHTML: ({ node }) => [
    "pre",
    { "data-native-diagram-source": "" },
    node.attrs.raw,
  ],
  renderMarkdown: (node: JSONContent) =>
    documentFence("multica-diagram", node.attrs?.raw ?? ""),
  addNodeView: () => ReactNodeViewRenderer(DiagramNodeView),
});
export function insertDocumentDiagram(
  editor: Editor,
  kind: Diagram["kind"],
): boolean {
  const raw = createDiagram(kind);
  return insertDocumentBlock(
    editor,
    documentDiagramName,
    readDiagram(raw).id,
    raw,
  );
}

export function insertDocumentMermaid(editor: Editor): boolean {
  const node = editor.state.schema.nodes.codeBlock;
  return (
    !!node &&
    insertDocumentNode(
      editor,
      node.create(
        { language: "mermaid" },
        editor.state.schema.text("flowchart LR\n  A[Start] --> B[End]"),
      ),
    )
  );
}

export function insertDocumentPlantUML(editor: Editor): boolean {
  const node = editor.state.schema.nodes.codeBlock;
  return !!node && insertDocumentNode(editor, node.create(
    { language: "plantuml" }, editor.state.schema.text("@startuml\nAlice -> Bob: Hello\n@enduml"),
  ));
}
