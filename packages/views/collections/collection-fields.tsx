"use client";

import {
  ArrowUpRight,
  AtSign,
  Calendar,
  CheckCircle2 as CheckSquare,
  CircleDot,
  Hash,
  Coins,
  Sigma,
  Link2,
  ListChecks,
  Mail,
  Type,
  Users,
  type IconComponent,
} from "@multica/ui/icons";
import type {
  CollectionField,
  CollectionRecord,
  RecordLink,
} from "@multica/core/collections";
import {
  ISSUE_PROPERTY_TYPES,
  type IssueProperty,
  type IssuePropertyValue,
} from "@multica/core/types";
import { cn } from "@multica/ui/lib/utils";
import { useT } from "../i18n";
import { PropertyTypeLabel } from "../settings/components/properties-tab";

/** Collections may hold at most this many active fields (server enforced). */
export const MAX_COLLECTION_FIELDS = 50;
/** The workspace issue-property quota a collection field does not consume. */
export const ISSUE_PROPERTY_QUOTA = 20;

/** A relation's cells are links to tasks or to another table's records. */
export const RELATION_TYPE = "relation";
/**
 * Types a table field can have: the task-property catalog plus the
 * collection-only relation and formula types.
 */
export const COLLECTION_FIELD_TYPES: readonly string[] = [
  ...ISSUE_PROPERTY_TYPES,
  "currency",
  "email",
  RELATION_TYPE,
  "formula",
];

const TYPE_ICONS: Record<string, IconComponent> = {
  text: Type,
  number: Hash,
  currency: Coins,
  select: CircleDot,
  multi_select: ListChecks,
  date: Calendar,
  checkbox: CheckSquare,
  url: Link2,
  email: Mail,
  actor: AtSign,
  multi_actor: Users,
  relation: ArrowUpRight,
  formula: Sigma,
};

export function FieldTypeIcon({
  type,
  className,
}: {
  type: string;
  className?: string;
}) {
  const Icon = TYPE_ICONS[type] ?? Type;
  return (
    <Icon
      aria-hidden
      className={cn("size-3.5 shrink-0 text-muted-foreground", className)}
    />
  );
}

/** Field type labels, including types unavailable to task properties. */
export function FieldTypeLabel({ type }: { type: string }) {
  const { t } = useT("issues");
  if (type === "currency") return <>{t(($) => $.cortex_table.type_currency)}</>;
  if (type === "email") return <>{t(($) => $.cortex_table.type_email)}</>;
  if (type === "formula") return <>{t(($) => $.cortex_formula.type)}</>;
  if (type === RELATION_TYPE) return <>{t(($) => $.cortex_table.type_relation)}</>;
  return <PropertyTypeLabel type={type} />;
}

export function isRelation(field: CollectionField): boolean {
  return field.type === RELATION_TYPE;
}

/** True when the relation points at workspace tasks rather than at a table. */
export function relatesToTasks(field: CollectionField): boolean {
  return isRelation(field) && field.config.relation?.to_type === "issue";
}

/**
 * Relation and formula cells remain excluded from stored-value sort controls.
 * Filtering has a separate capability because it resolves computed values.
 */
export function fieldIsSortable(field: CollectionField): boolean {
  return !isRelation(field) && field.type !== "formula";
}

/** Field types with a value editor and server-side filter support. */
export function fieldIsFilterable(field: CollectionField): boolean {
  return COLLECTION_FIELD_TYPES.includes(field.type) && field.type !== "actor" && field.type !== "multi_actor";
}

const NO_LINKS: RecordLink[] = [];
/** The links of one relation cell. */
export function recordLinks(
  record: CollectionRecord,
  field: CollectionField,
): RecordLink[] {
  return record.links[field.id] ?? NO_LINKS;
}

/** What a link is called in a chip: the task's identifier or the record's title. */
export function linkLabel(link: RecordLink): string {
  return link.to_type === "issue" ? link.identifier : link.title;
}

export function fieldHasOptions(type: string): boolean {
  return type === "select" || type === "multi_select";
}

/**
 * Type changes the server accepts without losing values. Anything else needs
 * a new field and a migration.
 */
export function safeFieldConversions(type: string): string[] {
  switch (type) {
    case "select":
      return ["multi_select"];
    case "multi_select":
      return ["select"];
    case "actor":
      return ["multi_actor"];
    case "multi_actor":
      return ["actor"];
    case "number":
    case "date":
    case "url":
    case "email":
    case "checkbox":
      return ["text"];
    default:
      return [];
  }
}

/**
 * Collection fields share the issue-property type catalog, so the existing
 * property pickers edit them through this read-only projection.
 */
export function fieldAsProperty(field: CollectionField): IssueProperty {
  return {
    id: field.id,
    workspace_id: "",
    name: field.name,
    type: field.type,
    config: {
      options: field.config.options.map((option) => ({
        id: option.id,
        name: option.name,
        color: option.color ?? "#6b7280",
      })),
    },
    position: field.position,
    archived: false,
    created_at: "",
    updated_at: "",
  };
}

/** Narrows a stored JSON value to what the property pickers understand. */
export function recordValue(
  record: CollectionRecord,
  field: CollectionField,
): IssuePropertyValue | undefined {
  const value = record.fields[field.id];
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  )
    return value;
  if (Array.isArray(value))
    return value.filter((item): item is string => typeof item === "string");
  return undefined;
}

export function optionName(field: CollectionField, id: unknown): string {
  return field.config.options.find((option) => option.id === id)?.name ?? "";
}

/** Plain-text rendering used by gallery/board summaries and search labels. */
export function fieldText(field: CollectionField, value: unknown): string {
  if (value === undefined || value === null) return "";
  if (field.type === "select") return optionName(field, value);
  if (field.type === "multi_select" && Array.isArray(value))
    return value
      .map((id) => optionName(field, id))
      .filter(Boolean)
      .join(", ");
  if (Array.isArray(value)) return value.join(", ");
  return String(value);
}

/** Tinted pill for a select option — same color language as the prototype. */
export function OptionChip({
  name,
  color,
  className,
}: {
  name: string;
  color?: string;
  className?: string;
}) {
  const tint = color ?? "#6b7280";
  return (
    <span
      className={cn(
        "inline-flex max-w-40 items-center rounded-sm px-1.5 py-px text-caption font-medium leading-5",
        className,
      )}
      style={{ backgroundColor: `${tint}1f`, color: tint }}
    >
      <span className="truncate">{name}</span>
    </span>
  );
}
