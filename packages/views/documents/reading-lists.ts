import { fromMarkdown } from "mdast-util-from-markdown";
import type { Root } from "mdast";
import { rootBlockMathRanges } from "@multica/core/documents/block-math";

// GFM has no alphabetic or Roman list marker. Give it an equally wide
// numeric prefix for indentation only, keeping the original label as text.
// Restrict this to paragraph starts with an aligned child or quote.
// GFM accepts up to nine digits, a delimiter and four spaces (14 columns).
const candidate = /^( {0,3})((?:[a-zA-Z]{1,2}|[ivxlcdmIVXLCDM]{3,12})[.)]) (?=\S)/m;

export function readingLists(body: string, tree?: Root) {
  const lines = new Set<number>();
  if (!candidate.test(body) || !/^ {3,}(?:>|(?:\d+[.)]|[-+*])[ \t])/m.test(body)) return { body, lines };
  const nodes = (tree ?? fromMarkdown(body)).children;
  const math = body.includes("$$") ? rootBlockMathRanges(body, nodes) : [];
  const source = body.split(/(?<=\n)|(?<=\r)(?!\n)/);
  let consumed = 0;
  for (const node of nodes) {
    if (node.type !== "paragraph" || !node.position) continue;
    const { line, offset } = node.position.start;
    if (line <= consumed || offset === undefined || math.some(r => offset >= r.start && offset < r.end)) continue;
    let current = line - 1;
    const indent = candidate.exec(source[current]!)?.[1];
    if (indent === undefined) continue;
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
        if (value.startsWith(" ".repeat(width)) && /^(?:>|(?:\d+[.)]|[-+*])[ \t])/.test(value.slice(width)))
          nested = true;
        current++;
      }
    }
    consumed = current;
    if (!nested) continue;
    for (const { index, width } of items) {
      const first = source[index]!;
      const marker = "1.".padEnd(Math.min(width, 5)).padStart(width, "0");
      source[index] = indent + marker + " " + first.slice(indent.length);
      lines.add(index + 1);
    }
  }
  return { body: lines.size ? source.join("") : body, lines };
}
