import { documentBlock, documentFence, parseDocumentSource } from "./source";
import { mergeSequence, sequenceChanges } from "./sequence-merge";
import { mergeRawJson } from "./raw-json";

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
  const moved = (before: string[], after: string[]) => new Set(sequenceChanges(before, after).flatMap((hunk) => before.slice(hunk.start, hunk.end).filter((id) => after.includes(id))));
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
    const content = bb.payload !== undefined && lb.payload !== undefined && rb.payload !== undefined
      ? (() => {
          const merged = mergeRawJson(bb.payload, lb.payload, rb.payload, lb.kind === "multica-columns" ? rebaseDocumentDraft : undefined);
          return merged === null ? null : documentFence(lb.kind, merged);
        })()
      : mergeText(bb.content, lb.content, rb.content);
    if (content === null) return null;
    result.push(documentBlock(id, content));
  }
  return result.join("");
}
