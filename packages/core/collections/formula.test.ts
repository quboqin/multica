// @vitest-environment node
import { expect, it } from "vitest";
import { formulaPathReference, formulaReference, formulaValueText, isFormulaSource } from "./formula";
import { FormulaConfigSchema } from "./schema";

it("escapes field labels without merging dotted path segments", () => {
  expect(formulaReference("Institution.Email")).toBe("{Institution.Email}");
  expect(formulaPathReference(["Institution", "Contact Email"])).toBe("{Institution}.{Contact Email}");
  expect(formulaReference("braces} and \\ slashes")).toBe("{braces\\} and \\\\ slashes}");
  expect(isFormulaSource({ type: "email" })).toBe(true);
  expect(isFormulaSource({ type: "multi_select" })).toBe(true);
  expect(isFormulaSource({ type: "relation" })).toBe(false);
});

it("keeps stable lookup bindings while rejecting malformed optional metadata", () => {
  const lookups = { "{Institution}.{Email}": { relation_id: "relation", field_id: "email" } };
  expect(FormulaConfigSchema.parse({ expression: "{Institution}.{Email}", lookups })).toEqual({ expression: "{Institution}.{Email}", lookups });
  expect(FormulaConfigSchema.parse({ expression: "1", lookups: { bad: { relation_id: 42 } } })).toEqual({ expression: "1", lookups: undefined });
  expect(FormulaConfigSchema.parse({ expression: "1", bindings: { Price: "p" }, lookups: [] })).toEqual({ expression: "1", bindings: { Price: "p" }, lookups: undefined });
});

it("renders scalar lists including zero and false, without coercing unknown payloads", () => {
  expect(formulaValueText([0, false, null, "support@example.test"])).toBe("0, false, support@example.test");
  expect(formulaValueText([])).toBe("");
  expect(formulaValueText(false)).toBe("false");
  expect(formulaValueText(null)).toBeUndefined();
  expect(formulaValueText({ secret: "not text" })).toBeUndefined();
  expect(formulaValueText(["valid", { invalid: true }])).toBeUndefined();
  expect(formulaValueText([["nested"]])).toBeUndefined();
  expect(formulaValueText([Infinity])).toBeUndefined();
});
