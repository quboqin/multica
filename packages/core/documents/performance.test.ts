// @vitest-environment node
import { afterEach, expect, test } from "vitest";
import { markDocumentEvent, startDocumentMeasure } from "./performance";

afterEach(() => { performance.clearMarks(); performance.clearMeasures(); });
test("disabled instrumentation records nothing; enabled nested work keeps its own intervals", () => {
  startDocumentMeasure("source-parse")();
  expect(performance.getEntriesByType("measure")).toHaveLength(0);
  performance.mark("multica-document-diagnostics-enabled");
  const outer = startDocumentMeasure("editor-set-content");
  const inner = startDocumentMeasure("editor-convert"); inner(); inner(); outer();
  const [a, b] = performance.getEntriesByType("measure");
  if (!a || !b) throw new Error("Expected both measured phases");
  expect(a.name).toBe("multica-document:editor-set-content");
  expect(b.name).toBe("multica-document:editor-convert");
  expect(a.startTime).toBeLessThanOrEqual(b.startTime);
  expect(a.startTime + a.duration).toBeGreaterThanOrEqual(b.startTime + b.duration);
});
test("measure retention is bounded even when completions are pending together", () => {
  performance.mark("multica-document-diagnostics-enabled");
  const finish = Array.from({ length: 200 }, () => startDocumentMeasure("source-parse"));
  finish.forEach(done => done());
  expect(performance.getEntriesByType("measure")).toHaveLength(128);
});

test("first commit markers are opt-in and bounded to one per navigation", () => {
  expect(markDocumentEvent("editor-commit")).toBe(false);
  performance.mark("multica-document-diagnostics-enabled");
  expect(markDocumentEvent("editor-commit")).toBe(true);
  expect(markDocumentEvent("editor-commit")).toBe(false);
  expect(performance.getEntriesByName("multica-document:editor-commit", "mark")).toHaveLength(1);
});
