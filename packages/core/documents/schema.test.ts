// @vitest-environment node
import { expect, it } from "vitest";
import { DocumentContentSchema } from "./schema";

const content = { title: "Title", body: "body", version: 1, document_revision: 1, source_hash: "a".repeat(64) };
it("reads sheet results alongside their source hash and tolerates older or malformed projections", () => {
  const sheets = { sheet: { cells: { "row:col": { display: "5" }, "row:bad": { display: "#REF!", error: "#REF!" } } } };
  expect(DocumentContentSchema.parse({ ...content, sheets }).sheets).toEqual(sheets);
  expect(DocumentContentSchema.parse(content).sheets).toBeUndefined();
  expect(DocumentContentSchema.parse({ ...content, sheets: { sheet: { cells: { bad: { display: 0 } } } } }).sheets).toBeUndefined();
  expect(DocumentContentSchema.parse({ ...content, sheets: null }).body).toBe("body");
});
