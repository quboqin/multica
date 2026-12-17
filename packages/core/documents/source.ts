import { typedListProjections } from "./typed-list-projection";
import { startDocumentMeasure } from "./performance";
import { fromMarkdown } from "mdast-util-from-markdown";
import { z } from "zod";
import { markdownHeadings } from "./markdown-headings";
import { markdownSourceRanges } from "./markdown-ranges";
import { applyEdits, modify } from "jsonc-parser";
import { attachmentReferences } from "../attachments/image-sequence";
import { diagramBlockMathRanges, rootBlockMathRanges } from "./block-math";

export const documentSourceHeader = "<!-- multica-document:1 -->";
export const maxDocumentSourceBytes = 2 * 1024 * 1024;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const structuredDataSchema = z.object({
  id: z.string(),
  schemaVersion: z.number().int().positive(),
}).passthrough();

export interface DocumentSourceBlock {
  id: string;
  raw: string;
  content: string;
  kind: string;
  data?: z.infer<typeof structuredDataSchema>;
  payload?: string;
  readOnly: boolean;
  headings?: ReturnType<typeof markdownHeadings>;
  markdownRanges?: ReturnType<typeof markdownSourceRanges>;
  sourceDiagrams?: { body: string; fences: ReturnType<typeof renderedDiagramFences> };
  columns?: { id: string; body: string; source: DocumentSource }[];
}

export interface DocumentSource {
  format: number;
  preamble: string;
  blocks: DocumentSourceBlock[];
  attachmentReferences?: ReturnType<typeof attachmentReferences>;
}

/** A derived parse is reusable only for these exact source bytes. */
export interface ParsedDocumentBody {
  body: string;
  parsed: DocumentSource;
}

export class DocumentSourceError extends Error {
  constructor(message: string, readonly blockId?: string) {
    super(message);
    this.name = "DocumentSourceError";
  }
}

export function documentFormat(body: string): number {
  const first = (body.trimStart().split("\n", 1)[0] ?? "").trim();
  if (!first.startsWith("<!-- multica-document:") || !first.endsWith(" -->")) return 0;
  const version = first.slice("<!-- multica-document:".length, -" -->".length);
  return /^[0-9]+$/.test(version) && Number.isSafeInteger(Number(version)) && Number(version) > 0
    ? Number(version)
    : -1;
}

/** Only root HTML nodes can be block markers; quoted and fenced examples stay content. */
export function parseDocumentSource(body: string, identities = new Set<string>()): DocumentSource {
  const finish = startDocumentMeasure("source-parse");
  try { return parseDocumentSourceMeasured(body, identities); } finally { finish(); }
}

