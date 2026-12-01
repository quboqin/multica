"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  collectionDetailOptions,
  formulaPathReference,
  isFormulaSource,
  type CollectionField,
} from "@multica/core/collections";
import { useWorkspaceId } from "@multica/core/hooks";
import { Button } from "@multica/ui/components/ui/button";
import { Label } from "@multica/ui/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@multica/ui/components/ui/select";
import { useT } from "../i18n";

interface FormulaFieldsProps {
  currentFieldId?: string;
  onInsert: (reference: string) => void;
}

export function CollectionFormulaFields({ fields, currentFieldId, onInsert }: FormulaFieldsProps & {
  fields: CollectionField[];
}) {
  const { t } = useT("issues");
  const relations = fields.filter((field) =>
    field.type === "relation" &&
    field.config.relation?.to_type === "record" &&
    !!field.config.relation.collection_id,
  );
  const localFields = [
    { id: "title", name: "title", type: "text" },
    ...fields.filter((field) => field.id !== currentFieldId && isFormulaSource(field)),
  ];
  return <>
    <div
      role="group"
      className="flex max-h-28 flex-wrap gap-1 overflow-y-auto"
      aria-label={t(($) => $.cortex_formula.insert_field)}
    >
      {localFields.map((field) => (
        <Button
          key={field.id}
          type="button"
          variant="outline"
          size="xs"
          className="max-w-full"
          title={field.name}
          onClick={() => onInsert(formulaPathReference([field.name === "title" ? field.id : field.name]))}
        >
          <span className="truncate">{field.name}</span>
        </Button>
      ))}
    </div>
    {relations.length > 0 && (
      <RelatedFormulaFields relations={relations} currentFieldId={currentFieldId} onInsert={onInsert} />
    )}
  </>;
}

function RelatedFormulaFields({ relations, currentFieldId, onInsert }: FormulaFieldsProps & {
  relations: CollectionField[];
}) {
  const { t } = useT("issues");
  const wsId = useWorkspaceId();
  const [selected, setSelected] = useState("");
  const relation = relations.find((field) => field.id === selected);
  const target = useQuery(collectionDetailOptions(wsId, relation?.config.relation?.collection_id ?? ""));
  const choices = target.data ? [
    { id: "title", name: target.data.collection.title_name || t(($) => $.cortex_table.name_column), type: "text" },
    ...target.data.fields.filter((field) => field.id !== currentFieldId && isFormulaSource(field)),
  ] : [];
  return <div className="space-y-2">
    <Label htmlFor="collection-formula-relation">{t(($) => $.cortex_formula.related_fields)}</Label>
    <Select
      items={relations.map((field) => ({ value: field.id, label: field.name }))}
      value={selected}
      onValueChange={(next) => setSelected(next ?? "")}
    >
      <SelectTrigger id="collection-formula-relation" size="sm" aria-label={t(($) => $.cortex_formula.related_fields)}>
        <SelectValue placeholder={t(($) => $.cortex_formula.select_relation)} />
      </SelectTrigger>
      <SelectContent>
        {relations.map((field) => <SelectItem key={field.id} value={field.id}>{field.name}</SelectItem>)}
      </SelectContent>
    </Select>
    <p className="text-caption text-muted-foreground">{t(($) => $.cortex_formula.related_help)}</p>
    {relation && target.isPending && (
      <p role="status" className="text-caption text-muted-foreground">{t(($) => $.cortex.loading)}</p>
    )}
    {relation && target.isError && <div role="alert" className="text-caption text-destructive">
      {t(($) => $.cortex_formula.related_unavailable)}
      <Button type="button" variant="ghost" size="xs" onClick={() => void target.refetch()}>
        {t(($) => $.table.load_failed_retry)}
      </Button>
    </div>}
    {relation && target.data && !target.isError && <div
      role="group"
      aria-label={`${relation.name}.${t(($) => $.cortex_formula.insert_field)}`}
      className="flex max-h-40 flex-wrap gap-1 overflow-y-auto"
    >
      {choices.map((field) => {
        const label = `${relation.name}.${field.name}`;
        return <Button
          key={field.id}
          type="button"
          variant="outline"
          size="xs"
          className="max-w-full"
          title={label}
          aria-label={label}
          onClick={() => onInsert(formulaPathReference([
            relation.name === "title" ? relation.id : relation.name,
            field.id === "title" ? "title" : field.name === "title" ? field.id : field.name,
          ]))}
        >
          <span className="truncate">{label}</span>
        </Button>;
      })}
    </div>}
  </div>;
}
