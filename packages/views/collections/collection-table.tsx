"use client";

import { collectionFieldType, formatCollectionNumber } from "@multica/core/collections";

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type { CellContext, ColumnDef, ColumnSizingState } from "@tanstack/react-table";
import { ChevronRight, GripVertical, Loader2, Maximize2, Plus, Trash2 } from "@multica/ui/icons";
import {
  collectionRecordOptions,
  collectionRecordsOptions,
  collectionHasHierarchy,
  type CollectionField,
  type CollectionQuery,
  type CollectionRecord,
} from "@multica/core/collections";
import type { DataViewRowHeight } from "@multica/core/data-source";
import { useWorkspaceId } from "@multica/core/hooks";
import { Button } from "@multica/ui/components/ui/button";
import {
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogClose,
} from "@multica/ui/components/ui/dialog";
import { Input } from "@multica/ui/components/ui/input";
import { Label } from "@multica/ui/components/ui/label";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@multica/ui/components/ui/context-menu";
import { cn } from "@multica/ui/lib/utils";
import { DataViewColumnHeader, DataViewTable, useFrozenRows } from "../data-view";
import { useLocale, useT } from "../i18n";
import { CollectionFieldEditor } from "./collection-cell";
import { CollectionFieldMenu, CollectionTitleMenu } from "./collection-field-menu";
import { FieldTypeIcon, fieldIsSortable, fieldIsFilterable, isRelation } from "./collection-fields";
import type { CollectionCommands } from "./use-collection-commands";
import { useCollectionHierarchy } from "./use-collection-hierarchy";

const ROW_HEIGHTS = {
  low: { pixels: 36, lines: 1 },
  medium: { pixels: 56, lines: 2 },
  high: { pixels: 88, lines: 4 },
  extra_high: { pixels: 128, lines: 6 },
} as const;

export const tableCapabilities = {
  layouts: ["table"],
  editing: "adapter",
  sideEffects: "none",
  sorting: "adapter",
} as const;

export interface CollectionTableActions {
  readOnly?: boolean;
  selection?: { rows: CollectionRecord[]; toggle: (row: CollectionRecord, checked: boolean) => void };
  canManage: boolean;
  fieldCount: number;
  sortBy: string;
  sortDir: "asc" | "desc";
  onSort: (fieldId: string, direction: "asc" | "desc") => void;
  onGroup: (fieldId: string) => void;
  onFilter: (fieldId: string) => void;
  onHide: (fieldId: string) => void;
  /** `anchor` is the header cell the field panel hangs under. */
  onEditField: (field: CollectionField, anchor: Element | null) => void;
  /** Renames the title column, the only thing about it that can change. */
  onEditTitle: (anchor: Element | null) => void;
  onArchiveField: (field: CollectionField) => void;
  onAddField: (anchor: Element | null) => void;
  onReorderField: (activeId: string, overId: string) => void;
  onOpenRecord: (recordId: string) => void;
}

interface CollectionCellMeta {
  renderCollectionCell: (context: CellContext<CollectionRecord, unknown>) => ReactNode;
}

// TanStack renders cell functions as React component types. Keep that type
// stable when live queries replace column callbacks, so editors retain drafts.
function CollectionCell(context: CellContext<CollectionRecord, unknown>) {
  const meta = context.column.columnDef.meta as CollectionCellMeta;
  return meta.renderCollectionCell(context);
}

/**
 * One page-able table of records. A grouped table renders one of these per
 * group so each group keeps its own server cursor.
 */
