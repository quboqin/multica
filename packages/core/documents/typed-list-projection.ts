import { closesMarkdownFence } from "./markdown-ranges";
import { fromMarkdown } from "mdast-util-from-markdown";

const marker = /^([ \t]*)(\d+|[ivxlcdmIVXLCDM]+|[a-zA-Z]{1,2})[.)]([ \t]+)(.*)$/;
const interrupt = /^(?:#{1,6}(?:\s|$)|[-+*]\s+|```|~~~|\$\$|(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})$)/;
const block = /^(?:[-+*]\s+|(?:\d+|[ivxlcdmIVXLCDM]+|[a-zA-Z]{1,2})[.)]\s+|#{1,6}(?:\s|$)|>|```|~~~|\$\$|(?:\*\s*){3,}$|(?:_\s*){3,}$)/;

type ProjectedBody = { content: string; firstLine: number };

// Resolve separator tabs at the physical marker column, before removing
// any bullet prefix. More than four columns contribute one list column.
function separatorWidth(match: RegExpExecArray) {
  const gap = match[3]!;
  if (gap.length > 4) return 1;
  if (!gap.includes("\t")) return gap.length;
  let column = 0;
  for (const ch of match[1]!) column += ch === "\t" ? 4 - column % 4 : 1;
  column += match[2]!.length + 1;
  let width = 0;
  for (const ch of gap) width += ch === "\t" ? 4 - (column + width) % 4 : 1;
  return width <= 4 ? width : 1;
}

// Four separator columns hide block boundaries from the list collector.
// Identify direct delimiters at the item's content column, leaving the
// projected source (including leading whitespace) inside fences intact.
function rebaseWideBlocks(lines: string[]) {
  if (!lines.some(line => /^ {4,7}(?:>|~{3,}|`{3,})/.test(line))) return;
  const relative = lines.map(line => line.replace(/^ {4}/, ""));
  for (const block of fromMarkdown(relative.join("\n")).children) {
    if (!block.position) continue;
    const start = block.position.start.line - 1;
    const end = block.position.end.line - 1;
    if (block.type === "blockquote") {
      for (let i = start; i <= end; i++) {
        if (/^ {4,7}>/.test(lines[i]!)) lines[i] = relative[i]!;
      }
    } else if (block.type === "code" && (block.lang === "mermaid" || block.lang === "plantuml")) {
      // Only the first opener loses its indent to the collector's trim.
      // Later fences consume the same separator as their source lines.
      if (start > 0) {
        for (let i = start; i <= end; i++) lines[i] = relative[i]!;
        continue;
      }
      lines[start] = relative[start]!;
      const closing = relative[end]!;
      if (end > start && /^ {0,3}[~`]/.test(closing) && closesMarkdownFence(relative[start]!, closing)) {
        lines[end] = closing;
      }
    }
  }
}

