import { describe, expect, it } from "vitest";
import type { CollectionField } from "@multica/core/collections";
import { filterOperators, filtersToProperties } from "./collection-view-bar";

const field = (id: string, type: string): CollectionField => ({
  id,
  name: id,
  type,
  position: 0,
  config: { options: [] },
});
const fields = [
  field("n", "number"),
  field("t", "text"),
  field("m", "multi_select"),
  field("c", "checkbox"),
  field("r", "relation"),
  field("f", "formula"),
];

describe("collection filters", () => {
  it("offers operators the record query supports for each type", () => {
    expect(filterOperators("number")).toEqual(["exact", "neq", "gt", "gte", "lt", "lte", "is_empty", "not_empty"]);
    expect(filterOperators("text")).toContain("contains");
    expect(filterOperators("select")).toEqual(["exact", "neq", "is_empty", "not_empty"]);
  });

  it("supports computed filters without opening unsupported formula sorting", () => {
    expect(filterOperators("relation")).toEqual(["exact", "neq", "is_empty", "not_empty"]);
    expect(filterOperators("formula")).toEqual(["contains", "exact", "neq", "gt", "gte", "lt", "lte", "is_empty", "not_empty"]);
    expect(filtersToProperties([
      { field: "r", op: "neq", value: "target-id" },
      { field: "f", op: "gt", value: "2e1" },
    ], fields)).toEqual({ r: [{ op: "neq", value: "target-id" }], f: [{ op: "gt", value: "20" }] });
    expect(filtersToProperties([{ field: "f", op: "gt", value: "not numeric" }], fields)).toBeUndefined();
    expect(filtersToProperties([{ field: "f", op: "gt", value: " " }], fields)).toBeUndefined();
    expect(filtersToProperties([{ field: "f", op: "exact", value: false }], fields)).toEqual({ f: [false] });
    expect(filtersToProperties([{ field: "f", op: "exact", value: null }], fields)).toEqual({ f: [{ op: "is_empty" }] });
  });

  it("encodes values in the shape the server matches", () => {
    expect(
      filtersToProperties(
        [
          { field: "n", op: "exact", value: "4" },
          { field: "t", op: "contains", value: "ab" },
          { field: "m", op: "exact", value: "opt" },
          { field: "c", op: "exact", value: false },
        ],
        fields,
      ),
    ).toEqual({
      n: [4],
      t: [{ op: "contains", value: "ab" }],
      m: [["opt"]],
      c: [false],
    });
  });

  it("maps explicit empty equality and inequality without treating unfinished input as empty", () => {
    expect(filtersToProperties([
      { field: "m", op: "neq", value: null },
      { field: "n", op: "exact", value: null },
      { field: "t", op: "neq", value: "" },
    ], fields)).toEqual({ m: [{ op: "not_empty" }], n: [{ op: "is_empty" }] });
  });

  it("drops incomplete conditions and fields that no longer exist", () => {
    expect(
      filtersToProperties(
        [
          { field: "n", op: "gt", value: "" },
          { field: "gone", op: "exact", value: "x" },
          { field: "n", op: "exact", value: "not a number" },
        ],
        fields,
      ),
    ).toBeUndefined();
  });

  it("encodes typed inequality and value-free empty predicates", () => {
    expect(filtersToProperties([
      { field: "n", op: "neq", value: "4" },
      { field: "m", op: "neq", value: "option" },
      { field: "t", op: "is_empty", value: "" },
      { field: "c", op: "not_empty", value: null },
    ], fields)).toEqual({ n: [{ op: "neq", value: 4 }], m: [{ op: "neq", value: ["option"] }], t: [{ op: "is_empty" }], c: [{ op: "not_empty" }] });
    expect(filtersToProperties([{ field: "n", op: "neq", value: "invalid" }], fields)).toBeUndefined();
  });
});
