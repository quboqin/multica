import type { DocumentAnchor } from "@multica/core/documents/anchors";

const boundaries = new Set(["P", "DIV", "LI", "UL", "OL", "BLOCKQUOTE", "PRE", "H1", "H2", "H3", "H4", "H5", "H6", "BR", "TR", "TD", "TH"]);

// A span has a constant UTF-16 offset into one text node. Collapsing a run
// of whitespace changes the offset, so start a new span after the run.
type Span = { node: Text; offset: number; start: number; end: number };

function projectText(root: HTMLElement) {
  const spans: Span[] = [];
  let text = "";
  let afterSpace = true;
  const boundary = () => {
    if (!afterSpace) text += " ";
    afterSpace = true;
  };
  const walk = (node: Node) => {
    if (node instanceof Text) {
      const value = node.data.replace(/\s/gu, " ");
      let offset = afterSpace ? value.length - value.trimStart().length : 0;
      const append = (end: number) => {
        if (end <= offset) return;
        const start = text.length;
        text += value.slice(offset, end);
        spans.push({ node, offset, start, end: text.length });
        afterSpace = value[end - 1] === " ";
      };
      for (const run of value.matchAll(/ {2,}/g)) {
        if (run.index < offset) continue;
        append(run.index + 1);
        offset = run.index + run[0].length;
      }
      append(value.length);
      return;
    }
    if (!(node instanceof Element) || node.matches('button,input,select,textarea,svg,[aria-hidden="true"],[hidden]')) return;
    const space = boundaries.has(node.tagName);
    if (space) boundary();
    node.childNodes.forEach(walk);
    if (space) boundary();
  };
  walk(root);
  return { text: text.trimEnd(), spans };
}

/** Resolve against the mounted text again: an editor may still be adopting a
 * remote update. Never use source offsets to select an unrelated DOM range. */
export function documentAnchorRange(root: HTMLElement, anchor: Extract<DocumentAnchor, { kind: "text" }>): Range | null {
  if (!anchor.quote) return null;
  const { text, spans } = projectText(root);
  let match = -1;
  for (let from = 0; from <= text.length;) {
    const index = text.indexOf(anchor.quote, from);
    if (index < 0) break;
    if (text.endsWith(anchor.target.prefix, index) && text.startsWith(anchor.target.suffix, index + anchor.quote.length)) {
      if (match >= 0) return null;
      match = index;
    }
    from = index + 1;
  }
  if (match < 0) return null;
  const end = match + anchor.quote.length;
  const first = spans.find((span) => span.start <= match && match < span.end);
  const last = spans.find((span) => span.start < end && end <= span.end);
  if (!first || !last) return null;
  const range = document.createRange();
  range.setStart(first.node, first.offset + match - first.start);
  range.setEnd(last.node, last.offset + end - last.start);
  return range;
}

export function documentAnchorSelection(root: HTMLElement, range: Range) {
  if (range.collapsed) return null;
  const { text, spans } = projectText(root);
  let start = -1, end = -1;
  let previous: Text | undefined;
  let intersects = false;
  for (const span of spans) {
    if (previous !== span.node) {
      previous = span.node;
      intersects = range.intersectsNode(span.node);
    }
    if (!intersects) continue;
    const base = span.start - span.offset;
    const left = span.node === range.startContainer ? Math.max(span.start, base + range.startOffset) : span.start;
    const right = Math.min(text.length, span.end, span.node === range.endContainer ? base + range.endOffset : span.end);
    if (left >= right) continue;
    if (start < 0) start = left;
    end = right;
  }
  if (start < 0) return null;
  while (start < end && text[start] === " ") start++;
  while (end > start && text[end - 1] === " ") end--;
  // A context of 24 Unicode code points needs at most 48 UTF-16 units.
  return {
    quote: text.slice(start, end),
    prefix: Array.from(text.slice(Math.max(0, start - 48), start)).slice(-24).join(""),
    suffix: Array.from(text.slice(end, end + 48)).slice(0, 24).join(""),
  };
}
