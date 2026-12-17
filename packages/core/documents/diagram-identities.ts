import { type Edit, findNodeAtLocation, parseTree } from "jsonc-parser";
import { applySourceEdits, replaceNode } from "./source-edits";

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
    edits.push(replaceNode(node, next));
  });
  return applySourceEdits(raw, edits);
}
