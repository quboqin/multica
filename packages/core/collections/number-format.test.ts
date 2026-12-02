// @vitest-environment node
import { describe, expect, it } from "vitest";
import { CollectionFieldSchema } from "./schema";
import { collectionFieldType, formatCollectionNumber } from "./number-format";
import { formulaValueText } from "./formula";

describe("collection number presentation", () => {
  it("preserves automatic precision and applies fixed decimal places", () => {
    expect(formatCollectionNumber(12.3456789, undefined, "en-US")).toBe("12.3456789");
    expect(formatCollectionNumber(12.3456789, { style: "decimal", decimal_places: 3 }, "en-US")).toBe("12.346");
    expect(formatCollectionNumber(0, { style: "decimal", decimal_places: 2 }, "en-US")).toBe("0.00");
    expect(formatCollectionNumber(-1.55, { style: "decimal", decimal_places: 0 }, "en-US")).toBe("-2");
    expect(formatCollectionNumber(1, { style: "decimal", decimal_places: 10 }, "en-US")).toBe("1.0000000000");
  });
  it("uses two places for every currency including JPY and follows the locale", () => {
    expect(formatCollectionNumber(1234.567, { style: "currency", currency: "USD", decimal_places: 2 }, "en-US")).toBe("$1,234.57");
    expect(formatCollectionNumber(1234, { style: "currency", currency: "JPY", decimal_places: 2 }, "en-US")).toBe("¥1,234.00");
    expect(formatCollectionNumber(1.2, { style: "decimal", decimal_places: 2 }, "fr-FR")).toBe("1,20");
  });
  it("formats numeric formula scalars and lists while preserving text, booleans and blanks", () => {
    const format = { style: "decimal", decimal_places: 2 } as const;
    expect(formulaValueText([1.234, 0, null, false, "text"], format, "en-US")).toBe("1.23, 0.00, false, text");
    expect(formulaValueText(null, format)).toBeUndefined();
    expect(formulaValueText([], format)).toBe("");
  });
  it("tolerates older servers and malformed optional format data", () => {
    const base = { id: "f", name: "Amount", type: "number" };
    expect(CollectionFieldSchema.parse(base).config.number_format).toBeUndefined();
    for (const format of [{ style: "other" }, { style: "decimal", decimal_places: 11 }, { style: "decimal", decimal_places: 1.2 }, { style: "currency", currency: "bad-code" }, { style: "currency", currency: "USD", decimal_places: 3 }]) {
      expect(CollectionFieldSchema.parse({ ...base, config: { number_format: format } }).config.number_format).toBeUndefined();
    }
    const currency = CollectionFieldSchema.parse({ ...base, config: { number_format: { style: "currency", currency: "USD" } } });
    expect(currency.config.number_format?.decimal_places).toBe(2);
    expect(collectionFieldType(currency)).toBe("currency");
  });
});
