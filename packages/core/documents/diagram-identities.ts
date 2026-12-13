import { type Edit, findNodeAtLocation, parseTree } from "jsonc-parser";

type ReplaceIdentity = (path: (string | number)[], id: string) => void;

/** Both diagram formats supply disjoint string fields from a validated source. */
export function rewriteDiagramIdentities(
  raw: string,
  collect: (replaceId: ReplaceIdentity) => void,
): string {
  const root = parseTree(raw)!;
  const edits: Edit[] = [];
  collect((path, next) => {
    const node = findNodeAtLocation(root, path)!;
    edits.push({ offset: node.offset, length: node.length, content: JSON.stringify(next) });
  });
  // Identity fields are disjoint. Copy intervening source once, in source order.
  const chunks: string[] = [];
  let cursor = 0;
  for (const edit of edits.sort((a, b) => a.offset - b.offset)) {
    chunks.push(raw.slice(cursor, edit.offset), edit.content);
    cursor = edit.offset + edit.length;
  }
  chunks.push(raw.slice(cursor));
  return chunks.join("");
}
