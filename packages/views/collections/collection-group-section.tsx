"use client";

import { useState, type ReactNode } from "react";
import { GripVertical } from "@multica/ui/icons";
import { Button } from "@multica/ui/components/ui/button";
import { cn } from "@multica/ui/lib/utils";
import type { CollectionField } from "@multica/core/collections";
import { useT } from "../i18n";
import { useCollectionGroupLabel } from "./collection-grouping";

const GROUP_DRAG_TYPE = "application/x-multica-collection-group";

export function CollectionGroupSection({
  field, group, keys, onReorder, children,
}: {
  field: CollectionField;
  group: { key: string; count: number; value?: unknown };
  keys: string[];
  onReorder?: (active: string, target: string, placement: "before" | "after") => void;
  children: ReactNode;
}) {
  const { t } = useT("issues");
  const label = useCollectionGroupLabel(field, group);
  const option = field.config.options.find((item) => item.id === group.key);
  const [over, setOver] = useState(false);
  return (
    <section
      aria-label={label}
      data-collection-group={group.key}
      className={cn("pb-4", over && "outline outline-2 outline-ring")}
      onDragOver={(event) => {
        if (!onReorder || !event.dataTransfer.types.includes(GROUP_DRAG_TYPE)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "move";
        setOver(true);
      }}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOver(false);
      }}
      onDrop={(event) => {
        setOver(false);
        if (!onReorder || !event.dataTransfer.types.includes(GROUP_DRAG_TYPE)) return;
        event.preventDefault();
        const active = event.dataTransfer.getData(GROUP_DRAG_TYPE);
        if (active === group.key || !keys.includes(active)) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        onReorder(active, group.key, event.clientY < bounds.top + bounds.height / 2 ? "before" : "after");
      }}
    >
      <h2 aria-label={`${label} ${group.count}`} className="sticky left-0 flex items-center gap-2 px-4 pb-1 pt-4 text-label font-medium">
        {onReorder && <Button
          variant="ghost"
          size="icon-xs"
          draggable
          className="shrink-0 cursor-grab touch-none active:cursor-grabbing"
          aria-label={t(($) => $.cortex_table.move_group, { name: label })}
          title={t(($) => $.cortex_table.move_row_hint)}
          onDragStart={(event) => {
            event.dataTransfer.setData(GROUP_DRAG_TYPE, group.key);
            event.dataTransfer.effectAllowed = "move";
          }}
          onKeyDown={(event) => {
            if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
            event.preventDefault();
            const target = keys[keys.indexOf(group.key) + (event.key === "ArrowUp" ? -1 : 1)];
            if (target !== undefined) onReorder(group.key, target, event.key === "ArrowUp" ? "before" : "after");
          }}
        ><GripVertical /></Button>}
        <span
          className={cn("size-2.5 shrink-0 rounded-full", !option && "border border-muted-foreground")}
          style={option?.color ? { backgroundColor: option.color } : undefined}
        />
        <span className="min-w-0 truncate" title={label}>{label}</span>
        <span className="text-caption font-normal text-muted-foreground tabular-nums">{group.count}</span>
      </h2>
      {children}
    </section>
  );
}
