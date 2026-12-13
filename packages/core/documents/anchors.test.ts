// @vitest-environment node
import projections from "./testdata/anchor-text.json";
import { unified } from "unified";
import { expect, it, vi } from "vitest";
import { anchorText, createDocumentAnchorResolver, DocumentAnchorSchema, resolveDocumentAnchor, textSelectionAnchor, type DocumentAnchor } from "./anchors";
import { documentBlock, documentFence, documentSourceHeader, parseDocumentSource } from "./source";
import { anchorDraftKey, useDocumentAnchorDraft } from "./anchor-draft";
import { CommentSchema, TimelineEntriesSchema } from "../api/schemas";

const id = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";
const source = (content: string) => documentSourceHeader + "\n\n" + documentBlock(id, content);
const parsed = (content: string) => parseDocumentSource(source(content));
it("projects rendered inline and GFM text using browser UTF-16 coordinates", () => {
  expect(anchorText("# 😀foo**bar** [中文](https://example.com) &amp; `x`\n\n- first\n- second")).toBe("😀foobar 中文 & x first second");
  expect(anchorText("| a | b |\n| - | - |\n| ~~one~~ | **two** |\n\n- [x] done")).toBe("a b one two done");
  expect(textSelectionAnchor(parsed("😀**foo**"), 2, id, "foo")).toMatchObject({ target: { start: 2, end: 5 } });
});
it("does not choose the first repeated quote or accept a deleted stable block", () => {
  expect(textSelectionAnchor(parsed("same same"), 1, id, "same")).toBeNull();
  const anchor = textSelectionAnchor(parsed("same"), 1, id, "same")!;
  expect(resolveDocumentAnchor(parseDocumentSource(source("same same")), anchor)).toMatchObject({ valid: false, reason: "ambiguous_text" });
  expect(resolveDocumentAnchor(parseDocumentSource(source("moved same")), anchor)).toMatchObject({ valid: true, start: 6 });
  expect(resolveDocumentAnchor(parseDocumentSource(documentSourceHeader), anchor).valid).toBe(false);
  expect(resolveDocumentAnchor(parseDocumentSource(source("same")), anchor).valid).toBe(true);
});

it("uses the selected occurrence's context to distinguish repeated words", () => {
  const anchor = textSelectionAnchor(parsed("first same last same end"), 1, id, "same", { prefix: "last ", suffix: " end" });
  expect(anchor).toMatchObject({ target: { start: 16, end: 20 } });
  expect(textSelectionAnchor(parsed("first same end first same end"), 1, id, "same", { prefix: "first ", suffix: " end" })).toBeNull();
});
it("tracks cell identities through insertions and invalidates deleted coordinates", () => {
  const anchor: DocumentAnchor = { kind: "cell", block_id: id, base_version: 1, quote: "A1", target: { sheet_id: id, row_id: "r", column_id: "c" } };
  const sheet = (rows: string[]) => parseDocumentSource(source(documentFence("multica-sheet", JSON.stringify({ schemaVersion: 1, id, rows, columns: ["new", "c"], cells: {} }))));
  expect(resolveDocumentAnchor(sheet(["new", "r"]), anchor).valid).toBe(true);
  expect(resolveDocumentAnchor(sheet(["new"]), anchor)).toEqual({ valid: false, reason: "cell_deleted" });
});
it("checks image identity and live diagram elements, including whiteboard tombstones", () => {
  const image: DocumentAnchor = { kind: "image", block_id: id, base_version: 1, quote: "", target: { attachment_id: other } };
  expect(resolveDocumentAnchor(parseDocumentSource(source(`![x](/api/attachments/${other}/download)`)), image).valid).toBe(true);
  expect(resolveDocumentAnchor(parseDocumentSource(source(`![x](/api/attachments/${id}/download)`)), image).valid).toBe(false);
  const diagram: DocumentAnchor = { kind: "diagram", block_id: id, base_version: 1, quote: "", target: { element_id: "n" } };
  for (const isDeleted of [true, false]) {
    const board = source(documentFence("multica-diagram", JSON.stringify({ schemaVersion: 1, id, kind: "excalidraw", elements: [{ id: "n", isDeleted }], appState: {}, files: {} })));
    expect(resolveDocumentAnchor(parseDocumentSource(board), diagram).valid).toBe(!isDeleted);
  }
});
it("drops malformed or future anchors while preserving ordinary comment/timeline payloads", () => {
  const comment = { id: "c", issue_id: "d", author_type: "member", author_id: "u", content: "review", type: "comment", parent_id: null, created_at: "now", updated_at: "now" };
  for (const document_anchor of [undefined, null, { kind: "future" }, { kind: "text", target: { start: -1 } }]) {
    expect(CommentSchema.parse({ ...comment, document_anchor }).document_anchor).toBeUndefined();
    expect(TimelineEntriesSchema.parse([{ id: "c", type: "comment", actor_type: "member", actor_id: "u", created_at: "now", document_anchor }])[0]?.document_anchor).toBeUndefined();
  }
  expect(DocumentAnchorSchema.safeParse({ kind: "image", block_id: id, base_version: 1, quote: "", target: { attachment_id: other, rect: { x: 0.9, y: 0, width: 0.5, height: 1 } } }).success).toBe(false);
});
it("isolates pending targets by actor/workspace/document and preserves a newer selection after ACK", () => {
  const key = anchorDraftKey("alice", "ws", "doc");
  const anchor = textSelectionAnchor(parsed("first"), 1, id, "first")!;
  const newer = textSelectionAnchor(parsed("second"), 2, id, "second")!;
  const store = useDocumentAnchorDraft.getState();
  store.set(key, anchor);
  expect(useDocumentAnchorDraft.getState().drafts[anchorDraftKey("bob", "ws", "doc")]).toBeUndefined();
  expect(useDocumentAnchorDraft.getState().drafts[anchorDraftKey("alice", "other", "doc")]).toBeUndefined();
  store.set(key, newer); store.clearIfUnchanged(key, anchor);
  expect(useDocumentAnchorDraft.getState().drafts[key]).toBe(newer);
  store.clearIfUnchanged(key, newer);
  expect(useDocumentAnchorDraft.getState().drafts[key]).toBeUndefined();
});

