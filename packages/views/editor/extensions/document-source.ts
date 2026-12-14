import { editorListColumns } from "../../documents/reading-lists";
import { preprocessFileCards } from "@multica/ui/markdown/file-cards";
import { startDocumentMeasure } from "@multica/core/documents/performance";
import { Node, type AnyExtension, type JSONContent, type MarkdownToken } from "@tiptap/core";
import { columnsWithId } from "@multica/core/documents/columns";
import { DocumentColumnsNode, DocumentColumnNode, documentColumnsName, documentColumnName, columnsJSON } from "./document-columns";
import { Plugin } from "@tiptap/pm/state";
import { DOMSerializer, type Node as PMNode } from "@tiptap/pm/model";
import type { NodeViewConstructor } from "@tiptap/pm/view";
import { readSheet, duplicateSheet } from "@multica/core/documents/sheet";
import { readDiagram, duplicateDiagram } from "@multica/core/documents/diagram";
import { nativeGraphicKind } from "../../documents/native-graphic-kind";
import { DocumentDiagramNode, documentDiagramName } from "./document-diagram";
import { DocumentSheetNode, documentSheetName } from "./document-sheet";
import {
  documentBlock,
  documentBlocks,
  documentFormat,
  documentSourceHeader,
  parseDocumentSource,
  type DocumentSourceBlock,
  type ParsedDocumentBody,
} from "@multica/core/documents/source";

import { readExcalidrawSource, duplicateExcalidrawSource } from "@multica/core/documents/excalidraw";
import { DocumentExcalidrawNode, documentExcalidrawName } from "./document-excalidraw";
import { DocumentHeading } from "./document-heading";
import { markdownHeadings, headingIdFromMarker, headingMarker } from "@multica/core/documents/headings";
import { MARKDOWN_CHUNK_THRESHOLD, parseMarkdownChunked } from "../utils/parse-markdown-chunked";

const blockName = "documentSourceBlock";
const headerName = "documentSourceHeader";
const opaqueName = "documentSourceOpaque";
const wholeName = "documentSourceUnrecognized";

// Modals mark siblings of live regions inside the editor as aria-hidden.
// Rebuilding those containers would discard the marker and remount previews.
const documentContainerView: NodeViewConstructor = (node, view) => {
  const { dom, contentDOM } = DOMSerializer.renderSpec(view.dom.ownerDocument, node.type.spec.toDOM!(node));
  return {
    dom,
    contentDOM,
    ignoreMutation: mutation =>
      mutation.type === "attributes" && mutation.target === dom && mutation.attributeName === "aria-hidden",
  };
};

type ParseBlock = (body: string, block?: DocumentSourceBlock) => JSONContent;

function editorMarkdown(body: string) {
  const markdown = body.includes("!file[") ? preprocessFileCards(body, null, "editor") : body;
  return editorListColumns(markdown);
}

function structuredChild(block: DocumentSourceBlock, parseBlock: ParseBlock): JSONContent | null {
  if (block.columns && block.payload) return columnsJSON(block.payload, block.columns, (column) =>
    convertSource(column.body, parseBlock, { body: column.body, parsed: column.source }));
  const kind = nativeGraphicKind(block);
  if (kind && block.payload) {
    try {
      const scene = kind === "excalidraw";
      if (scene) readExcalidrawSource(block.payload);
      else readDiagram(block.payload);
      return { type: scene ? documentExcalidrawName : documentDiagramName, attrs: { raw: block.payload } };
    } catch {
      return null;
    }
  }
  if (block.kind !== "multica-sheet" || block.readOnly || !block.payload) return null;
  try { readSheet(block.payload); return {type:documentSheetName,attrs:{raw:block.payload}}; }
  catch { return null; }
}

/** Bypass marked's newline normalization for the enclosing, authoritative source. */
export function parseDocumentEditorSource(source: string, parseMarkdown: (body: string) => JSONContent, parsedBody?: ParsedDocumentBody): JSONContent {
  // Ranges belong to the original bytes. Only project cards once the chunk is isolated.
  const parse = (body: string) => parseMarkdown(editorMarkdown(body));
  return convertSource(source, (body, block) => {
    if (!block) return parseMarkdown(body);
    return body.length > MARKDOWN_CHUNK_THRESHOLD
      ? parseMarkdownChunked({ parse }, body, undefined, block.markdownRanges)
      : parse(body);
  }, parsedBody);
}

