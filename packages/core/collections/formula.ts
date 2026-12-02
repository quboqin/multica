import { FormulaResultSchema, type CollectionNumberFormat, type CollectionField } from "./schema";

import { formatCollectionNumber } from "./number-format";

export function formulaReference(name: string): string {
  return "{" + name.replaceAll("\\", "\\\\").replaceAll("}", "\\}") + "}";
}

export function formulaPathReference(names: string[]): string {
  return names.map(formulaReference).join(".");
}

export function isFormulaSource(field: Pick<CollectionField, "type">): boolean {
  return ["text", "email", "url", "number", "checkbox", "date", "select", "multi_select", "formula"].includes(field.type);
}

/** Unknown or malformed values stay empty; zero and false remain visible. */
export function formulaValueText(value: unknown, numberFormat?: CollectionNumberFormat, locale?: string): string | undefined {
  const parsed = FormulaResultSchema.safeParse(value);
  if (!parsed.success || parsed.data === null) return undefined;
  const display = (item: string | number | boolean | null) => typeof item === "number" ? formatCollectionNumber(item, numberFormat, locale) : String(item);
  return Array.isArray(parsed.data)
    ? parsed.data.filter((item) => item !== null).map(display).join(", ")
    : display(parsed.data);
}