function parseDocumentSourceMeasured(body: string, identities: Set<string>): DocumentSource {
  if (new TextEncoder().encode(body).length > maxDocumentSourceBytes) {
    throw new DocumentSourceError("source exceeds 2 MiB");
  }
  const format = documentFormat(body);
  if (format !== 1) return { format, preamble: body, blocks: [] };
  const markers: { id: string; start: number; end: number; nodeIndex: number }[] = [];
  const finishCommonMark = startDocumentMeasure("source-commonmark");
  let tree: ReturnType<typeof fromMarkdown>;
  try { tree = fromMarkdown(body); } finally { finishCommonMark(); }
  const children = tree.children;
  const mathRanges = rootBlockMathRanges(body, children);
  const diagramMathRanges = hasCodeFence(body) ? diagramBlockMathRanges(body, children) : [];
  let mathIndex = 0;
  const seen = identities;
  for (const [nodeIndex, node] of children.entries()) {
    if (node.type !== "html") continue;
    const position = node.position?.start.offset ?? -1;
    while (mathRanges[mathIndex] && mathRanges[mathIndex]!.end <= position) mathIndex++;
    if (mathRanges[mathIndex] && position >= mathRanges[mathIndex]!.start) continue;
    const literal = node.value.trim();
    if (!literal.startsWith("<!-- multica:block ")) continue;
    const id = literal.slice("<!-- multica:block ".length, -" -->".length);
    if (!literal.endsWith(" -->") || !uuid.test(id)) throw new DocumentSourceError("invalid block ID", id);
    if (seen.has(id.toLowerCase())) throw new DocumentSourceError("duplicate block ID", id);
    seen.add(id.toLowerCase());
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) throw new DocumentSourceError("missing block position", id);
    markers.push({ id, start, end, nodeIndex });
  }
  const firstMarker = markers[0];
  if (!firstMarker) {
    if (body.trim() !== documentSourceHeader) throw new DocumentSourceError("structured source requires stable block markers");
    return { format, preamble: body, blocks: [] };
  }
  const preamble = body.slice(0, firstMarker.start);
  if (preamble.trim() !== documentSourceHeader) throw new DocumentSourceError("content before first block marker");
  const blocks = markers.map((marker, index): DocumentSourceBlock => {
    const end = markers[index + 1]?.start ?? body.length;
    const content = body.slice(marker.end, end).replace(/^\r?\n/, "");
    const block: DocumentSourceBlock = {
      id: marker.id, raw: body.slice(marker.start, end), content, kind: "markdown", readOnly: false, headings: [],
    };
    // Root marker boundaries already delimit these nodes in the parsed document.
    const nodes = children.slice(marker.nodeIndex + 1, markers[index + 1]?.nodeIndex);
    block.markdownRanges = markdownSourceRanges(content, { nodes, offset: end - content.length });
    block.sourceDiagrams = { body: content, fences: hasCodeFence(content) ? renderedDiagramFences(body.slice(0, end), nodes, diagramMathRanges, -children[marker.nodeIndex]!.position!.end.line) : [] };
    const fence = nodes[0];
    if (nodes.length !== 1 || fence?.type !== "code" || !fence.lang) {
      block.headings = markdownHeadings(content, { nodes, offset: end - content.length });
      return block;
    }
    if (fence.lang === "mermaid" || fence.lang === "plantuml") block.kind = fence.lang;
    if (!fence.lang.startsWith("multica-")) return block;
    block.kind = fence.lang;
    if (!["multica-sheet", "multica-diagram", "multica-columns"].includes(fence.lang)) {
      block.readOnly = true;
      return block;
    }
    let json: unknown;
    try { json = JSON.parse(fence.value); }
    catch { throw new DocumentSourceError("structured block must contain a JSON object", marker.id); }
    const parsed = structuredDataSchema.safeParse(json);
    if (!parsed.success) throw new DocumentSourceError("invalid structured block", marker.id);
    if (parsed.data.id !== marker.id) throw new DocumentSourceError("structured ID must match block marker", marker.id);
    block.data = parsed.data;
    block.payload = fence.value;
    block.readOnly = parsed.data.schemaVersion !== 1;
    if (block.kind === "multica-columns" && !block.readOnly) {
      const columns = z.array(z.object({ id: z.string().regex(uuid), body: z.string() })).min(1).safeParse(parsed.data.columns);
      if (!columns.success) throw new DocumentSourceError("columns require stable IDs and child source", marker.id);
      block.columns = columns.data.map((column) => {
        const key = column.id.toLowerCase();
        if (seen.has(key)) throw new DocumentSourceError("duplicate column ID", column.id);
        seen.add(key);
        const source = parseDocumentSource(column.body, identities);
        if (source.format !== 1) throw new DocumentSourceError("column requires structured child source", column.id);
        return { ...column, source };
      });
    }
    return block;
  });
  return { format, preamble, blocks, attachmentReferences: attachmentReferences(body, tree) };
}

/** Document-wide identity traversal, including typed children but never opaque payloads. */
export function documentBlocks(source: DocumentSource): DocumentSourceBlock[] {
  return source.blocks.flatMap((block) => [block, ...(block.columns?.flatMap((column) => documentBlocks(column.source)) ?? [])]);
}

const hasCodeFence = (body: string) => body.includes("```") || body.includes("~~~");

