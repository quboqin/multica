import { fromMarkdown } from "mdast-util-from-markdown";
import { columns, taskChildColumns } from "../editor/utils/list-columns";
import type { Blockquote, ListItem, Root, RootContent } from "mdast";
import { blockMathPattern, rootBlockMathRanges } from "@multica/core/documents/block-math";

// GFM has no alphabetic or Roman list marker. Give it an equally wide
// numeric prefix for indentation only, keeping the original label as text.
// Restrict this to paragraph starts with an aligned child, quote or code block.
// GFM accepts up to nine digits, a delimiter and four spaces (14 columns).
const candidate = /^( *)((?:[a-zA-Z]{1,2}|[ivxlcdmIVXLCDM]{3,12})[.)])([ \t]{1,4})(?=\S)/m;

function typedStart(line: string) {
  const match = candidate.exec(line);
  if (!match) return;
  const indent = match[1]!;
  const label = match[2]!;
  const separator = match[3]!;
  // Tabs advance from the physical column, including ancestor indentation.
  // As in the editor, a gap wider than four contributes one structural column.
  const gap = separator.includes("\t")
    ? columns(match[0]) - indent.length - label.length
    : separator.length;
  const width = label.length + (gap <= 4 ? gap : 1);
  if (width > 14) return;
  return { indent, width, label, separator };
}

// The bullet lexer removes ancestor columns before the ordered tokenizer
// sees its source. Resolve separators on confirmed list lines before that
// happens, leaving tabs inside code and other literal content untouched.
export function editorListColumns(raw: string) {
  const body = taskChildColumns(raw);
  if (!/[.)] {0,3}\t/.test(body)) return body;
  const { lines } = readingLists(body);
  if (!lines.size) return body;
  const source = body.split(/(?<=\n)|(?<=\r)(?!\n)/);
  for (const line of lines) {
    const value = source[line - 1]!;
    const match = typedStart(value);
    if (!match?.separator.includes("\t")) continue;
    const { indent, label, width, separator } = match;
    source[line - 1] = indent + label + " ".repeat(width - label.length)
      + value.slice(indent.length + label.length + separator.length);
  }
  return source.join("");
}

function* listItems(nodes: RootContent[]): Generator<ListItem> {
  for (const list of nodes) {
    if (list.type !== "list") continue;
    for (const item of list.children) {
      yield item;
      yield* listItems(item.children);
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
  if (!candidate.test(body) || !/^ {2,}\S/m.test(body)) return { body, lines };
  const nodes = (tree ?? fromMarkdown(body)).children;
  const math = body.includes("$$") ? rootBlockMathRanges(body, nodes) : [];
  const source = body.split(/(?<=\n)|(?<=\r)(?!\n)/);
  const mark = (index: number, indent: string, width: number) => {
    // Count all separator spaces in the content column. Reserve the
    // final one for the gap before the original, unmodified label.
    const marker = "1.".padEnd(Math.min(width - 1, 5)).padStart(width - 1, "0");
    source[index] = indent + marker + " " + source[index]!.slice(indent.length);
    lines.add(index + 1);
  };

  const markChild = (index: number, column: number) => {
    const match = typedStart(source[index]!);
    if (!match || match.indent.length !== column - 1) return;
    mark(index, match.indent, match.width);
    return match.indent.length + match.width + 1;
  };

  let consumed = 0;
  for (const node of nodes) {
    if (node.type !== "paragraph" || !node.position) continue;
    const { line, offset } = node.position.start;
    if (line <= consumed || offset === undefined || math.some(r => offset >= r.start && offset < r.end)) continue;
    let current = line - 1;
    const indent = typedStart(source[current]!)?.indent;
    if (indent === undefined || indent.length > 3) continue;
    // GFM may absorb the next marker as lazy quote text. Only follow
    // siblings aligned with this confirmed start, across indented content.
    const items: { index: number; width: number }[] = [];
    let nested = false;
    while (current < source.length) {
      const match = typedStart(source[current]!);
      if (!match || match.indent !== indent) break;
      items.push({ index: current, width: match.width });
      const width = match.indent.length + match.width;
      current++;
      while (current < source.length) {
        const value = source[current]!;
        if (value.trim() && !value.startsWith(indent + " ")) break;
        if (value.startsWith(" ".repeat(width))) {
          const rest = value.slice(width);
          if (/^(?:>|(?:\d+[.)]|[-+*])[ \t])/.test(rest) || typedStart(value)?.indent.length === width ||
              /^ {0,3}(?:`{3,}|~{3,})/.test(rest) ||
              (!source[current - 1]!.trim() && /^ {4,}\S/.test(rest))) nested = true;
        }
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
    if (!source.some(line => (typedStart(line)?.indent.length ?? 0) >= 2)) break;
    const blocks = lines.size ? fromMarkdown(projected).children : nodes;
    const formulas = lines.size && math.length ? rootBlockMathRanges(projected, blocks) : math;
    const before = lines.size;
    for (const item of listItems(blocks)) {
      const start = item.children[0]?.position?.start;
      if (!item.position || !start || start.line !== item.position.start.line) continue;
      // GFM removes the task checkbox from the paragraph but it is not
      // structural indentation. Use the bullet and its actual padding.
      const marker = item.position.start;
      const bullet = /^[-+*] {1,4}/.exec(source[marker.line - 1]!.slice(marker.column - 1));
      const contentColumn = bullet ? marker.column + bullet[0].length : start.column;
      let formulaEnd = 0;
      let childColumn: number | undefined;
      for (const block of item.children) {
        if (block.type === "blockquote" && block.position && (block.position.start.offset ?? 0) >= formulaEnd) {
          const quoteColumn = block.position.start.column;
          if (quoteColumn === childColumn) {
            for (const i of quoteContinuations(block, contentColumn)) {
              childColumn = markChild(i, contentColumn) ?? childColumn;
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
        if (line === start.line || column !== contentColumn || offset === undefined) continue;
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
