import type { fromMarkdown } from "mdast-util-from-markdown";

const marker = /^([ \t]*)(\d+|[ivxlcdmIVXLCDM]+|[a-zA-Z]{1,2})[.)][ \t]+(.*)$/;
const interrupt = /^(?:#{1,6}(?:\s|$)|[-+*]\s+|```|~~~|\$\$|(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})$)/;
const block = /^(?:[-+*]\s+|(?:\d+|[ivxlcdmIVXLCDM]+|[a-zA-Z]{1,2})[.)]\s+|#{1,6}(?:\s|$)|>|```|~~~|\$\$|(?:\*\s*){3,}$|(?:_\s*){3,}$)/;

type ProjectedBody = { content: string; firstLine: number };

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
          const content = lines.map((line, i) => {
            if (i === 0) return line.slice(prefix[0].length);
            // Marked's bullet collector expands each tab before stripping the item indent.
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
      const content = [match[3]!];
      const indent = match[1]!.length + match[2]!.length + 1;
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
          bodies.push({ content: content.slice(first).join("\n").trim(), firstLine: itemLine + first });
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
