import { fromMarkdown } from "mdast-util-from-markdown";
import type { Blockquote, ListItem, Root, RootContent } from "mdast";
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

// A marker after a quote may be parsed as lazy continuation text. Only
// examine physical line starts in plain text, never the inside of a span.
function* quoteContinuations(quote: Blockquote, column: number) {
  for (const part of quote.children) {
    if (part.type !== "paragraph") continue;
    for (const node of part.children) {
      if (node.type !== "text" || !node.position) continue;
      const { start, end } = node.position;
      const first = start.column <= column ? start.line : start.line + 1;
      for (let line = first; line <= end.line; line++) yield line - 1;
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

  const markChild = (index: number, column: number) => {
    const match = candidate.exec(source[index]!);
    if (!match || match[1]!.length !== column - 1) return;
    mark(index, match[1]!, match[2]!.length);
    return match[0].length + 1;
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
  let projected = lines.size ? source.join("") : body;
  // Each pass exposes one more typed level to GFM. Bound the work to
  // children and grandchildren and stop once no candidate can change.
  for (let depth = 0; depth < 2; depth++) {
    if (!source.some(line => (candidate.exec(line)?.[1]?.length ?? 0) >= 3)) break;
    const blocks = lines.size ? fromMarkdown(projected).children : nodes;
    const formulas = lines.size && math.length ? rootBlockMathRanges(projected, blocks) : math;
    const before = lines.size;
    for (const item of orderedItems(blocks)) {
      const start = item.children[0]?.position?.start;
      if (!item.position || !start || start.line !== item.position.start.line) continue;
      let formulaEnd = 0;
      let childColumn: number | undefined;
      for (const block of item.children) {
        if (block.type === "blockquote" && block.position && (block.position.start.offset ?? 0) >= formulaEnd) {
          const quoteColumn = block.position.start.column;
          if (quoteColumn === childColumn) {
            for (const i of quoteContinuations(block, start.column)) {
              childColumn = markChild(i, start.column) ?? childColumn;
            }
            continue;
          }
          // A wide prefix can hide the quote inside paragraph text until
          // the item itself has a GFM marker. Its peers align with that marker.
          if (lines.has(start.line) && quoteColumn === start.column) {
            const column = item.position.start.column;
            for (const i of quoteContinuations(block, column)) markChild(i, column);
          }
        }
        childColumn = undefined;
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
          const next = markChild(i, column);
          if (!next) break;
          childColumn = next;
        }
      }
    }
    if (lines.size === before) break;
    projected = source.join("");
  }
  return { body: projected, lines };
}