function convertSource(source: string, parseBlock: ParseBlock, parsedBody?: ParsedDocumentBody): JSONContent {
  const finish = startDocumentMeasure("editor-convert");
  try { return parseDocumentEditorSourceMeasured(source, parseBlock, parsedBody); } finally { finish(); }
}

function parseDocumentEditorSourceMeasured(source: string, parseBlock: ParseBlock, parsedBody?: ParsedDocumentBody): JSONContent {
  const parsed = parsedBody?.body === source ? parsedBody.parsed : parseDocumentSource(source);
  if (parsed.format === 0) return parseBlock(source);
  if (parsed.format !== 1) return { type: "doc", content: [{ type: wholeName, attrs: { raw: source } }] };
  const blocks: JSONContent[] = parsed.blocks.map((block) => {
    const sheet = structuredChild(block, parseBlock);
    const children = sheet ? [sheet] : block.kind.startsWith("multica-")
      ? [{ type: opaqueName, attrs: { raw: block.content } }]
      : parseBlock(block.content, block).content ?? [];
    const headings = block.headings ?? markdownHeadings(block.content);
    let index = 0;
    for (const child of children) if (child.type === "heading") child.attrs = { ...child.attrs, headingId: headings[index++]?.id ?? null };
    return { type: blockName, attrs: { id: block.id, raw: block.raw }, content: children.length ? children : [{ type: "paragraph" }] };
  });
  if (!blocks.length) blocks.push({ type: blockName, attrs: { id: crypto.randomUUID() }, content: [{ type: "paragraph" }] });
  return { type: "doc", content: [{ type: headerName, attrs: { raw: parsed.preamble } }, ...blocks] };
}

function contentIdentity(content: JSONContent[] | undefined): string {
  const persistent = (nodes: JSONContent[]): JSONContent[] => nodes.flatMap((node) => {
    if (node.attrs?.uploading) return [];
    const attrs = { ...node.attrs };
    if (node.type === "image") {
      // Intrinsic dimensions are presentation-only; table dimensions are not.
      for (const field of ["uploading", "uploadId", "width", "height"]) delete attrs[field];
    }
    return [{ ...node, attrs, ...(node.content ? { content: persistent(node.content) } : {}) }];
  });
  return JSON.stringify(persistent(content ?? []));
}

function opaqueBlocks(doc: PMNode): Map<string, string> {
  const result = new Map<string, string>();
  doc.descendants((node) => {
    if (node.type.name === wholeName) result.set("document", node.attrs.raw);
    if (node.type.name === blockName && node.firstChild?.type.name === opaqueName) {
      result.set(node.attrs.id, node.firstChild.attrs.raw);
    }
  });
  return result;
}

