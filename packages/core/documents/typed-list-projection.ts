import type { fromMarkdown } from "mdast-util-from-markdown";

const marker = /^([ \t]*)(\d+|[ivxlcdmIVXLCDM]+|[a-zA-Z]{1,2})[.)][ \t]+(.*)$/;
const interrupt = /^(?:#{1,6}(?:\s|$)|[-+*]\s+|```|~~~|\$\$|(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})$)/;
const block = /^(?:[-+*]\s+|(?:\d+|[ivxlcdmIVXLCDM]+|[a-zA-Z]{1,2})[.)]\s+|#{1,6}(?:\s|$)|>|```|~~~|\$\$|(?:\*\s*){3,}$|(?:_\s*){3,}$)/;

/** Project only AST-confirmed block starts into the editor's typed-list lexer view. */
export function typedListProjections(body: string, nodes: ReturnType<typeof fromMarkdown>["children"]) {
  const projections: { start: number; end: number; bodies: string[] }[] = [];
  for (const node of nodes) {
    if (node.type !== "paragraph") continue;
    const position = node.position?.start.offset;
    if (position === undefined) continue;
    const start = body.lastIndexOf("\n", position - 1) + 1;
    if (start < (projections.at(-1)?.end ?? 0) || !/^ {0,3}$/.test(body.slice(start, position))) continue;
    const lineAt = (offset: number) => {
      const end = body.indexOf("\n", offset);
      return body.slice(offset, end < 0 ? body.length : end).replace(/\r$/, "");
    };
    const first = marker.exec(lineAt(start));
    if (!first || /^\d+$/.test(first[2]!)) continue;
    let consumed = start;
    const bodies: string[] = [];
    while (consumed < body.length) {
      const match = marker.exec(lineAt(consumed));
      if (!match) break;
      const content = [match[3]!];
      const indent = match[1]!.length + match[2]!.length + 1;
      const advance = () => {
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
        const additional = content.slice(boundary).join("\n").trim();
        if (additional) bodies.push(additional);
      }
    }
    projections.push({ start, end: consumed, bodies });
  }
  return projections;
}
