import { fromMarkdown } from "mdast-util-from-markdown";
import { documentBlock, mapDocumentBlocks, documentSourceHeader, parseDocumentSource, type DocumentSource } from "./source";

const marker = /^<!-- multica:heading ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) -->$/i;
export const headingIdFromMarker = (value: string): string | undefined => marker.exec(value.trim())?.[1]?.toLowerCase();
export const headingMarker = (id: string) => `<!-- multica:heading ${id} -->`;

export function markdownHeadings(body: string) {
  const parsed = fromMarkdown(body);
  const code = parsed.children.filter((node) => node.type === "code");
  let offset = 0;
  let codeIndex = 0;
  let math = false;
  const masked = body.split(/(?<=\n)/).map((line) => {
    while (code[codeIndex] && code[codeIndex]!.position!.end.offset! <= offset) codeIndex++;
    const inCode = !!code[codeIndex] && offset >= code[codeIndex]!.position!.start.offset!;
    offset += line.length;
    const boundary = !inCode && /^\s{0,3}\$\$\s*$/.test(line.trimEnd());
    const hide = math || boundary;
    if (boundary) math = !math;
    return hide ? line.replace(/[^\r\n]/g, " ") : line;
  }).join("");
  const children = masked === body ? parsed.children : fromMarkdown(masked).children;
  const text = (node: unknown): string => {
    const value = node as { value?: string; alt?: string; children?: unknown[] };
    return value.children?.map(text).join("") ?? value.value ?? value.alt ?? "";
  };
  return children.flatMap((node, index) => {
    if (node.type !== "heading") return [];
    const previous = children[index - 1];
    const id = previous?.type === "html" ? headingIdFromMarker(previous.value) : undefined;
    return [{ level: node.depth, text: text(node), start: node.position!.start.offset!, id,
      markerStart: id ? previous!.position!.start.offset! : undefined,
      markerEnd: id ? previous!.position!.end.offset! : undefined }];
  });
}

export function documentHeadings(body: string) {
  const source = parseDocumentSource(body);
  const visit = (source: DocumentSource, scope = "", parentScope = ""): (ReturnType<typeof markdownHeadings>[number] & { blockId?: string; index: number; scope: string; parentScope: string })[] => source.blocks.flatMap((block) => block.kind === "markdown"
    ? markdownHeadings(block.content).map((heading, index) => ({ ...heading, blockId: block.id, index, scope, parentScope }))
    : block.columns?.flatMap((column) => visit(column.source, column.id, scope)) ?? []);
  const headings = source.format === 0 ? markdownHeadings(body).map((heading, index) => ({ ...heading, blockId: undefined, index, scope: "", parentScope: "" })) : visit(source);
  const counts = new Map<string, number>();
  for (const heading of headings) if (heading.id) counts.set(heading.id, (counts.get(heading.id) ?? 0) + 1);
  const seen = new Map<string, number>();
  return headings.map((heading) => {
    const occurrence = seen.get(heading.text) ?? 0;
    seen.set(heading.text, occurrence + 1);
    return { ...heading, id: heading.id && counts.get(heading.id) === 1 ? heading.id : undefined, occurrence };
  });
}

/** An explicit source upgrade adds identities without reserializing authored Markdown. */
export function ensureDocumentHeadingIds(body: string, nextId = () => crypto.randomUUID()): string {
  let source = parseDocumentSource(body);
  if (source.format === 0) {
    body = documentSourceHeader + "\n\n" + documentBlock(nextId(), body);
    source = parseDocumentSource(body);
  }
  if (source.format !== 1) throw new Error("Unsupported document format");
  const seen = new Set<string>();
  return mapDocumentBlocks(body, (block) => {
    if (block.kind !== "markdown") return block.raw;
    let content = block.content;
    const edits = markdownHeadings(content).flatMap((heading) => {
      if (heading.id && !seen.has(heading.id)) { seen.add(heading.id); return []; }
      const id = nextId(); seen.add(id);
      return [{ start: heading.markerStart ?? heading.start, end: heading.markerEnd ?? heading.start,
        value: headingMarker(id) + (heading.id ? "" : "\n\n") }];
    });
    for (const edit of edits.reverse()) content = content.slice(0, edit.start) + edit.value + content.slice(edit.end);
    return block.raw.slice(0, block.raw.length - block.content.length) + content;
  });
}
