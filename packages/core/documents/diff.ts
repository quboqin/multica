import { fromMarkdown } from "mdast-util-from-markdown";
import { parseDocumentSource, type DocumentSourceBlock } from "./source";
import { sequenceChanges } from "./sequence-merge";

export interface DocumentBlockDifference {
  id: string;
  left?: string;
  right?: string;
  leftBlock?: DocumentSourceBlock;
  rightBlock?: DocumentSourceBlock;
  change: "unchanged" | "added" | "removed" | "modified" | "moved";
}

/** Historical sources are compared verbatim, including formulas and unknown fields. */
export function compareDocumentSources(left: string, right: string): DocumentBlockDifference[] {
  const a = parseDocumentSource(left), b = parseDocumentSource(right);
  if (a.format === 1 && b.format === 1) {
    const key = (block: DocumentSourceBlock) => block.id.toLowerCase();
    const byLeft = new Map(a.blocks.map((block) => [key(block), block]));
    const byRight = new Map(b.blocks.map((block) => [key(block), block]));
    const commonLeft = a.blocks.filter((block) => byRight.has(key(block))).map(key);
    const commonRight = b.blocks.filter((block) => byLeft.has(key(block))).map(key);
    const moved = new Set(commonLeft.filter((id, index) => commonRight[index] !== id));
    const rows: DocumentBlockDifference[] = a.blocks.map((block) => {
      const other = byRight.get(key(block));
      return { id: key(block), left: block.content, right: other?.content, leftBlock: block, rightBlock: other,
        change: !other ? "removed" : block.content !== other.content ? "modified" : moved.has(key(block)) ? "moved" : "unchanged" };
    });
    for (const block of b.blocks) if (!byLeft.has(key(block))) rows.push({ id: key(block), right: block.content, rightBlock: block, change: "added" });
    return rows;
  }
  const blocks = (body: string) => fromMarkdown(body).children.map((node) => body.slice(node.position!.start.offset!, node.position!.end.offset!));
  const oldBlocks = blocks(left), newBlocks = blocks(right);
  const rows: DocumentBlockDifference[] = [];
  let cursor = 0;
  for (const hunk of sequenceChanges(oldBlocks, newBlocks)) {
    for (; cursor < hunk.start; cursor++) rows.push({ id: `old-${cursor}`, left: oldBlocks[cursor], right: oldBlocks[cursor], change: "unchanged" });
    // Legacy blocks have no identity; do not invent identity for ambiguous edits.
    for (; cursor < hunk.end; cursor++) rows.push({ id: `old-${cursor}`, left: oldBlocks[cursor], change: "removed" });
    hunk.values.forEach((value, i) => rows.push({ id: `new-${hunk.start}-${i}`, right: value, change: "added" }));
  }
  for (; cursor < oldBlocks.length; cursor++) rows.push({ id: `old-${cursor}`, left: oldBlocks[cursor], right: oldBlocks[cursor], change: "unchanged" });
  return rows;
}
