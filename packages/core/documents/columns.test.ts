// @vitest-environment node
import { expect, it } from "vitest";
import { createColumns, readColumns, writeColumns } from "./columns";
import { documentBlock, documentBlocks, documentFence, documentSourceHeader, encodeDocumentSource, parseDocumentSource } from "./source";
import { rebaseDocumentDraft } from "./rebase";
import { documentHeadings, ensureDocumentHeadingIds } from "./headings";
import { resolveDocumentAnchor, textSelectionAnchor } from "./anchors";

const wrap = (raw: string) => documentSourceHeader + "\n\n" + documentBlock(readColumns(raw).id, documentFence("multica-columns", raw));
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
  const anchor = textSelectionAnchor(source, 1, heading.blockId!, "Column needle")!;
  expect(resolveDocumentAnchor(parseDocumentSource(source), anchor).valid).toBe(true);
  expect(documentHeadings(ensureDocumentHeadingIds(source))[0]!.id).toBe(heading.id);
});
