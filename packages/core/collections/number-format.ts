import type { CollectionField, CollectionNumberFormat } from "./schema";

export function collectionFieldType(field: Pick<CollectionField, "type" | "config">): string {
  return field.type === "number" && field.config.number_format?.style === "currency" ? "currency" : field.type;
}

export function formatCollectionNumber(value: number, format?: CollectionNumberFormat, locale?: string): string {
  if (!format) return String(value);
  const places = format.style === "currency" ? 2 : format.decimal_places;
  return new Intl.NumberFormat(locale, {
    style: format.style,
    ...(format.style === "currency" ? { currency: format.currency } : {}),
    minimumFractionDigits: places,
    maximumFractionDigits: places,
    useGrouping: format.style === "currency",
  }).format(value);
}
