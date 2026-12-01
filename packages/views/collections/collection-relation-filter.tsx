"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  relationFilterTargetsOptions,
  relationFilterSelectionOptions,
  type CollectionField,
} from "@multica/core/collections";
import { useWorkspaceId } from "@multica/core/hooks";
import { Button } from "@multica/ui/components/ui/button";
import { useDebouncedValue } from "../common/use-debounced-value";
import { PickerEmpty, PickerItem, PropertyPicker } from "../issues/components/pickers";
import { useT } from "../i18n";

/** A filter selects a target identity without creating or removing any links. */
export function RelationFilterValue({ field, value, onChange }: {
  field: CollectionField;
  value: unknown;
  onChange: (value: string | null) => void;
}) {
  const { t } = useT("issues");
  const wsId = useWorkspaceId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const search = useDebouncedValue(query.trim(), 250);
  const target = field.config.relation;
  const id = typeof value === "string" && value !== "__none__" ? value : "";
  const selected = useQuery(relationFilterSelectionOptions(wsId, target, id));
  const options = relationFilterTargetsOptions(wsId, target, search);
  const results = useQuery({ ...options, enabled: open && options.enabled });
  const empty = value === null || value === "__none__";
  const selectedLabel = selected.data && !selected.isError
    ? [selected.data.identifier, selected.data.title || t(($) => $.cortex_table.untitled)].filter(Boolean).join(" ")
    : id ? selected.isPending ? t(($) => $.cortex.loading) : t(($) => $.table.value_unavailable)
    : empty ? t(($) => $.cortex_table.empty_value) : t(($) => $.cortex.filter_value);
  const choose = (next: string | null) => {
    onChange(next);
    setOpen(false);
    setQuery("");
  };
  const waiting = results.isFetching || query.trim() !== search;
  const typeToSearch = target?.to_type === "issue" && !query.trim();
  return <PropertyPicker
    open={open}
    onOpenChange={(next) => { setOpen(next); if (!next) setQuery(""); }}
    align="start"
    width="w-80"
    searchable
    searchPlaceholder={t(($) => $.cortex_table.relation_search, { name: target?.to_type === "issue" ? t(($) => $.cortex_table.relation_tasks) : t(($) => $.cortex_table.relation_records) })}
    onSearchChange={setQuery}
    trigger={<span className="truncate">{selectedLabel}</span>}
    triggerRender={<Button type="button" variant="outline" size="sm" className="h-7 w-36 justify-start" aria-label={t(($) => $.cortex.filter_value)} title={selectedLabel} />}
  >
    <PickerItem emptyValue selected={empty} onClick={() => choose(null)}>
      {t(($) => $.cortex_table.empty_value)}
    </PickerItem>
    {typeToSearch ? <p className="px-2 py-3 text-center text-body text-muted-foreground">{t(($) => $.cortex_table.relation_type_to_search)}</p>
      : waiting ? <p role="status" className="px-2 py-3 text-center text-body text-muted-foreground">{t(($) => $.cortex.loading)}</p>
      : results.isError ? <div role="alert" className="px-2 py-3 text-body text-destructive">
          {t(($) => $.cortex_table.link_deleted)}
          <Button type="button" variant="ghost" size="xs" onClick={() => void results.refetch()}>{t(($) => $.table.load_failed_retry)}</Button>
        </div>
      : (results.data ?? []).length ? results.data!.map((item) => <PickerItem key={item.id} selected={id === item.id} onClick={() => choose(item.id)}>
          <span className="truncate">{[item.identifier, item.title || t(($) => $.cortex_table.untitled)].filter(Boolean).join(" ")}</span>
        </PickerItem>) : <PickerEmpty />}
  </PropertyPicker>;
}
