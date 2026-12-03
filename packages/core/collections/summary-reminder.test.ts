// @vitest-environment node
import { expect, it } from "vitest";
import { CollectionRecordSchema, CollectionPageSchema } from "./schema";
import { parseWithFallback } from "../api/schema";

it("preserves decimal sum strings and tolerates absent or malformed optional summaries", () => {
 const base = { records: [], total: 0, groups: [], next_cursor: null };
 for (const sums of [undefined, [], { n: "NaN" }, { n: 2 }, { n: "1e100" }]) {
  expect(parseWithFallback({ ...base, sums }, CollectionPageSchema, base, { endpoint: "collection/records" })).toEqual(base);
 }
 expect(CollectionPageSchema.parse({ ...base, sums: { n: "-12345678901234567890.123" } }).sums?.n).toBe("-12345678901234567890.123");
});
it("discards malformed cell reminder metadata without dropping the record", () => {
 const record = { id: "r", workspace_id: "w", collection_id: "c", title: "Renewal", revision: 1, created_at: "" };
 for (const reminders of [null, [], { f: { days_before: -1, time: "09:00", timezone: "UTC" } }, { f: { days_before: 0, time: "25:00", timezone: "UTC" } }]) {
  expect(CollectionRecordSchema.parse({ ...record, reminders }).reminders).toBeUndefined();
 }
 expect(CollectionRecordSchema.parse({ ...record, reminders: { f: { days_before: 1, time: "09:00", timezone: "UTC" } } }).reminders?.f?.days_before).toBe(1);
});
