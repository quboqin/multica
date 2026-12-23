// @vitest-environment node
import { afterEach, expect, it } from "vitest";
import { createColumns, readColumns, writeColumns } from "./columns";
import { documentBlock, documentBlocks, documentFence, documentSourceHeader, encodeDocumentSource, parseDocumentSource } from "./source";
import { rebaseDocumentDraft } from "./rebase";
import { documentHeadings, ensureDocumentHeadingIds } from "./headings";
import { resolveDocumentAnchor, textSelectionAnchor } from "./anchors";

const wrap = (raw: string) => documentSourceHeader + "\n\n" + documentBlock(readColumns(raw).id, documentFence("multica-columns", raw));
afterEach(() => { performance.clearMarks(); performance.clearMeasures(); });

it.each(["\n", "\r\n"])("validates the original column tree once when editing and reordering (%j)", (newline) => {
  const raw = createColumns().replace('"schemaVersion":1', '"future":9007199254740993123,"schemaVersion":1');
  const initial = readColumns(raw);
  const prepared = writeColumns(raw, initial.columns.map(column => ({ ...column,
    body: column.body.replaceAll("\n", newline) + "中文 😀" + newline + newline + "Keep",
  })));
  const model = readColumns(prepared);
  const snapshot = JSON.stringify(model);
  performance.mark("multica-document-diagnostics-enabled");
  const result = writeColumns(prepared, [model.columns[1]!, { ...model.columns[0]!, body: model.columns[0]!.body.replace("Keep", "Edited") }]);
  expect(performance.getEntriesByName("multica-document:source-commonmark", "measure")).toHaveLength(3);
  const saved = readColumns(result);
  expect(saved.id).toBe(model.id);
  expect(saved.columns.map(column => column.id)).toEqual([model.columns[1]!.id, model.columns[0]!.id]);
  expect(saved.columns[0]!.body).toBe(model.columns[1]!.body);
  expect(saved.columns[1]!.body).toBe(model.columns[0]!.body.replace("Keep", "Edited"));
  expect(result).toContain('"future":9007199254740993123');
  expect(JSON.stringify(model)).toBe(snapshot);
});

it("validates the original tree even when replacing its outer identity", () => {
  const raw = createColumns();
  const model = readColumns(raw);
  const replacement = crypto.randomUUID();
  performance.mark("multica-document-diagnostics-enabled");
  const result = writeColumns(raw, model.columns, replacement);
  expect(performance.getEntriesByName("multica-document:source-commonmark", "measure")).toHaveLength(3);
  expect(readColumns(result).id).toBe(replacement);
  const invalid = raw.replace(model.columns[1]!.id, model.columns[0]!.id);
  expect(() => writeColumns(invalid, model.columns, replacement)).toThrow(/duplicate/);
});
it("round-trips nested sources and changes only a known column body, preserving unknown numeric bytes", () => {
  const inner = createColumns();
  const raw = createColumns().replace('"schemaVersion":1', '"future":9007199254740993123,"schemaVersion":1');
  const columns = readColumns(raw).columns;
  const changed = writeColumns(raw, columns.map((c, i) => ({ ...c, body: i ? c.body : wrap(inner) })));
  expect(changed).toContain('"future":9007199254740993123');
  const body = wrap(changed);
  expect(encodeDocumentSource(parseDocumentSource(body))).toBe(body);
  expect(documentBlocks(parseDocumentSource(body))).toHaveLength(5);
  expect(documentFence("multica-columns", changed).split("\n")[0]!.length).toBeGreaterThan(18);
});
it("rejects identity collisions between columns, siblings and nested blocks", () => {
  const raw = createColumns(); const model = readColumns(raw);
  expect(() => readColumns(writeColumns(raw, [model.columns[0]!, model.columns[0]!]))).toThrow(/duplicate/);
  const collision = writeColumns(raw, model.columns.map(c => ({ ...c, body: documentSourceHeader + "\n\n" + documentBlock(model.id, "bad") })));
  expect(() => readColumns(collision)).toThrow(/duplicate/);
});
it("merges independent blocks within the same column and retains overlapping edits as a conflict", () => {
  const raw = createColumns(); const columns = readColumns(raw).columns;
  const a = crypto.randomUUID(), b = crypto.randomUUID();
  const child = (x: string, y: string) => documentSourceHeader + "\n\n" + documentBlock(a, x) + documentBlock(b, y);
  const source = (x: string, y: string) => wrap(writeColumns(raw, [{ ...columns[0]!, body: child(x,y) }, columns[1]!]));
  const merged = rebaseDocumentDraft(source("A","B"), source("Local","B"), source("A","Remote"));
  expect(merged).not.toBeNull();
  const result = documentBlocks(parseDocumentSource(merged!));
  expect(result.find(n => n.id===a)?.content.trim()).toBe("Local");
  expect(result.find(n => n.id===b)?.content.trim()).toBe("Remote");
  expect(rebaseDocumentDraft(source("A","B"), source("X","B"), source("Y","B"))).toBeNull();
});
it("finds headings and text anchors inside columns, keeping their identities on unrelated edits", () => {
  const raw = createColumns(), columns = readColumns(raw).columns;
  const text = ensureDocumentHeadingIds("# Nested\n\nColumn needle");
  const source = wrap(writeColumns(raw, [{ ...columns[0]!, body: text }, columns[1]!]));
  const heading = documentHeadings(source)[0]!;
  expect(heading.text).toBe("Nested");
  const parsed = parseDocumentSource(source);
  const anchor = textSelectionAnchor(parsed, 1, heading.blockId!, "Column needle")!;
  expect(resolveDocumentAnchor(parsed, anchor).valid).toBe(true);
  expect(documentHeadings(ensureDocumentHeadingIds(source))[0]!.id).toBe(heading.id);
});
