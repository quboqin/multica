import { fromMarkdown } from "mdast-util-from-markdown";

const marker = /^<!-- multica:heading ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) -->$/i;
export const headingIdFromMarker = (value: string): string | undefined => marker.exec(value.trim())?.[1]?.toLowerCase();
export const headingMarker = (id: string) => `<!-- multica:heading ${id} -->`;

export function markdownHeadings(body: string, syntax?: { nodes: ReturnType<typeof fromMarkdown>["children"]; offset: number }) {
  const nodes = syntax?.nodes ?? fromMarkdown(body).children;
  let positionBase = syntax?.offset ?? 0;
  const code = nodes.filter((node) => node.type === "code");
  let offset = 0;
  let codeIndex = 0;
  let math = false;
  const masked = body.split(/(?<=\n)/).map((line) => {
    while (code[codeIndex] && code[codeIndex]!.position!.end.offset! - positionBase <= offset) codeIndex++;
    const inCode = !!code[codeIndex] && offset >= code[codeIndex]!.position!.start.offset! - positionBase;
    offset += line.length;
    const boundary = !inCode && /^\s{0,3}\$\$\s*$/.test(line.trimEnd());
    const hide = math || boundary;
    if (boundary) math = !math;
    return hide ? line.replace(/[^\r\n]/g, " ") : line;
  }).join("");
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