export function CollectionTable({
  collectionId,
  titleName,
  fields,
  query,
  commands,
  actions,
  selectedRecordId,
  newRecordFields,
  canCreate = true,
  showHeader = true,
  rowHeight = "low",
}: {
  collectionId: string;
  /** Label of the title column. */
  titleName: string;
  fields: CollectionField[];
  query: CollectionQuery;
  commands: CollectionCommands;
  actions: CollectionTableActions;
  selectedRecordId: string | null;
  /** Values a row created in this table starts with, e.g. its group. */
  newRecordFields?: Record<string, unknown>;
  canCreate?: boolean;
  showHeader?: boolean;
  rowHeight?: DataViewRowHeight;
}) {
  const rowSize = ROW_HEIGHTS[rowHeight];
  const multiline = rowHeight !== "low";
  const wsId = useWorkspaceId();
  const { t } = useT("issues");
  const locale = useLocale();
  const hierarchical = collectionHasHierarchy(query);
  const pages = useInfiniteQuery(
    collectionRecordsOptions(wsId, collectionId, hierarchical ? { ...query, parent_id: "root" } : query),
  );
  // A flat aggregate query includes descendants even before they are loaded.
  const sums = useInfiniteQuery({
    ...collectionRecordsOptions(wsId, collectionId, { ...query, parent_id: undefined, aggregate: true }),
    enabled: !!wsId && !!collectionId && fields.some((field) => field.type === "number" || field.type === "formula"),
  });
  const [editing, setEditing] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [newChild, setNewChild] = useState<{ source: string; record: CollectionRecord } | null>(null);
  const source = `${wsId}:${collectionId}`;
  const childParent = newChild?.source === source ? newChild.record : null;
  const [sizing, setSizing] = useState<ColumnSizingState>({ title: 240 });
  const headers = useRef(new Map<string, HTMLElement>());
  // The row being edited is read on its own, so it stays editable even after
  // a filter, group or page change would move it out of this table.
  const focused = useQuery(
    collectionRecordOptions(wsId, collectionId, editing?.split(":")[0] ?? null),
  );
  const roots = useMemo(
    () => pages.data?.pages.flatMap((page) => page.records) ?? [],
    [pages.data],
  );
  const hierarchy = useCollectionHierarchy(wsId, collectionId, query, roots, hierarchical);
  useEffect(() => {
    if (hierarchy.allExpanded && pages.hasNextPage && !pages.isFetching && !pages.isFetchNextPageError)
      void pages.fetchNextPage();
  }, [hierarchy.allExpanded, pages]);
  const draggedId = useRef<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const canMove = !actions.readOnly && !actions.sortBy && editing === null && !!commands.moveRecord && !commands.moveRecord.isPending;
  const hierarchyRef = useRef(hierarchy);
  hierarchyRef.current = hierarchy;
  const loaded = hierarchy.records;
  const identity = useMemo(
    () => ({
      workspaceId: wsId,
      namespace: "collection",
      sourceId: `${collectionId}:${query.group_by ?? ""}:${query.group_mode ?? "values"}:${query.group_key ?? ""}`,
    }),
    [wsId, collectionId, query.group_by, query.group_mode, query.group_key],
  );
  const reconcile = useCallback(
    (snapshot: CollectionRecord[]) => {
      const byId = new Map(loaded.map((row) => [row.id, row]));
      if (focused.data) {
        const visible = byId.get(focused.data.id);
        if (!visible || visible.revision <= focused.data.revision)
          byId.set(focused.data.id, focused.data);
      }
      return snapshot.map((row) => byId.get(row.id) ?? row);
    },
    [loaded, focused.data],
  );
  const rows = useFrozenRows(identity, loaded, editing, reconcile);

  const selectionRows = useRef(rows);
  selectionRows.current = rows;
  const columns = useMemo<ColumnDef<CollectionRecord>[]>(() => {
    const titleColumn: ColumnDef<CollectionRecord> = {
      id: "title",
      header: () => (
        <div
          ref={(node) => {
            if (node) headers.current.set("title", node);
            else headers.current.delete("title");
          }}
          className="normal-case tracking-normal"
        >
          <DataViewColumnHeader
            columnKey="title"
            reorderable={false}
            fillCell
            label={titleName}
            icon={<FieldTypeIcon type="text" />}
            sortField="title"
            sortBy={actions.sortBy}
            sortDirection={actions.sortDir}
            onSort={(id, direction) => actions.onSort(id, direction)}
            ascendingLabel={t(($) => $.cortex_table.sort_ascending)}
            descendingLabel={t(($) => $.cortex_table.sort_descending)}
            hideLabel={t(($) => $.cortex_table.hide_in_view)}
            reorderLabel={t(($) => $.cortex_table.reorder_field, { name: titleName })}
            menuContent={
              <CollectionTitleMenu
                name={titleName}
                canManage={actions.canManage}
                onEdit={() =>
                  actions.onEditTitle(
                    headers.current.get("title")?.closest("th") ?? null,
                  )
                }
                onSort={(direction) => actions.onSort("title", direction)}
              />
            }
          />
        </div>
      ),
      cell: ({ row }) => {
        const tree = hierarchyRef.current;
        const branch = tree.branch(row.original.id);
        return (
          <div
            className="flex h-(--collection-row-height) min-w-0 items-center gap-1"
            style={{ paddingLeft: Math.min(tree.depths.get(row.original.id) ?? 0, 12) * 16 }}
          >
            {!actions.readOnly && <Button
              variant="ghost"
              size="icon-xs"
              draggable={canMove}
              disabled={!canMove}
              className="shrink-0 cursor-grab touch-none active:cursor-grabbing"
              aria-label={t(($) => $.cortex_table.move_row, { title: row.original.title })}
              title={t(($) => actions.sortBy ? $.cortex_table.manual_sort_hint : $.cortex_table.move_row_hint)}
              onDragStart={(event) => {
                draggedId.current = row.original.id;
                event.dataTransfer.setData("text/plain", row.original.id);
                event.dataTransfer.effectAllowed = "move";
              }}
              onDragEnd={() => { draggedId.current = null; setDropTarget(null); }}
              onKeyDown={(event) => {
                if (!canMove || !event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
                event.preventDefault();
                const siblings = selectionRows.current.filter((item) => (item.parent_id ?? null) === (row.original.parent_id ?? null));
                const index = siblings.findIndex((item) => item.id === row.original.id);
                const target = siblings[index + (event.key === "ArrowUp" ? -1 : 1)];
                if (target) commands.moveRecord.mutate({ recordId: row.original.id, targetId: target.id, placement: event.key === "ArrowUp" ? "before" : "after" });
              }}
            ><GripVertical /></Button>}
            {hierarchical && <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t(($) => branch.expanded ? $.cortex_table.collapse_children : $.cortex_table.expand_children, { title: row.original.title })}
              aria-expanded={branch.expanded}
              disabled={!row.original.child_count || editing !== null}
              className={cn(!row.original.child_count && "invisible")}
              onClick={() => tree.toggle(row.original.id)}
            >
              {branch.loading
                ? <Loader2 className="animate-spin" />
                : <ChevronRight className={cn(branch.expanded && "rotate-90")} />}
            </Button>}
            <div className="min-w-0 flex-1">
              <TitleCell
                multiline={multiline}
                groupedByOption={query.group_mode === "options"}
                readOnly={actions.readOnly}
                record={row.original}
                renaming={renaming === row.original.id}
                onRenamingChange={(active) => {
                  setRenaming(active ? row.original.id : null);
                  setEditing(active ? `${row.original.id}:title` : null);
                }}
                onRename={(title) => void commands.setTitle(row.original, title)}
                onOpen={() => actions.onOpenRecord(row.original.id)}
                onDelete={() => commands.deleteRecord.mutate(row.original.id)}
                onAddChild={canCreate ? () => setNewChild({ source: `${wsId}:${collectionId}`, record: row.original }) : undefined}
              />
            </div>
            {branch.expanded && branch.error && <Button variant="ghost" size="xs" title={branch.error.message} onClick={branch.retry}>
              {t(($) => $.cortex_table.retry_children)}
            </Button>}
            {branch.expanded && branch.hasMore && <Button
              variant="ghost"
              size="icon-xs"
              disabled={branch.loading}
              aria-label={t(($) => $.cortex_table.load_more_children, { title: row.original.title })}
              onClick={branch.loadMore}
            ><Plus /></Button>}
          </div>
        );
      },
    };
    const fieldColumns = fields.map<ColumnDef<CollectionRecord>>((field) => ({
      id: field.id,
      size:
        field.type === "checkbox"
          ? 100
          : field.type === "multi_select" || field.type === "multi_actor" || isRelation(field)
            ? 200
            : 150,
      header: () => (
        <div
          ref={(node) => {
            if (node) headers.current.set(field.id, node);
            else headers.current.delete(field.id);
          }}
          className="normal-case tracking-normal"
        >
          <DataViewColumnHeader
            columnKey={field.id}
            reorderable={actions.canManage}
            fillCell
            label={field.name}
            icon={<FieldTypeIcon type={collectionFieldType(field)} />}
            sortField={fieldIsSortable(field) ? field.id : undefined}
            sortBy={actions.sortBy}
            sortDirection={actions.sortDir}
            onSort={(id, direction) => actions.onSort(id, direction)}
            ascendingLabel={t(($) => $.cortex_table.sort_ascending)}
            descendingLabel={t(($) => $.cortex_table.sort_descending)}
            hideLabel={t(($) => $.cortex_table.hide_in_view)}
            reorderLabel={t(($) => $.cortex_table.reorder_field, { name: field.name })}
            menuContent={
              <CollectionFieldMenu
                field={field}
                fieldCount={actions.fieldCount}
                canManage={actions.canManage}
                onEdit={() =>
                  actions.onEditField(
                    field,
                    headers.current.get(field.id)?.closest("th") ?? null,
                  )
                }
                onSort={
                  fieldIsSortable(field)
                    ? (direction) => actions.onSort(field.id, direction)
                    : undefined
                }
                onGroup={
                  () => actions.onGroup(field.id)
                }
                onFilter={
                  fieldIsFilterable(field)
                    ? () => actions.onFilter(field.id)
                    : undefined
                }
                onHide={() => actions.onHide(field.id)}
                onArchive={() => actions.onArchiveField(field)}
              />
            }
          />
        </div>
      ),
      cell: ({ row }) => {
        const key = `${row.original.id}:${field.id}`;
        return (
          <div className="-mx-4 h-(--collection-row-height) overflow-hidden">
            <CollectionFieldEditor
              multiline={multiline}
              readOnly={actions.readOnly}
              record={row.original}
              field={field}
              onSaveDate={(value, reminder) => commands.setDate(row.original, field.id, value, reminder)}
              onCreateOption={actions.canManage && commands.addOption ? (name) => commands.addOption(field.id, name) : undefined}
              onDeleteOption={actions.canManage && commands.deleteOption ? (id) => commands.deleteOption(field.id, id) : undefined}
              open={editing === key}
              onOpenChange={(open) => setEditing(open ? key : null)}
              onChange={(value, expectedValue) =>
                void commands.setField(row.original, field.id, value, expectedValue)
              }
              relation={{ link: commands.linkRecord, unlink: commands.unlinkRecord }}
              className={cn(field.type !== "checkbox" && "px-4")}
            />
          </div>
        );
      },
    }));
    // Takes the width the fields leave over, so "+" always sits right after
    // the last field instead of drifting to the far edge of a stretched table.
    const addColumn: ColumnDef<CollectionRecord> = {
      id: "__add",
      size: 48,
      enableResizing: false,
      meta: { grow: true },
      header: () =>
        actions.canManage ? (
          <Button
            variant="ghost"
            size={fields.length ? "icon-xs" : "xs"}
            className="-mx-2 text-muted-foreground normal-case tracking-normal"
            aria-label={t(($) => $.cortex_table.new_field)}
            onClick={(event) =>
              actions.onAddField(event.currentTarget.closest("th"))
            }
          >
            <Plus />
            {/* A table with no fields yet spells the action out. */}
            {fields.length === 0 && t(($) => $.cortex_table.new_field)}
          </Button>
        ) : null,
      cell: () => null,
    };
    const selectionColumns: ColumnDef<CollectionRecord>[] = actions.selection ? [{id: "__select", size: 44, enableResizing: false,
      header: () => <input type="checkbox" aria-label={t($=>$.cortex_bulk.select_page)} checked={selectionRows.current.length>0 && selectionRows.current.every(r=>actions.selection!.rows.some(s=>s.id===r.id))} onChange={e=>selectionRows.current.forEach(r=>actions.selection!.toggle(r,e.target.checked))}/>,
      cell: ({row}) => <input type="checkbox" aria-label={t($=>$.cortex_bulk.select_row,{title:row.original.title})} checked={actions.selection!.rows.some(r=>r.id===row.original.id)} onChange={e=>actions.selection!.toggle(row.original,e.target.checked)}/>
    }] : [];
    return [...selectionColumns, titleColumn, ...fieldColumns, addColumn].map((column) => {
      if (typeof column.cell !== "function") return column;
      return {
        ...column,
        cell: CollectionCell,
        meta: { ...column.meta, renderCollectionCell: column.cell },
      };
    });
  }, [titleName, fields, actions, commands, editing, renaming, t, hierarchical, wsId, collectionId, canCreate, canMove, multiline, query.group_mode]);

  const total = pages.data?.pages[0]?.total ?? 0;
  return (
    <Dialog open={childParent !== null} onOpenChange={(open) => {
      if (!open && !commands.createRecord.isPending) setNewChild(null);
    }}>
      <div
        className="@container flex min-h-0 flex-col"
        data-row-height={rowHeight}
        style={{ "--collection-row-height": `${rowSize.pixels}px`, "--collection-row-lines": rowSize.lines } as CSSProperties}
        data-selected-record={selectedRecordId ?? undefined}
      >
        {hierarchical && (roots.some((record) => record.child_count) || pages.hasNextPage) && <div className="flex items-center gap-1 px-4 py-1">
          <Button variant="ghost" size="xs" disabled={editing !== null || hierarchy.allExpanded} aria-busy={hierarchy.allExpanded && (hierarchy.loading || pages.isFetching)} onClick={hierarchy.expandAll}>
            {hierarchy.allExpanded && (hierarchy.loading || pages.isFetching) && <Loader2 className="animate-spin" />}
            {t(($) => $.cortex_table.expand_all)}
          </Button>
          <Button variant="ghost" size="xs" disabled={editing !== null} onClick={hierarchy.collapseAll}>{t(($) => $.cortex_table.collapse_all)}</Button>
        </div>}
        <DataViewTable
          trailingRow={(pages.error || pages.hasNextPage || (!actions.readOnly && canCreate)) ? (
            // Follow horizontal scrolling without sticking to the viewport bottom.
            <div className="sticky left-0 flex w-[100cqw] max-w-full flex-col">
              {pages.error && (
                <p role="alert" className="px-4 py-2 text-caption text-destructive">
                  {pages.error.message}
                </p>
              )}
              {pages.hasNextPage && (
                <button
                  type="button"
                  className="border-b px-4 py-2 text-left text-caption text-muted-foreground hover:bg-accent/40"
                  disabled={pages.isFetching}
                  onClick={() => void pages.fetchNextPage()}
                >
                  {t(($) => $.cortex_table.load_more, {
                    loaded: roots.length,
                    total,
                  })}
                </button>
              )}
              {!actions.readOnly && canCreate && <NewRecordRow
                pending={commands.createRecord.isPending}
                onCreate={(title) =>
                  commands.createRecord.mutateAsync({ title, fields: newRecordFields })
                }
              />}
            </div>
          ) : undefined}
          footer={fields.some((field) => field.type === "number" || (field.type === "formula" && (sums.isError || sums.data?.pages[0]?.sums?.[field.id] !== undefined))) ? (id) => {
            const field = fields.find((item) => item.id === id);
            if (!field || (field.type !== "number" && field.type !== "formula")) return null;
            if (sums.isError) return <Button type="button" variant="ghost" size="xs" title={sums.error.message} onClick={() => void sums.refetch()}>{t(($) => $.table.load_failed_retry)}</Button>;
            const value = sums.data?.pages[0]?.sums?.[id];
            if (field.type === "formula" && value === undefined && !sums.isLoading && !sums.isError) return null;
            const total = value === undefined ? (sums.isLoading ? "…" : "—")
              : formatCollectionNumber(Number(value), field.config.number_format, locale);
            return <span title={t(($) => $.cortex_table.sum_hint)}>{t(($) => $.cortex_table.sum)} {total}</span>;
          } : undefined}
          sourceIdentity={identity}
          rows={rows}
          rowId={(row) => row.id}
          columns={columns}
          getRowProps={(row) => ({
            "data-collection-record": row.original.id,
            className: cn("h-(--collection-row-height)", dropTarget === row.original.id && "outline outline-2 outline-ring"),
            onDragOver: (event) => {
              const active = rows.find((item) => item.id === draggedId.current);
              if (!canMove || !active || active.id === row.original.id || (active.parent_id ?? null) !== (row.original.parent_id ?? null)) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              setDropTarget(row.original.id);
            },
            onDrop: (event) => {
              const active = rows.find((item) => item.id === draggedId.current);
              draggedId.current = null;
              setDropTarget(null);
              if (!canMove || !active || active.id === row.original.id || (active.parent_id ?? null) !== (row.original.parent_id ?? null)) return;
              event.preventDefault();
              const bounds = event.currentTarget.getBoundingClientRect();
              commands.moveRecord.mutate({ recordId: active.id, targetId: row.original.id, placement: event.clientY < bounds.top + bounds.height / 2 ? "before" : "after" });
            },
          })}
          visibleColumnIds={fields.map((field) => field.id)}
          columnSizing={sizing}
          onColumnSizingChange={setSizing}
          onReorderColumn={actions.onReorderField}
          columnPinning={{ left: actions.selection ? ["__select", "title"] : ["title"], right: [] }}
          capabilities={tableCapabilities}
          emptyMessage={
            pages.isLoading
              ? t(($) => $.cortex.loading)
              : t(($) => $.cortex_table.no_records)
          }
          className={cn(
            !showHeader && "[&_thead]:hidden",
            "[&_tbody_tr[data-collection-record]>td]:py-0",
          )}
        />
      </div>
      {childParent && <NewChildDialog
        key={childParent.id}
        record={childParent}
        commands={commands}
        fields={newRecordFields}
        onCreated={() => {
          hierarchyRef.current.toggle(childParent.id, true);
          setNewChild(null);
        }}
      />}
    </Dialog>
  );
}

