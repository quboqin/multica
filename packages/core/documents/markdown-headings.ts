import { fromMarkdown } from "mdast-util-from-markdown";
import { blockMathPattern, rootBlockMathRanges } from "./block-math";

const marker = /^<!-- multica:heading ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) -->$/i;
export const headingIdFromMarker = (value: string): string | undefined => marker.exec(value.trim())?.[1]?.toLowerCase();
export const headingMarker = (id: string) => `<!-- multica:heading ${id} -->`;

export function markdownHeadings(body: string, syntax?: { nodes: ReturnType<typeof fromMarkdown>["children"]; offset: number }) {
  const nodes = syntax?.nodes ?? fromMarkdown(body).children;
  let positionBase = syntax?.offset ?? 0;
  const literals = nodes.filter((node) => node.type === "code" || node.type === "html");
  let literalIndex = 0;
  let end = 0;
  const parts: string[] = [];
  const starts = new Set([...Array.from(body.matchAll(/^\$\$/gm), match => match.index),
    ...rootBlockMathRanges(body, nodes, positionBase).map(range => range.start)]);
  for (const start of [...starts].sort((a, b) => a - b)) {
    if (start < end) continue;
    while (literals[literalIndex] && literals[literalIndex]!.position!.end.offset! - positionBase <= start) literalIndex++;
    if (literals[literalIndex] && start >= literals[literalIndex]!.position!.start.offset! - positionBase) continue;
    const match = blockMathPattern.exec(body.slice(start));
    if (!match) continue;
    // Mask only a complete formula. Preserve offsets and let CommonMark parse
    // the remaining headings, including setext headings and their markers.
    parts.push(body.slice(end, start), match[0].replace(/[^\r\n]/g, " "));
    end = start + match[0].length;
  }
  const masked = parts.length ? parts.join("") + body.slice(end) : body;
  const children = masked === body ? nodes : fromMarkdown(masked).children;
  if (masked !== body) positionBase = 0;
  const text = (node: unknown): string => {
    const value = node as { value?: string; alt?: string; children?: unknown[] };
    return value.children?.map(text).join("") ?? value.value ?? value.alt ?? "";
  };
  return children.flatMap((node, index) => {
    if (node.type !== "heading") return [];
    const previous = children[index - 1];
    const id = previous?.type === "html" ? headingIdFromMarker(previous.value) : undefined;
    return [{ level: node.depth, text: text(node), start: node.position!.start.offset! - positionBase, id,
      markerStart: id ? previous!.position!.start.offset! - positionBase : undefined,
      markerEnd: id ? previous!.position!.end.offset! - positionBase : undefined }];
  });
}

