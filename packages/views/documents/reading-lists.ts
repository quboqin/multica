import { fromMarkdown } from "mdast-util-from-markdown";
import type { ListItem, Root, RootContent } from "mdast";
import { blockMathPattern, rootBlockMathRanges } from "@multica/core/documents/block-math";

// GFM has no alphabetic or Roman list marker. Give it an equally wide
// numeric prefix for indentation only, keeping the original label as text.
// Restrict this to paragraph starts with an aligned child or quote.
// GFM accepts up to nine digits, a delimiter and four spaces (14 columns).
const candidate = /^( *)((?:[a-zA-Z]{1,2}|[ivxlcdmIVXLCDM]{3,12})[.)]) (?=\S)/m;

function* orderedItems(nodes: RootContent[]): Generator<ListItem> {
  for (const list of nodes) {
    if (list.type !== "list" || !list.ordered) continue;
    for (const item of list.children) {
      yield item;
      yield* orderedItems(item.children);
    }
  }
}

export function readingLists(body: string, tree?: Root) {
  const lines = new Set<number>();
  if (!candidate.test(body) || !/^ {3,}\S/m.test(body)) return { body, lines };
  const nodes = (tree ?? fromMarkdown(body)).children;
  const math = body.includes("$$") ? rootBlockMathRanges(body, nodes) : [];
  const source = body.split(/(?<=\n)|(?<=\r)(?!\n)/);
  const mark = (index: number, indent: string, width: number) => {
    const marker = "1.".padEnd(Math.min(width, 5)).padStart(width, "0");
    source[index] = indent + marker + " " + source[index]!.slice(indent.length);
    lines.add(index + 1);
  };

  let consumed = 0;
  for (const node of nodes) {
    if (node.type !== "paragraph" || !node.position) continue;
    const { line, offset } = node.position.start;
    if (line <= consumed || offset === undefined || math.some(r => offset >= r.start && offset < r.end)) continue;
    let current = line - 1;
    const indent = candidate.exec(source[current]!)?.[1];
    if (indent === undefined || indent.length > 3) continue;
    // GFM may absorb the next marker as lazy quote text. Only follow
    // siblings aligned with this confirmed start, across indented content.
    const items: { index: number; width: number }[] = [];
    let nested = false;
    while (current < source.length) {
      const match = candidate.exec(source[current]!);
      if (!match || match[1] !== indent) break;
      items.push({ index: current, width: match[2]!.length });
      const width = match[0].length;
      current++;
      while (current < source.length) {
        const value = source[current]!;
        if (value.trim() && !value.startsWith(indent + " ")) break;
        if (value.startsWith(" ".repeat(width)) &&
          (/^(?:>|(?:\d+[.)]|[-+*])[ \t])/.test(value.slice(width)) || candidate.exec(value)?.[1]?.length === width))
          nested = true;
        current++;
      }
    }
    consumed = current;
    if (!nested) continue;
    for (const { index, width } of items) mark(index, indent, width);
  }

  // An indented typed marker may look like code until its parent has
  // a GFM marker. Only promote direct paragraph starts at the item's
  // content column, using the projected tree to exclude literal blocks.
  const projected = lines.size ? source.join("") : body;
  if (!source.some(line => (candidate.exec(line)?.[1]?.length ?? 0) >= 3)) {
    return { body: projected, lines };
  }

  const blocks = lines.size ? fromMarkdown(projected).children : nodes;
  const formulas = lines.size && math.length ? rootBlockMathRanges(projected, blocks) : math;
  const parents = lines.size;
  for (const item of orderedItems(blocks)) {
    const start = item.children[0]?.position?.start;
    if (!item.position || !start || start.line !== item.position.start.line) continue;
    let formulaEnd = 0;
    for (const block of item.children) {
      if (block.type !== "paragraph" || !block.position) continue;
      const { line, column, offset } = block.position.start;
      if (line === start.line || column !== start.column || offset === undefined) continue;
      // Keep a complete expression literal even when its content looks
      // like a new list marker. Use offsets from the same projected tree.
      if (offset < formulaEnd || formulas.some(r => offset >= r.start && offset < r.end)) continue;
      if (projected.startsWith("$$", offset)) {
        const expression = blockMathPattern.exec(projected.slice(offset, item.position.end.offset));
        if (expression) formulaEnd = offset + expression[0].length;
        continue;
      }
      // GFM groups consecutive lettered siblings into one paragraph.
      // Stop at the first continuation that isn't an aligned marker.
      for (let i = line - 1; i < block.position.end.line; i++) {
        const match = candidate.exec(source[i]!);
        if (!match || match[1]!.length !== column - 1) break;
        mark(i, match[1]!, match[2]!.length);
      }
    }
  }
  return { body: lines.size === parents ? projected : source.join(""), lines };
}