function TitleCell({
  multiline = false,
  groupedByOption = false,
  readOnly=false,
  record,
  renaming,
  onRenamingChange,
  onRename,
  onOpen,
  onDelete,
  onAddChild,
}: {
  multiline?: boolean;
  groupedByOption?: boolean;
  record: CollectionRecord;
  readOnly?: boolean;
  renaming: boolean;
  onRenamingChange: (renaming: boolean) => void;
  onRename: (title: string) => void;
  onOpen: () => void;
  onDelete: () => void;
  onAddChild?: () => void;
}) {
  const { t } = useT("issues");
  const [draft, setDraft] = useState(record.title);
  if (renaming && !readOnly)
    return (
      <input
        autoFocus
        aria-label={t(($) => $.cortex_table.record_title_of, { title: record.title })}
        className="-mx-1 w-full rounded-xs bg-background px-1 text-label outline-none ring-2 ring-ring/40"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => {
          if (draft.trim() !== record.title) onRename(draft.trim());
          onRenamingChange(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
          if (event.key === "Escape") {
            setDraft(record.title);
            onRenamingChange(false);
          }
        }}
      />
    );
  return (
    <ContextMenu>
      <ContextMenuTrigger className="relative flex min-w-0 items-center">
        <button
          type="button"
          className={cn("min-w-0 flex-1 text-left text-body", multiline ? "line-clamp-(--collection-row-lines) whitespace-pre-wrap break-words" : "truncate")}
          title={record.title}
          aria-label={t(($) => readOnly ? $.cortex_table.open_record : $.cortex_table.rename_record, { title: record.title })}
          onClick={() => {
            if(readOnly) {onOpen();return;}
            setDraft(record.title);
            onRenamingChange(true);
          }}
        >
          {record.title || (
            <span className="font-normal text-muted-foreground">
              {t(($) => $.cortex_table.untitled)}
            </span>
          )}
        </button>
        <div className="pointer-events-none absolute right-0 flex items-center gap-1 bg-background opacity-0 group-hover:pointer-events-auto group-hover:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100">
        {!readOnly && onAddChild && <DialogTrigger render={
          <Button
            variant="ghost"
            size="icon-xs"
            className="shrink-0 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"
            aria-label={t(($) => $.cortex_table.add_child_to, { title: record.title })}
            onClick={onAddChild}
          />
        }><Plus /></DialogTrigger>}
        <Button
          variant="ghost"
          size="icon-xs"
          className="shrink-0"
          aria-label={t(($) => $.cortex_table.open_record, { title: record.title })}
          onClick={onOpen}
        >
          <Maximize2 className="size-3" />
        </Button>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-44">
        <ContextMenuItem onClick={onOpen}>
          <Maximize2 />
          {t(($) => $.cortex_table.open)}
        </ContextMenuItem>
        <ContextMenuItem variant="destructive" disabled={readOnly} onClick={onDelete}>
          <Trash2 />
          {t(($) => $.cortex_table.move_to_trash)}
        </ContextMenuItem>
        {groupedByOption && !readOnly && <p className="px-2 py-1 text-caption text-muted-foreground">{t(($) => $.cortex_table.grouped_delete_hint)}</p>}
        {!!record.child_count && <p className="px-2 py-1 text-caption text-muted-foreground">{t(($) => $.cortex_table.delete_parent_hint)}</p>}
      </ContextMenuContent>
    </ContextMenu>
  );
}

