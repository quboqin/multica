// The editor tokenizer, chunk boundaries and outline use the same delimiters.
export const blockMathPattern = /^\$\$[ \t]*(?:\r?\n)?([\s\S]+?)(?:\r?\n)?\$\$(?:\r?\n|$)/;

/** Root formulas can contain HTML-looking text without introducing block IDs. */
export function rootBlockMathRanges(body: string, nodes: readonly MathNode[], positionOffset = 0) {
  const ranges: { start: number; end: number }[] = [];
  const code: { start: number; end: number }[] = [];
  const collect = (node: MathNode) => {
    if (node.type === "inlineCode" && node.position?.start.offset !== undefined && node.position.end.offset !== undefined) {
      code.push({ start: node.position.start.offset - positionOffset, end: node.position.end.offset - positionOffset });
    } else node.children?.forEach(collect);
  };
  if (body.includes("`") && body.includes("$$")) {
    for (const node of nodes) if (node.type === "paragraph" || node.type === "heading") collect(node);
  }
  let codeIndex = 0;
  let nodeIndex = 0;
  for (const start of blockMathStarts(body, nodes, positionOffset)) {
    if (start < (ranges.at(-1)?.end ?? 0)) continue;
    while ((nodes[nodeIndex]?.position?.end.offset ?? Infinity) - positionOffset <= start) nodeIndex++;
    const node = nodes[nodeIndex];
    // Container contents and code/HTML literals have their own parser context.
    if (!node || !["paragraph", "heading"].includes(node.type)
      || start < (node.position?.start.offset ?? Infinity) - positionOffset) continue;
    while (code[codeIndex] && code[codeIndex]!.end <= start) codeIndex++;
    if (code[codeIndex] && code[codeIndex]!.start <= start) continue;
    const match = blockMathPattern.exec(body.slice(start));
    if (!match) break;
    ranges.push({ start, end: start + match[0].length });
  }
  return ranges;
}

type MathNode = {
  type: string;
  position?: { start: { offset?: number }; end: { offset?: number } };
  children?: readonly MathNode[];
};

