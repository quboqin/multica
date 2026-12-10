// The editor tokenizer, chunk boundaries and outline use the same delimiters.
export const blockMathPattern = /^\$\$[ \t]*(?:\r?\n)?([\s\S]+?)(?:\r?\n)?\$\$(?:\r?\n|$)/;

/** Root formulas can contain HTML-looking text without introducing block IDs. */
export function rootBlockMathRanges(body: string, nodes: readonly {
  type: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
}[]) {
  const ranges: { start: number; end: number }[] = [];
  let nodeIndex = 0;
  for (const candidate of body.matchAll(/^\$\$/gm)) {
    const start = candidate.index;
    if (start < (ranges.at(-1)?.end ?? 0)) continue;
    while ((nodes[nodeIndex]?.position?.end.offset ?? Infinity) <= start) nodeIndex++;
    const node = nodes[nodeIndex];
    // Container contents and code/HTML literals have their own parser context.
    if (!node || !["paragraph", "heading"].includes(node.type)
      || start < (node.position?.start.offset ?? Infinity)) continue;
    const match = blockMathPattern.exec(body.slice(start));
    if (!match) break;
    ranges.push({ start, end: start + match[0].length });
  }
  return ranges;
}