/** Project only AST-confirmed block starts into the editor's typed-list lexer view. */
export function typedListProjections(body: string, nodes: ReturnType<typeof fromMarkdown>["children"]) {
  const projections: { start: number; end: number; bodies: ProjectedBody[] }[] = [];
  for (const node of nodes) {
    if ((node.position?.start.offset ?? -1) < (projections.at(-1)?.end ?? 0)) continue;
    if (node.type === "blockquote" || (node.type === "list" && !node.ordered)) {
      const containers = node.type === "list" ? node.children : [node];
      for (const container of containers) {
        if (!hasTypedEntry(body, container)) continue;
        const start = container.position?.start.offset;
        const end = container.position?.end.offset;
        if (start === undefined || end === undefined) continue;
        const lines = body.slice(start, end).replace(/\r\n?/g, "\n").split("\n");
        const firstLine = container.position!.start.line;
        if (container.type === "blockquote") {
          const content = lines.map(line => line.replace(/^ {0,3}>[ \t]?/, "")).join("\n");
          projections.push({ start, end, bodies: [{ content, firstLine }] });
        } else {
          const prefix = /^[*+-]( +)/.exec(lines[0]!);
          if (!prefix || prefix[1]!.length > 4) continue;
          const indent = prefix[0].length + (container.position!.start.column - 1);
          // Marker-like lines in a fenced example retain the collector's
          // literal tab expansion. Only adjust actual paragraph starts.
          const starts = new Set(container.children.flatMap(child =>
            child.type === "paragraph" && child.position ? [child.position.start.line - firstLine] : []));
          const content = lines.map((line, i) => {
            if (i === 0) return line.slice(prefix[0].length);
            // Marked otherwise expands every tab to four spaces.
            const child = line.includes("\t") && starts.has(i) && marker.exec(line);
            if (child && child[1]!.length === indent && child[3]!.includes("\t")) {
              const end = indent + child[2]!.length + 1;
              line = line.slice(0, end) + " ".repeat(separatorWidth(child)) + child[4]!;
            }
            const expanded = line.replace(/\t/g, "    ");
            return !line.trim() || expanded.search(/\S/) >= indent ? expanded.slice(indent) : line;
          }).join("\n");
          projections.push({ start, end, bodies: [{ content, firstLine }] });
        }
      }
      continue;
    }
    if (node.type !== "paragraph" && !(node.type === "list" && node.ordered)) continue;
    const position = node.position?.start.offset;
    if (position === undefined) continue;
    const start = body.lastIndexOf("\n", position - 1) + 1;
    if (start < (projections.at(-1)?.end ?? 0) || !/^ {0,3}$/.test(body.slice(start, position))) continue;
    const lineAt = (offset: number) => {
      const end = body.indexOf("\n", offset);
      return body.slice(offset, end < 0 ? body.length : end).replace(/\r$/, "");
    };
    const first = marker.exec(lineAt(start));
    if (!first) continue;
    let consumed = start;
    let lineNumber = node.position!.start.line;
    const bodies: ProjectedBody[] = [];
    while (consumed < body.length) {
      const match = marker.exec(lineAt(consumed));
      if (!match) break;
      const itemLine = lineNumber;
      const content = [match[4]!];
      const indent = match[1]!.length + match[2]!.length + 1;
      const wide = separatorWidth(match) === 4;
      const advance = () => {
        lineNumber++;
        const newline = body.indexOf("\n", consumed);
        consumed = newline < 0 ? body.length : newline + 1;
      };
      advance();
      let blank = false;
      while (consumed < body.length && !marker.test(lineAt(consumed))) {
        const line = lineAt(consumed);
        if (!line.trim()) { content.push(""); blank = true; }
        else if (/^[ \t]/.test(line)) content.push(line.slice(Math.min(indent, /^[ \t]*/.exec(line)![0].length)));
        else if (blank || interrupt.test(line)) break;
        else content.push(line);
        advance();
      }
      // buildNestedStructure always inline-tokenizes the first segment.
      const boundary = content.findIndex((line, i) => !line.trim() || (i > 0 && block.test(line.trimStart())));
      if (boundary >= 0) {
        let first = boundary;
        while (first < content.length && !content[first]!.trim()) first++;
        if (first < content.length) {
          const additional = content.slice(first);
          if (wide) rebaseWideBlocks(additional);
          // Trimming a literal delimiter after a blank would promote its
          // example fence to an executable diagram.
          const example = wide && first > boundary && /^ {8,}(?:>|~{3,}|`{3,})/.test(additional[0]!);
          const text = additional.join("\n");
          bodies.push({ content: example ? text.trimEnd() : text.trim(), firstLine: itemLine + first });
        }
      }
    }
    projections.push({ start, end: consumed, bodies });
  }
  return projections;
}

function hasTypedEntry(body: string, node: ReturnType<typeof fromMarkdown>["children"][number]): boolean {
  const start = node.position?.start.offset;
  if (start !== undefined && (node.type === "paragraph" || (node.type === "list" && node.ordered))) {
    const end = body.indexOf("\n", start);
    if (marker.test(body.slice(start, end < 0 ? body.length : end).replace(/\r$/, ""))) return true;
  }
  return "children" in node && node.children.some(child => hasTypedEntry(body, child));
}
