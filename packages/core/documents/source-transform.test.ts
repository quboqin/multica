// @vitest-environment node
import { afterEach, expect, it } from "vitest";
import { ensureDocumentHeadingIds, headingMarker } from "./headings";
import { documentBlock, documentFence, documentSourceHeader, mapDocumentBlocks, parseDocumentSource } from "./source";

const id = (n: number) => `019abcde-1111-7111-8111-${String(n).padStart(12, "0")}`;
const source = (n: number, text: string) => documentSourceHeader + "\n\n" + documentBlock(id(n), text);
const column = (n: number, body: string) => source(n, documentFence("multica-columns",
  `{"id":"${id(n)}","schemaVersion":1,"future":9007199254740993123,"columns":[{"id":"${id(n + 1)}","body":${JSON.stringify(body)}}]}`));

afterEach(() => { performance.clearMarks(); performance.clearMeasures(); });

it.each(["map", "headings"])("%s traverses existing nested source parses once when no bytes change", (operation) => {
  const body = column(1, column(3, source(5, headingMarker(id(9)) + "\n\n# 中文 😀\n\nUntouched")));
  performance.mark("multica-document-diagnostics-enabled");
  const visited: string[] = [];
  const result = operation === "map" ? mapDocumentBlocks(body, block => {
    visited.push(block.id); return block.raw;
  }) : ensureDocumentHeadingIds(body);
  expect(result).toBe(body);
  if (operation === "map") expect(visited).toEqual([id(5), id(3), id(1)]);
  expect(performance.getEntriesByName("multica-document:source-commonmark", "measure")).toHaveLength(3);
});

it.each(["\n", "\r\n"])("retains opaque siblings and exposes changed children before transforming their parent (%j)", (newline) => {
  const child = source(5, "# 原稿\n\nKeep [link](https://example.test)").replaceAll("\n", newline);
  const opaque = documentBlock(id(7), documentFence("multica-future", "opaque data"));
  const body = column(1, child) + opaque;
  const seen: string[] = [];
  const result = mapDocumentBlocks(body, block => {
    seen.push(block.id);
    if (block.id === id(5)) return block.raw.replace("# 原稿", "# 修改");
    if (block.id === id(1)) expect(block.columns?.[0]?.source.blocks[0]?.content).toContain("# 修改");
    return block.raw;
  });
  const parsed = parseDocumentSource(result);
  expect(seen).toEqual([id(5), id(1), id(7)]);
  expect(parsed.blocks[0]?.columns?.[0]?.body).toBe(child.replace("# 原稿", "# 修改"));
  expect(parsed.blocks[0]?.payload).toContain('"future":9007199254740993123');
  expect(result.endsWith(opaque)).toBe(true);
  expect(mapDocumentBlocks(result, block => block.raw)).toBe(result);
});

it("validates cross-column identities before invoking any transform", () => {
  const body = column(1, source(5, "one")) + documentBlock(id(5), "duplicate");
  let called = false;
  expect(() => mapDocumentBlocks(body, block => { called = true; return block.raw; })).toThrow(/duplicate/);
  expect(called).toBe(false);
});
