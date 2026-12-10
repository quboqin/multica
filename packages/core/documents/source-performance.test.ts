// @vitest-environment node
import { afterEach, expect, test } from "vitest";
import { documentBlock, documentFence, documentSourceHeader, parseDocumentSource } from "./source";

const id = "019abcde-1111-7111-8111-111111111111";
const child = "019abcde-2222-7111-8111-111111111111";
const column = "019abcde-3333-7111-8111-111111111111";
const source = (content: string) => documentSourceHeader + "\n\n" + documentBlock(id, content);
const measures = (phase: string) => performance.getEntriesByName(`multica-document:${phase}`, "measure");
afterEach(() => { performance.clearMarks(); performance.clearMeasures(); });

test("source diagnostics separate actual CommonMark work and omit legacy or disabled parses", () => {
  const body = source("# Heading\n\n**bold** [link](https://example.com)");
  parseDocumentSource(body);
  expect(performance.getEntriesByType("measure")).toHaveLength(0);
  performance.mark("multica-document-diagnostics-enabled");
  parseDocumentSource("legacy text");
  expect(measures("source-commonmark")).toHaveLength(0);
  parseDocumentSource(body);
  const [parse] = measures("source-commonmark");
  const outer = measures("source-parse").at(-1)!;
  expect(parse).toBeDefined();
  expect(parse!.startTime).toBeGreaterThanOrEqual(outer.startTime);
  expect(parse!.startTime + parse!.duration).toBeLessThanOrEqual(outer.startTime + outer.duration);
  expect(JSON.stringify(performance.getEntriesByType("measure"))).not.toContain("example.com");
});

test("invalid structured payload closes both intervals without exposing source", () => {
  performance.mark("multica-document-diagnostics-enabled");
  expect(() => parseDocumentSource(source(documentFence("multica-sheet", "private invalid payload")))).toThrow();
  expect(measures("source-commonmark")).toHaveLength(1);
  expect(measures("source-parse")).toHaveLength(1);
  expect(JSON.stringify(performance.getEntriesByType("measure"))).not.toContain("private invalid payload");
});

test("column parses record separate non-overlapping CommonMark calls inside the outer parse", () => {
  performance.mark("multica-document-diagnostics-enabled");
  const nested = documentSourceHeader + "\n\n" + documentBlock(child, "# Child\n\nText");
  parseDocumentSource(source(documentFence("multica-columns", JSON.stringify({
    id, schemaVersion: 1, columns: [{ id: column, body: nested }],
  }))));
  const calls = measures("source-commonmark");
  expect(calls).toHaveLength(2);
  expect(measures("source-parse")).toHaveLength(2);
  expect(calls[0]!.startTime + calls[0]!.duration).toBeLessThanOrEqual(calls[1]!.startTime);
});
