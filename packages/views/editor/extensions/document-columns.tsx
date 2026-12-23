import { Node, type Editor, type JSONContent } from "@tiptap/core";
import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from "@tiptap/react";
import { createColumns, readColumns, writeColumns } from "@multica/core/documents/columns";
import { documentFence, type DocumentSourceBlock } from "@multica/core/documents/source";
import { Button } from "@multica/ui/components/ui/button";
import { ChevronLeft, ChevronRight } from "@multica/ui/icons";
import { useT } from "../../i18n";
import "./document-columns.css";

export const documentColumnsName = "documentColumns";
export const documentColumnName = "documentColumn";

function ColumnsView({ node, editor, getPos }: NodeViewProps) {
  const { t } = useT("issues");
  const move = (index: number, direction: number) => {
    const pos = getPos(); if (pos === undefined) return;
    const children = [...Array(node.childCount)].map((_, i) => node.child(i));
    const other = index + direction;
    [children[index], children[other]] = [children[other]!, children[index]!];
    editor.view.dispatch(editor.state.tr.replaceWith(pos + 1, pos + node.nodeSize - 1, children));
  };
  return <NodeViewWrapper className="document-columns-layout" data-document-columns="">
    {editor.isEditable && <div contentEditable={false} className="mb-2 flex flex-wrap items-center gap-2 print:hidden">
      {Array.from({ length: node.childCount }, (_, index) => <span key={node.child(index).attrs.id} className="flex items-center gap-1 text-caption text-muted-foreground">
        {t(($) => $.document_columns.column, { count: index + 1 })}
        <Button size="icon-xs" variant="ghost" disabled={index===0} aria-label={t(($) => $.document_columns.move_left, { count: index + 1 })} onClick={() => move(index,-1)}><ChevronLeft /></Button>
        <Button size="icon-xs" variant="ghost" disabled={index===node.childCount-1} aria-label={t(($) => $.document_columns.move_right, { count: index + 1 })} onClick={() => move(index,1)}><ChevronRight /></Button>
      </span>)}
    </div>}
    <NodeViewContent className="document-columns-grid" style={{ gridTemplateColumns: `repeat(${node.childCount}, minmax(0, 1fr))` }} />
  </NodeViewWrapper>;
}

export const DocumentColumnsNode = Node.create({
  name: documentColumnsName, group: "block", content: "documentColumn+", defining: true, isolating: true,
  addAttributes: () => ({ raw: { default: "", rendered: false } }),
  parseHTML: () => [{ tag: "div[data-document-columns]", getAttrs: (element) => {
    const raw = element.getAttribute("data-source") ?? "";
    try { readColumns(raw); return { raw }; } catch { return false; }
  } }],
  renderHTML: ({ node }) => ["div", { "data-document-columns": "", "data-source": node.attrs.raw }, 0],
  renderMarkdown(node: JSONContent, helpers) {
    const raw = node.attrs?.raw ?? "";
    const columns = (node.content ?? []).map((column) => ({ id: column.attrs!.id, originalId: column.attrs!.originalId,
      body: column.attrs!.preamble + (column.content ?? []).map((child, i) => helpers.renderChild!(child, i)).join("") }));
    return documentFence("multica-columns", writeColumns(raw, columns));
  },
  addNodeView: () => ReactNodeViewRenderer(ColumnsView),
});

export const DocumentColumnNode = Node.create({
  name: documentColumnName, content: "documentSourceBlock+", defining: true, isolating: true,
  addAttributes: () => ({ id: { default: null }, originalId: { default: null }, preamble: { default: "" } }),
  parseHTML: () => [{ tag: "div[data-document-column]" }],
  renderHTML: ({ node }) => ["div", { "data-document-column": node.attrs.id, class: "document-column" }, 0],
});

type ParsedColumn = NonNullable<DocumentSourceBlock["columns"]>[number];

export function columnsJSON(raw: string, columns: ParsedColumn[], parse: (column: ParsedColumn) => JSONContent): JSONContent {
  return { type: documentColumnsName, attrs: { raw }, content: columns.map((column) => ({
    type: documentColumnName, attrs: { id: column.id, originalId: column.id, preamble: column.source.preamble },
    content: parse(column).content?.filter((child) => child.type !== "documentSourceHeader"),
  })) };
}

export function insertDocumentColumns(editor: Editor, parse: (body: string) => JSONContent): boolean {
  const raw = createColumns();
  const wrapper = editor.schema.nodes.documentSourceBlock;
  const header = editor.schema.nodes.documentSourceHeader;
  if (!wrapper || !header || editor.state.doc.firstChild?.type.name === "documentSourceUnrecognized") return false;
  const tr = editor.state.tr;
  const model = readColumns(raw);
  const next = wrapper.create({ id: model.id }, editor.schema.nodeFromJSON(columnsJSON(raw, model.columns, column => parse(column.body))));
  if (tr.doc.firstChild?.type.name !== "documentSourceHeader") {
    const children = [header.create()];
    tr.doc.forEach((child) => children.push(wrapper.create({ id: crypto.randomUUID() }, child)));
    tr.replaceWith(0,tr.doc.content.size,[...children,next]);
  } else {
    const selection = editor.state.selection.$from;
    let columnDepth = selection.depth;
    while (columnDepth > 0 && selection.node(columnDepth).type.name !== documentColumnName) columnDepth--;
    tr.insert(columnDepth ? selection.end(columnDepth) : tr.doc.content.size, next);
  }
  editor.view.dispatch(tr);
  return true;
}