it.each(projections)("matches shared Go projection: $markdown", ({ markdown, text }) => { expect(anchorText(markdown)).toBe(text); });

it("projects text and image occurrences in a shared Markdown block only once", () => {
  const raw = source(`**hello** world ![alt][pic]\n\n[pic]: /api/attachments/${other}/download`);
  const parsed = parseDocumentSource(raw);
  const first = textSelectionAnchor(parsed, 1, id, "hello")!;
  const second = textSelectionAnchor(parsed, 1, id, "world")!;
  const image: DocumentAnchor = { kind: "image", block_id: id, quote: "", base_version: 1, target: { attachment_id: other } };
  const parse = vi.spyOn(Object.getPrototypeOf(unified()), "parse");
  try {
    const resolve = createDocumentAnchorResolver(parsed);
    expect(resolve(first)).toEqual({ valid: true, start: 0, end: 5 });
    expect(resolve(second)).toEqual({ valid: true, start: 6, end: 11 });
    expect(resolve(image)).toEqual({ valid: true });
    expect(parse).toHaveBeenCalledTimes(1);
  } finally { parse.mockRestore(); }
});

it("projects the saved block once when the selected quote moved and acquired more context", () => {
  const before = "😀".repeat(25);
  const after = "尾".repeat(30);
  const saved = parsed(before + "same **same** " + after);
  const parse = vi.spyOn(Object.getPrototypeOf(unified()), "parse");
  try {
    const selected = textSelectionAnchor(saved, 4, id, "same", { prefix: "same ", suffix: " 尾" });
    expect(selected).toEqual({
      kind: "text", block_id: id, base_version: 4, quote: "same",
      target: { start: 55, end: 59, prefix: "😀".repeat(19) + "same ", suffix: " " + "尾".repeat(23) },
    });
    expect(parse).toHaveBeenCalledTimes(1);
  } finally { parse.mockRestore(); }
});

it("rejects a selection that becomes ambiguous after shortening the stored context", () => {
  const shared = "p".repeat(24);
  const saved = parsed("a" + shared + "x b" + shared + "x");
  expect(textSelectionAnchor(saved, 3, id, "x", { prefix: "b" + shared, suffix: "" })).toBeNull();
  expect(textSelectionAnchor(parsed("aaa"), 3, id, "aa")).toBeNull();
});

it("rejects text from a read-only Markdown block", () => {
  const saved = parsed("same");
  saved.blocks[0]!.readOnly = true;
  expect(textSelectionAnchor(saved, 2, id, "same")).toBeNull();
});
