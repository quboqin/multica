import { fromMarkdown } from "mdast-util-from-markdown";
import { rootBlockMathRanges } from "./block-math";

export interface MarkdownSourceRange { start: number; end: number }
type ReferenceNode = { type: string; identifier?: string; children?: readonly ReferenceNode[] };

// An unclosed fence's last source line can itself be a shorter fence.
export function closesMarkdownFence(opening: string, last: string): boolean {
  const marker = /^[ \t]*(~{3,}|`{3,})/.exec(opening)?.[1];
  const closing = /^[ \t]*(~{3,}|`{3,})[ \t]*$/.exec(last)?.[1];
  return !!marker && !!closing && closing.startsWith(marker);
}

/** Root blocks and document-scoped references that must not be split apart. */
export function markdownSourceRanges(body: string, syntax?: { nodes: ReturnType<typeof fromMarkdown>["children"]; offset: number }): MarkdownSourceRange[] {
  // Plain prose needs no container or reference boundary scan.
  if (!body.includes("$$") && !/[>*+<`~\t-]|\[|[0-9][.)]| {4}/.test(body)) return [];
  const nodes = syntax?.nodes ?? fromMarkdown(body).children;
  const offset = syntax?.offset ?? 0;
  const references = new Map<string, MarkdownSourceRange>();
  const ranges = nodes.flatMap(node => {
    const nodeStart = node.position?.start.offset, nodeEnd = node.position?.end.offset;
    if (nodeStart === undefined || nodeEnd === undefined) return [];
    const start = nodeStart - offset, end = nodeEnd - offset;
    const visit = (child: ReferenceNode) => {
      if ((child.type === "definition" || child.type === "linkReference" || child.type === "imageReference") && child.identifier !== undefined) {
        const previous = references.get(child.identifier);
        references.set(child.identifier, { start: previous?.start ?? start, end });
      }
      child.children?.forEach(visit);
    };
    visit(node);
    return [{ start, end }];
  });
  return [...ranges, ...references.values(), ...rootBlockMathRanges(body, nodes, offset)];
}
