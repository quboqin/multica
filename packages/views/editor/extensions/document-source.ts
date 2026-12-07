import { Node, type AnyExtension, type JSONContent, type MarkdownToken } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";
import type { Node as PMNode } from "@tiptap/pm/model";
import { readSheet, duplicateSheet } from "@multica/core/documents/sheet";
import { readDiagram, duplicateDiagram } from "@multica/core/documents/diagram";
import { DocumentDiagramNode, documentDiagramName } from "./document-diagram";
import { DocumentSheetNode, documentSheetName } from "./document-sheet";
import {
  documentBlock,
  documentFormat,
  documentSourceHeader,
  parseDocumentSource,
  type DocumentSourceBlock,
} from "@multica/core/documents/source";

import { readExcalidrawSource, duplicateExcalidrawSource } from "@multica/core/documents/excalidraw";
import { DocumentExcalidrawNode, documentExcalidrawName } from "./document-excalidraw";
import { DocumentHeading } from "./document-heading";
import { markdownHeadings, headingIdFromMarker, headingMarker } from "@multica/core/documents/headings";

const blockName = "documentSourceBlock";
const headerName = "documentSourceHeader";
const opaqueName = "documentSourceOpaque";
const wholeName = "documentSourceUnrecognized";

function structuredChild(block: DocumentSourceBlock): JSONContent | null {
  if(block.kind === "multica-diagram" && !block.readOnly && block.payload) {
    try { readDiagram(block.payload); return {type:documentDiagramName,attrs:{raw:block.payload}}; }
    catch {
      try { readExcalidrawSource(block.payload); return {type:documentExcalidrawName,attrs:{raw:block.payload}}; } catch { return null; }
    }
  }
  if (block.kind !== "multica-sheet" || block.readOnly || !block.payload) return null;
  try { readSheet(block.payload); return {type:documentSheetName,attrs:{raw:block.payload}}; }
  catch { return null; }
}

/** Bypass marked's newline normalization for the enclosing, authoritative source. */
export function parseDocumentEditorSource(source: string, parseMarkdown: (body: string) => JSONContent): JSONContent {
  const parsed = parseDocumentSource(source);
  if (parsed.format === 0) return parseMarkdown(source);
  if (parsed.format !== 1) return { type: "doc", content: [{ type: wholeName, attrs: { raw: source } }] };
  const blocks: JSONContent[] = parsed.blocks.map((block) => {
    const sheet = structuredChild(block);
    const children = sheet ? [sheet] : block.kind.startsWith("multica-")
      ? [{ type: opaqueName, attrs: { raw: block.content } }]
      : parseMarkdown(block.content).content ?? [];
    const headings = markdownHeadings(block.content);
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
  doc.forEach((node) => {
    if (node.type.name === wholeName) result.set("document", node.attrs.raw);
    if (node.type.name === blockName && node.firstChild?.type.name === opaqueName) {
      result.set(node.attrs.id, node.firstChild.attrs.raw);
    }
  });
  return result;
}

/** A fresh factory per editor keeps byte-preserving baselines out of shared state. */
export function createDocumentSourceExtensions(): AnyExtension[] {
  const originals = new Map<string, { raw: string; content: string }>();
  const remember = (doc: PMNode) => {
    doc.forEach((node) => {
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
          blocks: parsed.blocks.map((block) => ({
            block,
            // Typed node views replace these atoms when their schema is supported.
            tokens: block.kind.startsWith("multica-") ? [] : lexer.blockTokens(block.content),
          })),
        };
      },
    },
    parseMarkdown(token, helpers) {
      const source = token.source as ReturnType<typeof parseDocumentSource>;
      if (source.format !== 1) return helpers.createNode(wholeName, { raw: token.raw });
      const blocks = token.blocks as { block: DocumentSourceBlock; tokens: MarkdownToken[] }[];
      return [
        helpers.createNode(headerName, { raw: source.preamble }),
        ...blocks.map(({ block, tokens }) => {
          const children = helpers.parseChildren(tokens);
          const sheet = structuredChild(block);
          return helpers.createNode(blockName, { id: block.id, raw: block.raw }, sheet ? [helpers.createNode(sheet.type!,sheet.attrs)] : block.kind.startsWith("multica-")
            ? [helpers.createNode(opaqueName, { raw: block.content })]
            : children.length ? children : [helpers.createNode("paragraph")]);
        }),
        ...(blocks.length ? [] : [helpers.createNode(blockName, { id: crypto.randomUUID() }, [helpers.createNode("paragraph")])]),
      ];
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
          transaction.doc.forEach((node) => {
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
              tr.setNodeMarkup(pos, undefined, { ...node.attrs, id: newId, raw: "" });
              if(node.firstChild?.type.name===documentSheetName) tr.setNodeMarkup(pos+1,undefined,{raw:duplicateSheet(node.firstChild.attrs.raw,newId)});
              if(node.firstChild?.type.name===documentDiagramName) tr.setNodeMarkup(pos+1,undefined,{raw:duplicateDiagram(node.firstChild.attrs.raw,newId)});
              if(node.firstChild?.type.name===documentExcalidrawName) tr.setNodeMarkup(pos+1,undefined,{raw:duplicateExcalidrawSource(node.firstChild.attrs.raw,newId)});
              seen.add(newId);
            } else seen.add(id.toLowerCase());
          });
          if (!hasHeader) tr.insert(0, oldHeader ?? state.schema.nodes[headerName]!.create());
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
  return [DocumentHeading, root, header, block, opaque(opaqueName), opaque(wholeName), DocumentSheetNode, DocumentDiagramNode, DocumentExcalidrawNode];
}
