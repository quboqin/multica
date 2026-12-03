"use client";

import type { CollectionField } from "@multica/core/collections";
import { formatCollectionNumber, RecordLinkSchema } from "@multica/core/collections";
import { propertyGroupLabel } from "@multica/core/properties";
import { useActorName } from "@multica/core/workspace/hooks";
import { useT } from "../i18n";

export function collectionGroupValue(
  field: CollectionField,
  key: string,
): unknown {
  if (key === "__none__") return null;
  if (field.type === "select") return key;
  if (field.type === "multi_select" && !key.startsWith("value:")) return [key];
  if (!key.startsWith("value:")) return null;
  try {
    return JSON.parse(key.slice(6));
  } catch {
    return null;
  }
}

export function collectionGroups(
  field: CollectionField,
  groups: { key: string; count: number; value?: unknown }[],
  order: string[] = [],
  byOption = false,
) {
  const keys =
    field.type === "select" || (byOption && field.type === "multi_select")
      ? [...field.config.options.map((option) => option.id), "__none__"]
      : [...groups.map((group) => group.key), "__none__"];
  const available = [...new Set([...keys, ...groups.map((group) => group.key)])];
  return [...new Set([...order.filter((key) => available.includes(key)), ...available])].map(
    (key) => ({
      key,
      count: groups.find((group) => group.key === key)?.count ?? 0,
      value: groups.find((group) => group.key === key)?.value,
    }),
  );
}

export function useCollectionGroupLabel(
  field: CollectionField,
  group: { key: string; value?: unknown },
): string {
  const { t, i18n } = useT("issues");
  const { getActorName } = useActorName();
  const value = collectionGroupValue(field, group.key);
  if (value == null) return t(($) => $.cortex_table.no_value);
  if (field.type === "relation") {
    const parsed = RecordLinkSchema.array().safeParse(group.value);
    return parsed.success
      ? parsed.data
          .map((link) =>
            link.missing
              ? t(($) => $.table.value_unavailable)
              : link.identifier || link.title,
          )
          .join(", ")
      : t(($) => $.table.value_unavailable);
  }
  if (typeof value === "number") return formatCollectionNumber(value, field.config.number_format, i18n.language);
  if (typeof value === "boolean")
    return value
      ? t(($) => $.pickers.custom_property.true_label)
      : t(($) => $.pickers.custom_property.false_label);
  return propertyGroupLabel(
    value,
    field.config.options,
    getActorName,
    field.type,
  );
}

export function CollectionGroupLabel({
  field,
  group,
}: {
  field: CollectionField;
  group: { key: string; value?: unknown };
}) {
  return <>{useCollectionGroupLabel(field, group)}</>;
}

/** Keep unknown and newly introduced groups in their existing relative order. */
export function reorderCollectionGroups(keys: string[], active: string, target: string, placement: "before" | "after"): string[] {
  if (active === target || !keys.includes(active) || !keys.includes(target)) return keys;
  const next = keys.filter((key) => key !== active);
  next.splice(next.indexOf(target) + (placement === "after" ? 1 : 0), 0, active);
  return next;
}

export function collectionGroupOrderKey(field: CollectionField, mode?: "values" | "options"): string {
  return field.type === "multi_select" && mode === "options" ? `${field.id}:options` : field.id;
}