function NewChildDialog({
  record,
  commands,
  fields,
  onCreated,
}: {
  record: CollectionRecord;
  commands: CollectionCommands;
  fields?: Record<string, unknown>;
  onCreated: () => void;
}) {
  const { t } = useT("issues");
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
      <DialogContent>
        <form onSubmit={(event) => {
          event.preventDefault();
          if (!title.trim() || commands.createRecord.isPending) return;
          setError(null);
          void commands.createRecord.mutateAsync({
            title: title.trim(), fields, parentId: record.id,
          }).then(() => {
            onCreated();
            setTitle("");
          }).catch((cause: unknown) =>
            setError(cause instanceof Error ? cause.message : String(cause)),
          );
        }}>
          <DialogHeader>
            <DialogTitle>{t(($) => $.cortex_table.add_child_to, { title: record.title })}</DialogTitle>
          </DialogHeader>
          <Label className="my-4 flex flex-col items-stretch gap-2">
            {t(($) => $.cortex_table.record_title)}
            <Input
              autoFocus
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              disabled={commands.createRecord.isPending}
            />
          </Label>
          {error && <p role="alert" className="mb-4 text-caption text-destructive">{error}</p>}
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" disabled={commands.createRecord.isPending} />}>
              {t(($) => $.cortex_table.cancel)}
            </DialogClose>
            <Button type="submit" disabled={!title.trim() || commands.createRecord.isPending} aria-busy={commands.createRecord.isPending}>
              {t(($) => $.cortex_table.add_child)}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
  );
}

