import type { DocumentAnchor } from "@multica/core/documents/anchors";

/** Resolve against the mounted text again: an editor may still be adopting a
 * remote update. Never use source offsets to select an unrelated DOM range. */
function projectText(root: HTMLElement) {
  const characters: { value: string; node: Text | null; offset: number }[] = [];
  const boundary = new Set(["P", "DIV", "LI", "UL", "OL", "BLOCKQUOTE", "PRE", "H1", "H2", "H3", "H4", "H5", "H6", "BR", "TR", "TD", "TH"]);
  const walk = (node: Node) => {
    if (node instanceof Text) {
      for (let offset = 0; offset < node.length; offset++) characters.push({ value: node.data[offset]!, node, offset });
      return;
    }
    if (!(node instanceof Element) || node.matches('button,input,select,textarea,svg,[aria-hidden="true"],[hidden]')) return;
    const space = boundary.has(node.tagName);
    if (space) characters.push({ value: " ", node: null, offset: 0 });
    node.childNodes.forEach(walk);
    if (space) characters.push({ value: " ", node: null, offset: 0 });
  };
  walk(root);
  const normalized: typeof characters = [];
  for (const character of characters) {
    if (/\s/u.test(character.value)) {
      if (normalized.length && normalized.at(-1)?.value !== " ") normalized.push({ ...character, value: " " });
    } else normalized.push(character);
  }
  if (normalized.at(-1)?.value === " ") normalized.pop();
  return normalized;
}

export function documentAnchorRange(root: HTMLElement, anchor: Extract<DocumentAnchor, { kind: "text" }>): Range | null {
  const normalized = projectText(root);
  const text = normalized.map((c) => c.value).join("");
  const matches: number[] = [];
  for (let from = 0; from <= text.length;) {
    const index = text.indexOf(anchor.quote, from);
    if (index < 0 || !anchor.quote) break;
    if (text.slice(0, index).endsWith(anchor.target.prefix) && text.slice(index + anchor.quote.length).startsWith(anchor.target.suffix)) matches.push(index);
    from = index + 1;
  }
  if (matches.length !== 1) return null;
  const start = normalized[matches[0]!], end = normalized[matches[0]! + anchor.quote.length - 1];
  if (!start?.node || !end?.node) return null;
  const range = document.createRange();
  range.setStart(start.node, start.offset);
  range.setEnd(end.node, end.offset + 1);
  return range;
}

export function documentAnchorSelection(root: HTMLElement, range: Range) {
  const characters = projectText(root);
  const inside = characters.flatMap((character, index) => character.node && range.isPointInRange(character.node, character.offset)
    && !(character.node === range.endContainer && character.offset >= range.endOffset) ? [index] : []);
  if (!inside.length) return null;
  let start = inside[0]!, end = inside.at(-1)! + 1;
  while (start < end && characters[start]?.value === " ") start++;
  while (end > start && characters[end - 1]?.value === " ") end--;
  const text = characters.map((c) => c.value).join("");
  return { quote: text.slice(start, end), prefix: Array.from(text.slice(0, start)).slice(-24).join(""), suffix: Array.from(text.slice(end)).slice(0, 24).join("") };
}
