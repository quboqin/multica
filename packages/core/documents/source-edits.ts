import type { Edit, Node } from "jsonc-parser";

export function replaceNode(node: Node, value: unknown): Edit {
  return {
    offset: node.offset,
    length: node.length,
    content: JSON.stringify(value),
  };
}

/** Apply disjoint edits against the original offsets, copying each untouched span once. */
export function applySourceEdits(raw: string, edits: Edit[]): string {
  const parts: string[] = [];
  let offset = 0;
  for (const edit of edits.sort((a, b) => a.offset - b.offset)) {
    parts.push(raw.slice(offset, edit.offset), edit.content);
    offset = edit.offset + edit.length;
  }
  parts.push(raw.slice(offset));
  return parts.join("");
}