/** Inline "+ New row" line under a table (Enter keeps it open for the next). */
function NewRecordRow({
  pending,
  onCreate,
}: {
  pending: boolean;
  onCreate: (title: string) => Promise<unknown>;
}) {
  const { t } = useT("issues");
  const [active, setActive] = useState(false);
  const [title, setTitle] = useState("");
  if (!active)
    return (
      <button
        type="button"
        className="flex w-full items-center gap-1.5 border-b px-4 py-2 text-left text-label text-muted-foreground hover:bg-accent/40"
        onClick={() => setActive(true)}
      >
        <Plus className="size-3.5" />
        {t(($) => $.cortex_table.new_row)}
      </button>
    );
  return (
    <form
      className="flex items-center gap-1.5 border-b px-4 py-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        if (!title.trim() || pending) return;
        void onCreate(title.trim()).then(() => setTitle(""));
      }}
    >
      <Plus className="size-3.5 text-muted-foreground" />
      <input
        autoFocus
        aria-label={t(($) => $.cortex_table.new_row_title)}
        placeholder={t(($) => $.cortex_table.new_row_placeholder)}
        className="min-w-0 flex-1 bg-transparent text-label outline-none"
        value={title}
        disabled={pending}
        onChange={(event) => setTitle(event.target.value)}
        onBlur={() => {
          if (!title.trim()) setActive(false);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            setTitle("");
            setActive(false);
          }
        }}
      />
    </form>
  );
}
