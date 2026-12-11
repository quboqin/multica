import { applyEdits, findNodeAtLocation, modify, parseTree } from "jsonc-parser";
import { documentBlock, documentFence, documentSourceHeader, parseDocumentSource } from "./source";

export function readColumns(raw: string) {
  const id = JSON.parse(raw).id;
  const block = parseDocumentSource(documentSourceHeader + "\n\n" + documentBlock(id, documentFence("multica-columns", raw))).blocks[0]!;
  if (!block.columns) throw new Error("Unsupported columns source");
  return { id: block.id, columns: block.columns };
}

export function createColumns(count = 2): string {
  return JSON.stringify({ schemaVersion: 1, id: crypto.randomUUID(), columns: Array.from({ length: count }, () => ({
    id: crypto.randomUUID(), body: documentSourceHeader + "\n\n" + documentBlock(crypto.randomUUID(), ""),
  })) });
}

export function columnsWithId(raw: string, id: string): string {
  return applyEdits(raw, modify(raw, ["id"], id, {}));
}

/** Reorder or edit known columns without rounding unknown numeric fields. */
export function writeColumns(raw: string, columns: { id: string; body: string; originalId?: string }[], id?: string): string {
  const previous = readColumns(raw);
  if (id === undefined) id = previous.id;
  const tree = parseTree(raw)!;
  const entries = columns.map((column) => {
    const index = previous.columns.findIndex((item) => item.id === (column.originalId ?? column.id));
    if (index < 0) return JSON.stringify({ id: column.id, body: column.body });
    const node = findNodeAtLocation(tree, ["columns", index])!;
    let entry = raw.slice(node.offset, node.offset + node.length);
    if (column.body !== previous.columns[index]!.body) entry = applyEdits(entry, modify(entry, ["body"], column.body, {}));
    if (column.id !== previous.columns[index]!.id) entry = applyEdits(entry, modify(entry, ["id"], column.id, {}));
    return entry;
  });
  const array = findNodeAtLocation(tree, ["columns"])!;
  let result = raw.slice(0, array.offset) + "[" + entries.join(",") + "]" + raw.slice(array.offset + array.length);
  if (id !== previous.id) result = applyEdits(result, modify(result, ["id"], id, {}));
  return result;
}
