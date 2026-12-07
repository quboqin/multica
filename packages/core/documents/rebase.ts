import { documentBlock, parseDocumentSource } from "./source";

interface Hunk { start: number; end: number; values: string[] }
const equal = (a: string[], b: string[]) => a.length === b.length && a.every((value, index) => value === b[index]);

function changes(base: string[], next: string[], offset = 0): Hunk[] {
  let start = 0;
  while (start < base.length && start < next.length && base[start] === next[start]) start++;
  let end = base.length, nextEnd = next.length;
  while (end > start && nextEnd > start && base[end - 1] === next[nextEnd - 1]) { end--; nextEnd--; }
  if (start === end && start === nextEnd) return [];
  const a = base.slice(start, end), b = next.slice(start, nextEnd);
  const unique = (items: string[]) => {
    const map = new Map<string, number>();
    items.forEach((value, index) => map.set(value, map.has(value) ? -1 : index));
    return map;
  };
  const ai = unique(a), bi = unique(b);
  const anchors: { a: number; b: number; previous: number }[] = [];
  const tails: number[] = [];
  a.forEach((value, index) => {
    const j = bi.get(value);
    if (ai.get(value) === -1 || j === undefined || j < 0) return;
    let low = 0, high = tails.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (anchors[tails[middle]!]!.b < j) low = middle + 1;
      else high = middle;
    }
    anchors.push({ a: index, b: j, previous: low ? tails[low - 1]! : -1 });
    tails[low] = anchors.length - 1;
  });
  if (!tails.length) return [{ start: offset + start, end: offset + end, values: b }];
  const chain: typeof anchors = [];
  for (let i = tails.at(-1)!; i >= 0; i = anchors[i]!.previous) chain.push(anchors[i]!);
  let ap = 0, bp = 0;
  const result: Hunk[] = [];
  for (const point of chain.reverse()) {
    result.push(...changes(a.slice(ap, point.a), b.slice(bp, point.b), offset + start + ap));
    ap = point.a + 1; bp = point.b + 1;
  }
  result.push(...changes(a.slice(ap), b.slice(bp), offset + start + ap));
  return result;
}

function mergeSequence(base: string[], local: string[], remote: string[]): string[] | null {
  if (equal(local, remote) || equal(base, remote)) return local;
  if (equal(base, local)) return remote;
  const left = changes(base, local), right = changes(base, remote);
  const same = (l: Hunk, r: Hunk) => l.start === r.start && l.end === r.end && equal(l.values, r.values);
  for (const l of left) for (const r of right) {
    if (same(l, r)) continue;
    if ((l.start < r.end && r.start < l.end) ||
        (l.start === l.end && r.start <= l.start && l.start < r.end) ||
        (r.start === r.end && l.start <= r.start && r.start < l.end) ||
        (l.start === l.end && r.start === r.end && l.start === r.start)) return null;
  }
  const combined = [...left, ...right.filter((r) => !left.some((l) => same(l, r)))].sort((a, b) => a.start - b.start);
  const result: string[] = [];
  let position = 0;
  for (const change of combined) {
    result.push(...base.slice(position, change.start), ...change.values);
    position = change.end;
  }
  return [...result, ...base.slice(position)];
}

const lines = (body: string) => body.split(/(?<=\n)/);
function mergeText(base: string, local: string, remote: string): string | null {
  return mergeSequence(lines(base), lines(local), lines(remote))?.join("") ?? null;
}

/** Rebase edits made during a save onto its acknowledgment, without discarding either side. */
export function rebaseDocumentDraft(sent: string, local: string, saved: string): string | null {
  if (local === saved || sent === saved) return local;
  if (sent === local) return saved;
  const b = parseDocumentSource(sent), l = parseDocumentSource(local), r = parseDocumentSource(saved);
  if (b.format === 0 && l.format === 0 && r.format === 0) return mergeText(sent, local, saved);
  if (b.format !== 1 || l.format !== 1 || r.format !== 1) return null;
  const ids = (source: typeof b) => source.blocks.map((block) => block.id);
  const order = mergeSequence(ids(b), ids(l), ids(r));
  if (!order || new Set(order).size !== order.length) return null;
  const bm = new Map(b.blocks.map((block) => [block.id, block]));
  const lm = new Map(l.blocks.map((block) => [block.id, block]));
  const rm = new Map(r.blocks.map((block) => [block.id, block]));
  const moved = (before: string[], after: string[]) => new Set(changes(before, after).flatMap((hunk) => before.slice(hunk.start, hunk.end).filter((id) => after.includes(id))));
  const lmove = moved(ids(b), ids(l)), rmove = moved(ids(b), ids(r));
  for (const block of b.blocks) {
    const lb = lm.get(block.id), rb = rm.get(block.id);
    if (((!lb || lmove.has(block.id)) && rb && rb.raw !== block.raw) ||
        ((!rb || rmove.has(block.id)) && lb && lb.raw !== block.raw)) return null;
  }
  const result: string[] = [r.preamble];
  for (const id of order) {
    const bb = bm.get(id), lb = lm.get(id), rb = rm.get(id);
    if (!lb) { result.push(rb!.raw); continue; }
    if (!rb || lb.raw === rb.raw || rb.raw === bb?.raw) { result.push(lb.raw); continue; }
    if (lb.raw === bb?.raw) { result.push(rb.raw); continue; }
    if (!bb || lb.readOnly || rb.readOnly || bb.readOnly || lb.kind !== rb.kind || lb.kind !== bb.kind) return null;
    const content = mergeText(bb.content, lb.content, rb.content);
    if (content === null) return null;
    result.push(documentBlock(id, content));
  }
  return result.join("");
}
