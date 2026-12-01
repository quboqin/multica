import { FormulaResultSchema, type CollectionField } from "./schema";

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
export function formulaValueText(value: unknown): string | undefined {
  const parsed = FormulaResultSchema.safeParse(value);
  if (!parsed.success || parsed.data === null) return undefined;
  return Array.isArray(parsed.data)
    ? parsed.data.filter((item) => item !== null).map(String).join(", ")
    : String(parsed.data);
}
