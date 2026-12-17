// @vitest-environment node
import { expect, it } from "vitest";
import { DocumentContentSchema, DocumentSnapshotSchema } from "./schema";

const content = { title: "Title", body: "body", version: 1, document_revision: 1, source_hash: "a".repeat(64) };
it("reads sheet results alongside their source hash and tolerates older or malformed projections", () => {
  const sheets = { sheet: { cells: { "row:col": { display: "5" }, "row:bad": { display: "#REF!", error: "#REF!" } } } };
  expect(DocumentContentSchema.parse({ ...content, sheets }).sheets).toEqual(sheets);
  expect(DocumentContentSchema.parse(content).sheets).toBeUndefined();
  expect(DocumentContentSchema.parse({ ...content, sheets: { sheet: { cells: { bad: { display: 0 } } } } }).sheets).toBeUndefined();
  expect(DocumentContentSchema.parse({ ...content, sheets: null }).body).toBe("body");
});
it("preserves old historical snapshots while ignoring malformed derived values", () => {
  const history = {version:1,title:"old",body:"old body",actor_type:"user",actor_id:null,action:"edit",restored_from:null,created_at:"2026-12-07T00:00:00Z"};
  expect(DocumentSnapshotSchema.parse(history).sheets).toBeUndefined();
  expect(DocumentSnapshotSchema.parse({...history,source_hash:"invalid",sheets:{bad:{cells:null}}})).toMatchObject({body:"old body",source_hash:undefined,sheets:undefined});
});