// The ordered-list tokenizer forces its first text segment into a paragraph;
// only the additional block content is passed back to the block lexer.
function orderedBlockStart(body: string) {
  let offset = 0;
  for (const [index, match] of Array.from(body.matchAll(/[^\n]*(?:\n|$)/g)).entries()) {
    const line = match[0];
    const text = line.trim();
    if (!text || (index > 0 && /^(?:[-+*]\s+|\d+[.)]\s+|#{1,6}(?:\s|$)|>|```|~~~|\$\$|(?:\*\s*){3,}$|(?:_\s*){3,}$)/.test(text))) {
      return offset + body.slice(offset).length - body.slice(offset).trimStart().length;
    }
    offset += line.length;
  }
  return body.length;
}

// Ordered-list continuation differs from CommonMark: any indented line stays
// in the item. Match the editor collector's boundaries from an AST anchor.
function orderedItemEnd(body: string, start: number) {
  let offset = body.indexOf("\n", start);
  if (offset < 0) return body.length;
  offset++;
  let sawBlank = false;
  while (offset < body.length) {
    const newline = body.indexOf("\n", offset);
    const end = newline < 0 ? body.length : newline + 1;
    const line = body.slice(offset, end).replace(/\r?\n$/, "");
    if (/^[ \t]*(?:\d+|[ivxlcdmIVXLCDM]+|[a-zA-Z]{1,2})[.)]\s+/.test(line)) break;
    if (!line.trim()) sawBlank = true;
    else if (!/^[ \t]/.test(line) && (sawBlank || /^(?:#{1,6}(?:\s|$)|[-+*]\s+|```|~~~|\$\$|(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})$)/.test(line))) break;
    offset = end;
  }
  return offset;
}

function blockMathStarts(body: string, nodes: readonly MathNode[], positionOffset: number) {
  const starts = new Set(Array.from(body.matchAll(/^\$\$/gm), match => match.index));
  // marked probes block extension starts with src.slice(1), i.e. one UTF-16
  // code unit at the beginning of a paragraph, not one Unicode code point.
  for (const node of nodes) {
    const absoluteOffset = node.position?.start.offset;
    if (absoluteOffset === undefined || !["paragraph", "heading"].includes(node.type)) continue;
    const offset = absoluteOffset - positionOffset;
    const lineStart = body.lastIndexOf("\n", offset - 1) + 1;
    if (offset > lineStart + 1 || (body.codePointAt(lineStart) ?? 0) > 0xffff) continue;
    if (body.startsWith("$$", lineStart + 1)) starts.add(lineStart + 1);
  }
  return [...starts].sort((a, b) => a - b);
}

/** Each quote/list item has its own delimiter scope, including lazy continuation. */
export function diagramBlockMathRanges(body: string, nodes: readonly MathNode[]) {
  const ranges = rootBlockMathRanges(body, nodes);
  const visit = (node: MathNode) => {
    const start = node.position?.start.offset;
    const originalEnd = node.position?.end.offset;
    if (start === undefined || originalEnd === undefined || start >= body.length || ranges.some(range => start >= range.start && start < range.end)) return;
    if (node.type !== "blockquote" && node.type !== "listItem") {
      node.children?.forEach(visit);
      return;
    }
    let end = originalEnd;
    const orderedStart = node.type === "listItem" && /^(\d{1,9})[.)] +/.test(body.slice(start, end));
    if (orderedStart) end = orderedItemEnd(body, start);
    const raw = body.slice(start, end);
    if (!orderedStart && /^[ >]*\t/m.test(raw)) return;
    const marker = node.type === "listItem" ? /^[*+-]([ ]+|(?=\r?\n|$))/.exec(raw) : null;
    const ordered = node.type === "listItem" ? /^(\d{1,9})[.)] +/.exec(raw) : null;
    // Quote and bullet indentation still require tab-expanded column mapping.
    if (node.type === "listItem" && !marker && !ordered) return;
    const padding = marker ? Math.max(1, marker[1]!.length > 4 ? 1 : marker[1]!.length) : 0;
    const markerWidth = ordered ? ordered[0].length : marker ? marker[0].length - marker[1]!.length + padding : 0;
    const leading = body.slice(body.lastIndexOf("\n", start - 1) + 1, start);
    const indent = (ordered ? ordered[1]!.length + 1 : markerWidth) + (/^ *$/.test(leading) ? leading.length : 0);
    const spans: { local: number; source: number; length: number }[] = [];
    const parts: string[] = [];
    let local = 0;
    let source = start;
    for (const [index, line] of Array.from(raw.matchAll(/[^\n]*(?:\n|$)/g)).entries()) {
      if (!line[0]) continue;
      const text = line[0];
      const whitespace = (ordered ? /^[ \t]*/ : /^ */).exec(text)![0].length;
      const prefix = node.type === "blockquote"
        ? (/^ {0,3}>[ \t]?/.exec(text)?.[0].length ?? 0)
        : index === 0 ? markerWidth : ordered ? Math.min(whitespace, indent) : whitespace >= indent ? indent : text.trim() ? 0 : whitespace;
      const part = text.slice(prefix);
      spans.push({ local, source: source + prefix, length: part.length });
      parts.push(part);
      local += part.length;
      source += text.length;
    }
    const findSpan = (offset: number, original: boolean, endBoundary = false) => {
      let low = 0;
      let high = spans.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        const value = original ? spans[middle]!.source : spans[middle]!.local;
        if (value < offset || (!endBoundary && value === offset)) low = middle + 1;
        else high = middle;
      }
      return spans[Math.max(0, low - 1)]!;
    };
    const toLocal = (offset: number) => {
      const span = findSpan(offset, true);
      return span.local + Math.max(0, Math.min(span.length, offset - span.source));
    };
    const toSource = (offset: number, endBoundary = false) => {
      const span = findSpan(offset, false, endBoundary);
      return span.source + Math.max(0, Math.min(span.length, offset - span.local));
    };
    const nextOrdered = ordered ? /\n *(?:\d+|[ivxlcdmIVXLCDM]+|[a-zA-Z]{1,2})[.)]\s+/.exec(raw) : null;
    const contentEnd = nextOrdered ? toLocal(start + nextOrdered.index + 1) : local;
    // collectOrderedListItems stops before another ordered marker, even when
    // it is nested. Its child items are tokenized separately.
    if (ordered) {
      for (const child of node.children ?? []) if (child.type === "list") visit(child);
    }
    const normalized = parts.join("").slice(0, contentEnd);
    const blockStart = ordered ? orderedBlockStart(normalized) : 0;
    const mapNode = (child: MathNode): MathNode => ({
      type: child.type,
      position: child.position && {
        start: { offset: Math.max(0, toLocal(child.position.start.offset ?? start) - blockStart) },
        end: { offset: Math.max(0, toLocal(child.position.end.offset ?? end) - blockStart) },
      },
      children: child.children?.map(mapNode),
    });
    if (!spans.length) return;
    const content = ordered ? normalized.slice(blockStart).trimEnd() : normalized;
    const contextNodes = [...(node.children ?? [])];
    if (orderedStart && end > originalEnd) {
      contextNodes.push(...nodes.filter(other => (other.position?.start.offset ?? -1) >= originalEnd
        && (other.position?.start.offset ?? Infinity) < end));
    }
    for (const range of diagramBlockMathRanges(content, contextNodes.map(mapNode))) {
      ranges.push({ start: toSource(range.start + blockStart), end: toSource(range.end + blockStart, true) });
    }
  };
  nodes.forEach(visit);
  return ranges.sort((a, b) => a.start - b.start);
}
