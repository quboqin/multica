// @vitest-environment node
import { expect, it } from "vitest";
import { diagramElementCount, validateDiagramCapacity } from "./capacity";
import { documentBlock, documentFence, documentSourceHeader, encodeDocumentSource, parseDocumentSource } from "./source";
import { createColumns, readColumns, writeColumns } from "./columns";
const id = "019abcde-1111-7111-8111-111111111111";
const wrap = (data: object) => documentSourceHeader + "\n\n" + documentBlock(id, documentFence("multica-diagram", JSON.stringify({ schemaVersion: 1, id, ...data })));
it("counts connections and active whiteboard elements without discarding tombstones", () => {
  expect(diagramElementCount({ kind: "uml", nodes: [1], edges: [1] })).toBe(2);
  const elements = [...Array.from({ length: 1000 }, () => ({})), { isDeleted: true }];
  const source = parseDocumentSource(wrap({ kind: "excalidraw", elements }));
  expect(() => validateDiagramCapacity(source)).not.toThrow();
  elements.push({});
  expect(() => validateDiagramCapacity(parseDocumentSource(wrap({ kind: "excalidraw", elements })))).toThrow("1000");
});
it("enforces each nested diagram separately while keeping original bytes", () => {
  const raw = createColumns(); const columns = readColumns(raw);
  const child = wrap({ kind: "uml", nodes: Array(999).fill({}), edges: [{}, {}] });
  const payload = writeColumns(raw, columns.columns.map((column, index) => index ? column : { ...column, body: child }));
  const body = documentSourceHeader + "\n\n" + documentBlock(columns.id, documentFence("multica-columns", payload));
  const source = parseDocumentSource(body);
  expect(() => validateDiagramCapacity(source)).toThrow(id);
  expect(encodeDocumentSource(source)).toBe(body);
});