/** A fresh factory per editor keeps byte-preserving baselines out of shared state. */
export function createDocumentSourceExtensions(): AnyExtension[] {
  const renew = (node: PMNode, id?: string): PMNode => {
    const attrs = { ...node.attrs };
    const children: PMNode[] = [];
    node.forEach((child) => children.push(renew(child)));
    if (node.type.name === blockName) {
      attrs.id = id ?? crypto.randomUUID(); attrs.raw = "";
      if (node.firstChild?.type.name === documentSheetName) children[0] = node.firstChild.type.create({ raw: duplicateSheet(node.firstChild.attrs.raw, attrs.id) });
      if (node.firstChild?.type.name === documentDiagramName) children[0] = node.firstChild.type.create({ raw: duplicateDiagram(node.firstChild.attrs.raw, attrs.id) });
      if (node.firstChild?.type.name === documentExcalidrawName) children[0] = node.firstChild.type.create({ raw: duplicateExcalidrawSource(node.firstChild.attrs.raw, attrs.id) });
      if (node.firstChild?.type.name === documentColumnsName) children[0] = children[0]!.type.create({ raw: columnsWithId(node.firstChild.attrs.raw, attrs.id) }, children[0]!.content);
    }
    if (node.type.name === documentColumnName) attrs.id = crypto.randomUUID();
    if (node.type.name === "heading") attrs.headingId = crypto.randomUUID();
    return node.isText ? node : node.type.create(attrs, children, node.marks);
  };
  const originals = new Map<string, { raw: string; content: string }>();
  const remember = (doc: PMNode) => {
    doc.descendants((node) => {
      if (node.type.name !== blockName || !node.attrs.raw) return;
      const previous = originals.get(node.attrs.id);
      if (previous?.raw === node.attrs.raw) return;
      originals.set(node.attrs.id, {
        raw: node.attrs.raw,
        content: contentIdentity(node.toJSON().content),
      });
    });
  };

  const root = Node.create({
    name: "doc",
    topNode: true,
    content: "(block | documentSourceHeader | documentSourceBlock)+",
    renderMarkdown(node: JSONContent, helpers) {
      const children = node.content ?? [];
      if (children.some((child) => child.type === headerName || child.type === wholeName)) {
        return children.map((child, index) => helpers.renderChild!(child, index)).join("");
      }
      return helpers.renderChildren(children, "\n\n");
    },
  });

  const header = Node.create({
    name: headerName,
    group: "documentHeader",
    atom: true,
    selectable: false,
    addAttributes: () => ({ raw: { default: documentSourceHeader + "\n\n", rendered: false } }),
    parseHTML: () => [{ tag: 'span[data-document-source-header]' }],
    renderHTML: () => ["span", { "data-document-source-header": "", hidden: true }],
    renderMarkdown: (node: JSONContent) => node.attrs?.raw ?? "",
    markdownTokenizer: {
      name: headerName,
      level: "block",
      start: (source) => source.indexOf("<!-- multica-document:"),
      tokenize(source, _tokens, lexer) {
        if (documentFormat(source) === 0) return;
        const parsed = parseDocumentSource(source);
        return {
          type: headerName,
          raw: source,
          source: parsed,
          markdownTokens: Object.fromEntries(documentBlocks(parsed).filter((block) => !block.kind.startsWith("multica-")).map((block) => [
            block.content,
            // blockTokens bypasses marked's lex newline normalization; keep the source key and raw baseline intact.
            lexer.blockTokens(editorMarkdown(block.content).replace(/\r\n|\r/g, "\n")),
          ])),
        };
      },
    },
    parseMarkdown(token, helpers) {
      const source = token.source as ReturnType<typeof parseDocumentSource>;
      if (source.format !== 1) return helpers.createNode(wholeName, { raw: token.raw });
      const markdownTokens = token.markdownTokens as Record<string, MarkdownToken[]>;
      // The lexer produced one token list per block, including long blocks.
      const raw = token.raw!; // Set from the same source as the parsed block index above.
      return convertSource(raw, body => ({
        type: "doc", content: helpers.parseChildren(markdownTokens[body]!),
      }), { body: raw, parsed: source }).content!;
    },
  });

  const block = Node.create({
    name: blockName,
    group: "documentBlock",
    content: "block+",
    defining: true,
    isolating: true,
    addAttributes: () => ({
      id: { default: null, parseHTML: (el) => el.getAttribute("data-document-block-id"), rendered: false },
      raw: { default: "", rendered: false },
    }),
    parseHTML: () => [{ tag: 'div[data-document-block-id]' }],
    renderHTML: ({ node }) => ["div", { "data-document-block-id": node.attrs.id }, 0],
    renderMarkdown(node: JSONContent, helpers) {
      const original = originals.get(node.attrs?.id);
      if (original && original.raw === node.attrs?.raw && original.content === contentIdentity(node.content)) {
        return original.raw;
      }
      const body = helpers.renderChildren(node.content ?? [], "\n\n");
      if (!body.trim() && !node.attrs?.raw) return "";
      return documentBlock(node.attrs?.id, body);
    },
    addProseMirrorPlugins() {
      return [new Plugin({
        props: {
          nodeViews: {
            [blockName]: documentContainerView,
            [documentColumnName]: documentContainerView,
          },
        },
        state: {
          init: (_config, state) => { remember(state.doc); return null; },
          apply: (transaction) => { if (transaction.docChanged) remember(transaction.doc); return null; },
        },
        filterTransaction(transaction, state) {
          if (!transaction.docChanged || transaction.getMeta("preventUpdate") === true) return true;
          const before = opaqueBlocks(state.doc);
          if (before.has("document")) return transaction.doc.eq(state.doc);
          const after = opaqueBlocks(transaction.doc);
          for (const [id, raw] of before) if (after.get(id) !== raw) return false;
          const opaqueIds = new Set<string>();
          let duplicateOpaque = false;
          transaction.doc.descendants((node) => {
            if (node.type.name !== blockName || node.firstChild?.type.name !== opaqueName) return;
            if (opaqueIds.has(node.attrs.id)) duplicateOpaque = true;
            opaqueIds.add(node.attrs.id);
          });
          if (duplicateOpaque) return false;
          return true;
        },
        appendTransaction(transactions, oldState, state) {
          if (!transactions.some((transaction) => transaction.docChanged)) return null;
          if (transactions.some((transaction) => transaction.getMeta("preventUpdate") === true)) return null;
          const oldHeader = oldState.doc.firstChild?.type.name === headerName ? oldState.doc.firstChild : null;
          const structured = oldHeader || state.doc.firstChild?.type.name === headerName;
          if (!structured || state.doc.firstChild?.type.name === wholeName) return null;
          const tr = state.tr;
          const seen = new Set<string>();
          const wrapper = state.schema.nodes[blockName]!;
          let hasHeader = false;
          state.doc.forEach((node, offset) => {
            const pos = tr.mapping.map(offset);
            if (node.type.name === headerName) {
              if (hasHeader) tr.delete(pos, pos + node.nodeSize);
              else hasHeader = true;
              return;
            }
            if (node.type.name !== blockName) {
              const id = crypto.randomUUID();
              const child = node.type.name===documentSheetName ? node.type.create({raw:duplicateSheet(node.attrs.raw,id)}) : node.type.name===documentDiagramName ? node.type.create({raw:duplicateDiagram(node.attrs.raw,id)}) : node.type.name===documentExcalidrawName ? node.type.create({raw:duplicateExcalidrawSource(node.attrs.raw,id)}) : node;
              tr.replaceWith(pos, pos + node.nodeSize, wrapper.create({ id }, child));
              seen.add(id);
              return;
            }
            const id = node.attrs.id;
            if (!id || seen.has(id.toLowerCase())) {
              const newId = crypto.randomUUID();
              tr.replaceWith(pos, pos + node.nodeSize, renew(node, newId));
              seen.add(newId);
            } else seen.add(id.toLowerCase());
          });
          if (!hasHeader) tr.insert(0, oldHeader ?? state.schema.nodes[headerName]!.create());
          const allIds = new Set<string>();
          const duplicates: { node: PMNode; pos: number }[] = [];
          tr.doc.descendants((node, pos) => {
            if (node.type.name !== blockName) return true;
            if (!node.attrs.id || allIds.has(node.attrs.id.toLowerCase())) { duplicates.push({node,pos}); return false; }
            allIds.add(node.attrs.id.toLowerCase());
            return true;
          });
          for (const {node,pos} of duplicates.reverse()) tr.replaceWith(pos, pos+node.nodeSize,renew(node));
          const headingIds = new Set<string>();
          tr.doc.descendants((node, pos) => {
            if (node.type.name !== "heading" || tr.doc.resolve(pos).parent.type.name !== blockName) return;
            let id = typeof node.attrs.headingId === "string" ? headingIdFromMarker(headingMarker(node.attrs.headingId)) : undefined;
            if (!id || headingIds.has(id)) id = crypto.randomUUID();
            if (id !== node.attrs.headingId) tr.setNodeMarkup(pos, undefined, { ...node.attrs, headingId: id });
            headingIds.add(id);
          });
          return tr.docChanged ? tr : null;
        },
      })];
    },
  });

  const opaque = (name: string) => Node.create({
    name,
    group: "block",
    atom: true,
    isolating: true,
    addAttributes: () => ({ raw: { default: "", rendered: false } }),
    parseHTML: () => [{ tag: `pre[data-type="${name}"]`, getAttrs: (el) => ({ raw: el.textContent ?? "" }) }],
    renderHTML: ({ node }) => ["pre", { "data-type": name, contenteditable: "false", class: "overflow-auto whitespace-pre-wrap" }, ["code", {}, node.attrs.raw]],
    renderMarkdown: (node: JSONContent) => node.attrs?.raw ?? "",
  });
  return [DocumentHeading, root, header, block, opaque(opaqueName), opaque(wholeName), DocumentSheetNode, DocumentDiagramNode, DocumentExcalidrawNode, DocumentColumnsNode, DocumentColumnNode];
}