function renderedDiagramFences(body: string, nodes: ReturnType<typeof fromMarkdown>["children"], mathRanges: ReturnType<typeof rootBlockMathRanges>, lineOffset = 0) {
  const fences: { language: "mermaid" | "plantuml"; source: string; startLine: number; endLine: number }[] = [];
  const projections = typedListProjections(body, nodes).filter(item => !mathRanges.some(range => item.start >= range.start && item.start < range.end));
  let projectionIndex = 0;
  let mathIndex = 0;
  function visit(node: ReturnType<typeof fromMarkdown>["children"][number]) {
    const position = node.position?.start.offset ?? -1;
    while (mathRanges[mathIndex] && mathRanges[mathIndex]!.end <= position) mathIndex++;
    if (mathRanges[mathIndex] && position >= mathRanges[mathIndex]!.start) return;
    while (projections[projectionIndex] && projections[projectionIndex]!.start <= position) {
      const projection = projections[projectionIndex++]!;
      for (const { content, firstLine } of projection.bodies) {
        const localNodes = fromMarkdown(content).children;
        fences.push(...renderedDiagramFences(content, localNodes, diagramBlockMathRanges(content, localNodes), lineOffset + firstLine - 1));
      }
    }
    if (projectionIndex > 0 && position < projections[projectionIndex - 1]!.end) {
      // A projected item can share its start with the enclosing list. Visit
      // later siblings without re-emitting this item's original code nodes.
      if ("children" in node && (node.position?.end.offset ?? 0) > projections[projectionIndex - 1]!.end) node.children.forEach(visit);
      return;
    }
    if (node.type === "code" && (node.lang === "mermaid" || node.lang === "plantuml")) {
      fences.push({
        language: node.lang, source: node.value,
        startLine: lineOffset + node.position!.start.line, endLine: lineOffset + node.position!.end.line,
      });
    } else if ("children" in node) node.children.forEach(visit);
  }
  nodes.forEach(visit);
  return fences;
}

/** Physical lines identify each occurrence even when the editor strips list prefixes. */
export function markdownDiagramFences(body: string, derived?: DocumentSourceBlock["sourceDiagrams"]) {
  if (!hasCodeFence(body)) return [];
  if (derived?.body === body) return derived.fences;
  const nodes = fromMarkdown(body).children;
  return renderedDiagramFences(body, nodes, diagramBlockMathRanges(body, nodes));
}

/** Visit rendered fences, including legacy Markdown and typed column children. */
export function documentSourceDiagrams(source: DocumentSource) {
  const diagrams: { blockId: string; language: "mermaid" | "plantuml"; source: string }[] = [];
  function markdown(body: string, blockId: string, derived?: DocumentSourceBlock["sourceDiagrams"]) {
    for (const { language, source } of markdownDiagramFences(body, derived)) {
      diagrams.push({ blockId, language, source });
    }
  }
  function visit(current: DocumentSource) {
    markdown(current.preamble, "");
    for (const block of current.blocks) {
      if (block.readOnly) continue;
      if (block.columns) block.columns.forEach(column => visit(column.source));
      else markdown(block.content, block.id, block.sourceDiagrams);
    }
  }
  visit(source);
  return diagrams;
}

/** Rewrite descendants first, preserving JSON fields and untouched block bytes. */
export function mapDocumentBlocks(body: string, transform: (block: DocumentSourceBlock) => string): string {
  return mapParsedDocumentBlocks(parseDocumentSource(body), transform);
}

function mapParsedDocumentBlocks(source: DocumentSource, transform: (block: DocumentSourceBlock) => string): string {
  return source.preamble + source.blocks.map((block) => {
    if (block.columns && block.payload) {
      let payload = block.payload;
      block.columns.forEach((column, index) => {
        const next = mapParsedDocumentBlocks(column.source, transform);
        if (next !== column.body) payload = applyEdits(payload, modify(payload, ["columns", index, "body"], next, {}));
      });
      if (payload !== block.payload) {
        const raw = documentBlock(block.id, documentFence(block.kind, payload));
        block = parseDocumentSource(documentSourceHeader + "\n\n" + raw).blocks[0]!;
      }
    }
    return transform(block);
  }).join("");
}

export function encodeDocumentSource(source: DocumentSource): string {
  return source.preamble + source.blocks.map((block) => block.raw).join("");
}

export function documentFence(language: string, payload: string): string {
  let longest = 2;
  for (const match of payload.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  const fence = "`".repeat(longest + 1);
  return fence + language + "\n" + payload.replace(/\n$/, "") + "\n" + fence + "\n";
}

export function documentBlock(id: string, content: string): string {
  if (!uuid.test(id)) throw new DocumentSourceError("invalid block ID", id);
  return "<!-- multica:block " + id + " -->\n" + content.replace(/\n*$/, "") + "\n\n";
}
