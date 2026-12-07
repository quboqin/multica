import { anchorText } from "./anchors";
import { documentBlocks, parseDocumentSource } from "./source";

export function translationSelection(body: string, blockId: string, selection: { quote: string; prefix: string; suffix: string }) {
  const source = parseDocumentSource(body);
  const block = documentBlocks(source).find((block) => block.id === blockId && block.kind === "markdown");
  const text = source.format === 0 && !blockId ? anchorText(body) : block ? anchorText(block.content) : "";
  if (!selection.quote || new TextEncoder().encode(selection.quote).length > 4096) return null;
  const matches: number[] = [];
  for (let from = 0; from <= text.length;) {
    const at = text.indexOf(selection.quote, from);
    if (at < 0) break;
    if (text.slice(0, at).endsWith(selection.prefix) && text.slice(at + selection.quote.length).startsWith(selection.suffix)) matches.push(at);
    from = at + 1;
  }
  return matches.length === 1 ? { block_id: blockId, quote: selection.quote, start: matches[0]!, end: matches[0]! + selection.quote.length } : null;
}
