import { fromMarkdown } from "mdast-util-from-markdown";
import { markdownSourceRanges } from "./markdown-ranges";
import { markdownHeadings, headingMarker } from "./markdown-headings";
export { markdownHeadings, headingMarker, headingIdFromMarker } from "./markdown-headings";
import { documentBlock, documentFormat, mapDocumentBlocks, documentSourceHeader, parseDocumentSource, type DocumentSource } from "./source";


export function documentHeadings(body: string, source = parseDocumentSource(body)) {
  return documentOutline(body, source, false).headings;
}

// Only a long, editable legacy document needs both projections. Retain the
// original ranges even when heading detection masks a complete display formula.
export function documentOutline(body: string, source: DocumentSource, includeRanges: boolean) {
  const syntax = source.format === 0 && includeRanges ? { nodes: fromMarkdown(body).children, offset: 0 } : undefined;
  const visit = (source: DocumentSource, scope = "", parentScope = ""): (ReturnType<typeof markdownHeadings>[number] & { blockId?: string; index: number; scope: string; parentScope: string })[] => source.blocks.flatMap((block) => block.kind === "markdown"
    ? (block.headings ?? markdownHeadings(block.content)).map((heading, index) => ({ ...heading, blockId: block.id, index, scope, parentScope }))
    : block.columns?.flatMap((column) => visit(column.source, column.id, scope)) ?? []);
  const headings = source.format === 0 ? markdownHeadings(body, syntax).map((heading, index) => ({ ...heading, blockId: undefined, index, scope: "", parentScope: "" })) : visit(source);
  const counts = new Map<string, number>();
  for (const heading of headings) if (heading.id) counts.set(heading.id, (counts.get(heading.id) ?? 0) + 1);
  const seen = new Map<string, number>();
  const resolved = headings.map((heading) => {
    const occurrence = seen.get(heading.text) ?? 0;
    seen.set(heading.text, occurrence + 1);
    return { ...heading, id: heading.id && counts.get(heading.id) === 1 ? heading.id : undefined, occurrence };
  });
  return { headings: resolved, markdownRanges: syntax && markdownSourceRanges(body, syntax) };
}

/** An explicit source upgrade adds identities without reserializing authored Markdown. */
export function ensureDocumentHeadingIds(body: string, nextId = () => crypto.randomUUID()): string {
  const format = documentFormat(body);
  if (format === 0) {
    body = documentSourceHeader + "\n\n" + documentBlock(nextId(), body);
  }
  if (format !== 0 && format !== 1) throw new Error("Unsupported document format");
  const seen = new Set<string>();
  return mapDocumentBlocks(body, (block) => {
    if (block.kind !== "markdown") return block.raw;
    let content = block.content;
    const edits = (block.headings ?? markdownHeadings(content)).flatMap((heading) => {
      if (heading.id && !seen.has(heading.id)) { seen.add(heading.id); return []; }
      const id = nextId(); seen.add(id);
      return [{ start: heading.markerStart ?? heading.start, end: heading.markerEnd ?? heading.start,
        value: headingMarker(id) + (heading.id ? "" : "\n\n") }];
    });
    for (const edit of edits.reverse()) content = content.slice(0, edit.start) + edit.value + content.slice(edit.end);
    return block.raw.slice(0, block.raw.length - block.content.length) + content;
  });
}
