// @vitest-environment node
import { expect, it } from "vitest";
import { CollectionFieldSchema, CollectionPageSchema } from "./schema";
import { parseWithFallback } from "../api/schema";

it("preserves decimal sum strings and tolerates absent or malformed optional summaries", () => {
 const base = { records: [], total: 0, groups: [], next_cursor: null };
 for (const sums of [undefined, [], { n: "NaN" }, { n: 2 }, { n: "1e100" }]) {
  expect(parseWithFallback({ ...base, sums }, CollectionPageSchema, base, { endpoint: "collection/records" })).toEqual(base);
 }
 expect(CollectionPageSchema.parse({ ...base, sums: { n: "-12345678901234567890.123" } }).sums?.n).toBe("-12345678901234567890.123");
});
it("discards malformed reminder config without dropping the date field", () => {
 const field = { id: "date", name: "Renewal", type: "date" };
 for (const reminder of [null, { time: "09:00" }, { days_before: -1, time: "09:00", timezone: "UTC" }, { days_before: 0, time: "25:00", timezone: "UTC" }]) {
  expect(CollectionFieldSchema.parse({ ...field, config: { date_reminder: reminder } }).config.date_reminder).toBeUndefined();
 }
 expect(CollectionFieldSchema.parse({ ...field, config: { date_reminder: { days_before: 1, time: "09:00", timezone: "UTC" } } }).config.date_reminder?.days_before).toBe(1);
});
