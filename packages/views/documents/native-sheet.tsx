"use client";

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  changeSheetAxis,
  cellInput,
  columnName,
  editSheetCell,
  readSheet,
  resizeSheet,
  styleSheetCell,
  type SheetCell,
  type SheetStyle,
} from "@multica/core/documents/sheet";
import {
  documentBlocks,
  parseDocumentSource,
  type ParsedDocumentBody,
} from "@multica/core/documents/source";
import type { DocumentBlockPreview } from "@multica/core/documents/diff";
import type { DocumentContent } from "@multica/core/documents/schema";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import {
  Popover,
  PopoverTrigger,
  PopoverContent,
  PopoverTitle,
} from "@multica/ui/components/ui/popover";
import { useT } from "../i18n";
import { useDocumentPrinting } from "./use-document-printing";
import { sheetPrintBands } from "./export/sheet-format";
import "./document-reading.css";

export type DocumentCalculationSnapshot = Pick<
  DocumentContent,
  "body" | "sheets"
> & { source_hash?: string };
const DocumentCalculationContext = createContext<{
  sheets?: DocumentCalculationSnapshot["sheets"];
  payloads?: ReadonlyMap<string, string>;
}>({});

export function DocumentCalculationProvider({
  snapshot, currentBody, parsedBody, preview, children,
}: {
  snapshot?: DocumentCalculationSnapshot;
  currentBody: string;
  parsedBody?: ParsedDocumentBody;
  preview?: DocumentBlockPreview;
  children: ReactNode;
}) {
  const sheets = snapshot?.sheets;
  // Pending edits still show the last values, but cannot confirm any sheet.
  const confirmedBody = snapshot?.source_hash && snapshot.body === currentBody
    ? currentBody : undefined;
  const source = parsedBody?.body === confirmedBody ? parsedBody?.parsed : undefined;
  const row = preview && preview.source === parsedBody ? preview.block : undefined;
  const payloads = useMemo(() => {
    if (confirmedBody === undefined || !sheets) return;
    // Comparisons mount one provider per row. Avoid scanning the whole side per row.
    if (row ? !row.columns && row.kind !== "multica-sheet" : Object.keys(sheets).length === 0) return;
    let saved = source;
    if (!saved) {
      try {
        saved = parseDocumentSource(confirmedBody);
      } catch {
        return undefined;
      }
    }
    const blocks = documentBlocks(row ? { ...saved, blocks: [row] } : saved);
    const result = new Map<string, string>();
    for (const block of blocks) {
      if (block.kind === "multica-sheet" && block.payload && sheets[block.id]) {
        result.set(block.id, block.payload);
      }
    }
    return result;
  }, [confirmedBody, source, row, sheets]);
  const value = useMemo(() => ({ sheets, payloads }), [sheets, payloads]);
  return <DocumentCalculationContext.Provider value={value}>{children}</DocumentCalculationContext.Provider>;
}

function cellStyle(style?: SheetStyle): CSSProperties {
  const color = (value?: string) =>
    value ? "#" + value.replace(/^#/, "") : undefined;
  const borders: CSSProperties = {};
  for (const border of style?.borders ?? []) {
    const value = border.style
      ? `${border.style === 2 || border.style === 5 ? 2 : 1}px ${border.style === 3 ? "dashed" : border.style === 4 ? "dotted" : border.style === 6 ? "double" : "solid"} ${color(border.color) ?? "currentColor"}`
      : undefined;
    if (border.type === "top") borders.borderTop = value;
    if (border.type === "bottom") borders.borderBottom = value;
    if (border.type === "left") borders.borderLeft = value;
    if (border.type === "right") borders.borderRight = value;
  }
  return {
    fontWeight: style?.bold ? 700 : undefined,
    fontStyle: style?.italic ? "italic" : undefined,
    color: color(style?.color),
    backgroundColor: color(style?.background),
    textAlign: style?.alignment ?? "left",
    ...borders,
  };
}

interface NativeSheetProps {
  raw: string;
  onChange?: (raw: string) => void;
}

export function NativeSheet({
  raw,
  onChange,
  fallback,
}: NativeSheetProps & { fallback?: ReactNode }) {
  const canFallback = fallback !== undefined;
  const sheet = useMemo(() => {
    try {
      return readSheet(raw);
    } catch (error) {
      // Historical readers preserve invalid source. Editing still requires a valid model.
      if (!canFallback) throw error;
      return null;
    }
  }, [raw, canFallback]);
  return sheet ? <SheetGrid raw={raw} sheet={sheet} onChange={onChange} /> : fallback;
}

function SheetGrid({ raw, sheet, onChange }: NativeSheetProps & { sheet: ReturnType<typeof readSheet> }) {
  const { t } = useT("issues");
  const printing = useDocumentPrinting();
  const { sheets, payloads } = useContext(DocumentCalculationContext);
  const calculation = sheets?.[sheet.id];
  const pending = !calculation || payloads?.get(sheet.id) !== raw;
  const [selection, setSelection] = useState<[string, string]>([
    sheet.rows[0]!,
    sheet.columns[0]!,
  ]);
  const row = sheet.rows.includes(selection[0]) ? selection[0] : sheet.rows[0]!;
  const column = sheet.columns.includes(selection[1])
    ? selection[1]
    : sheet.columns[0]!;
  const r = sheet.rows.indexOf(row),
    c = sheet.columns.indexOf(column);
  const address = columnName(c) + (r + 1);
  const cell = sheet.cells[row + ":" + column];
  const style = cell?.styleId ? sheet.styles[cell.styleId] : undefined;
  const [error, setError] = useState<string | null>(null);
  const scroll = useRef<HTMLDivElement>(null),
    input = useRef<HTMLInputElement>(null);
  const rowSize = (i: number) =>
    Math.max(28, ((sheet.rowHeights[sheet.rows[i]!] ?? 21) * 4) / 3);
  const columnSize = (i: number) =>
    Math.max(60, (sheet.columnWidths[sheet.columns[i]!] ?? 16) * 7 + 12);
  const virtualRows = useVirtualizer({
    count: sheet.rows.length > 50 ? sheet.rows.length : 0,
    getScrollElement: () => scroll.current,
    estimateSize: rowSize,
    paddingStart: 28,
    scrollPaddingStart: 28,
    overscan: 3,
    initialRect: { width: 800, height: 300 },
  });
  const virtualColumns = useVirtualizer({
    count: sheet.columns.length > 20 ? sheet.columns.length : 0,
    getScrollElement: () => scroll.current,
    estimateSize: columnSize,
    horizontal: true,
    paddingStart: 44,
    scrollPaddingStart: 44,
    overscan: 2,
    initialRect: { width: 800, height: 300 },
  });
  const anchorRoot = useRef<HTMLElement>(null);
  useEffect(() => {
    const node = anchorRoot.current;
    const locate = (event: Event) => {
      const detail: unknown = (event as CustomEvent).detail;
      if (
        !detail ||
        typeof detail !== "object" ||
        !("row_id" in detail) ||
        !("column_id" in detail)
      )
        return;
      const rowId = detail.row_id,
        colId = detail.column_id;
      if (typeof rowId !== "string" || typeof colId !== "string") return;
      const ri = sheet.rows.indexOf(rowId),
        ci = sheet.columns.indexOf(colId);
      if (ri < 0 || ci < 0) return;
      setSelection([rowId, colId]);
      if (sheet.rows.length > 50)
        virtualRows.scrollToIndex(ri, { align: "center" });
      if (sheet.columns.length > 20)
        virtualColumns.scrollToIndex(ci, { align: "center" });
    };
    node?.addEventListener("multica:locate-cell", locate);
    return () => node?.removeEventListener("multica:locate-cell", locate);
  }, [sheet.rows, sheet.columns, virtualRows, virtualColumns]);
  const dimensions = JSON.stringify([sheet.rowHeights, sheet.columnWidths]);
  useEffect(() => {
    virtualRows.measure();
    virtualColumns.measure();
  }, [dimensions, virtualRows, virtualColumns]);
  const positions = (
    count: number,
    size: (i: number) => number,
    start: number,
  ) =>
    Array.from({ length: count }, (_, index) => {
      const item = { index, start, size: size(index) };
      start += item.size;
      return item;
    });
  const rows =
    sheet.rows.length > 50
      ? virtualRows.getVirtualItems()
      : positions(sheet.rows.length, rowSize, 28);
  const columns =
    sheet.columns.length > 20
      ? virtualColumns.getVirtualItems()
      : positions(sheet.columns.length, columnSize, 44);
  const height =
    sheet.rows.length > 50
      ? virtualRows.getTotalSize()
      : (rows.at(-1)?.start ?? 28) + (rows.at(-1)?.size ?? 0);
  const width =
    sheet.columns.length > 20
      ? virtualColumns.getTotalSize()
      : (columns.at(-1)?.start ?? 44) + (columns.at(-1)?.size ?? 0);
  const update = (operation: () => string) => {
    if (!onChange) return;
    try {
      onChange(operation());
      setError(null);
    } catch {
      setError(t(($) => $.native_sheet.change_failed));
    }
  };
  const format = (value: Partial<SheetStyle>) =>
    update(() => styleSheetCell(raw, row, column, value));
  const selectClass = "h-8 rounded-md border bg-background px-2 text-label";
  const move = (rowIndex: number, columnIndex: number) => {
    const nr = Math.max(0, Math.min(sheet.rows.length - 1, rowIndex)),
      nc = Math.max(0, Math.min(sheet.columns.length - 1, columnIndex));
    setSelection([sheet.rows[nr]!, sheet.columns[nc]!]);
    if (sheet.rows.length > 50) virtualRows.scrollToIndex(nr);
    if (sheet.columns.length > 20) virtualColumns.scrollToIndex(nc);
    requestAnimationFrame(() =>
      scroll.current
        ?.querySelector<HTMLButtonElement>(
          `[data-cell-address="${columnName(nc)}${nr + 1}"]`,
        )
        ?.focus(),
    );
  };
  return (
    <section
      className="my-3 min-w-0 space-y-2 rounded-md border bg-background p-2"
      aria-label={t(($) => $.native_sheet.title)}
      data-native-sheet={sheet.id}
      ref={anchorRoot}
    >
      {printing && (
        <div data-document-print-only="" data-document-print-sheet="">
          {sheetPrintBands(
            sheet.columns.map((_, index) => columnSize(index) * 15),
          ).map((band) => (
            <section
              key={band.start}
              style={{ breakBefore: band.start ? "page" : "auto" }}
            >
              <table
                style={{
                  tableLayout: "fixed",
                  width:
                    (480 + band.widths.reduce((a, b) => a + b, 0)) / 20 + "pt",
                }}
              >
                <colgroup>
                  <col style={{ width: "24pt" }} />
                  {band.widths.map((width, index) => (
                    <col key={index} style={{ width: width / 20 + "pt" }} />
                  ))}
                </colgroup>
                <thead>
                  <tr>
                    <th>#</th>
                    {sheet.columns
                      .slice(band.start, band.end)
                      .map((col, index) => (
                        <th key={col}>{columnName(band.start + index)}</th>
                      ))}
                  </tr>
                </thead>
                <tbody>
                  {sheet.rows.map((rowId, index) => (
                    <tr
                      key={rowId}
                      style={{ height: (sheet.rowHeights[rowId] ?? 21) + "pt" }}
                    >
                      <th scope="row">{index + 1}</th>
                      {sheet.columns
                        .slice(band.start, band.end)
                        .map((columnId) => {
                          const key = rowId + ":" + columnId,
                            cell = sheet.cells[key];
                          return (
                            <td
                              key={columnId}
                              style={cellStyle(
                                cell?.styleId
                                  ? sheet.styles[cell.styleId]
                                  : undefined,
                              )}
                            >
                              {calculation?.cells[key]?.display ??
                                (cell?.formula || cellInput(cell))}
                            </td>
                          );
                        })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          ))}
          <p>
            {pending
              ? t(($) => $.native_sheet.pending)
              : t(($) => $.native_sheet.calculated)}
          </p>
        </div>
      )}
      <div role="status" className="text-caption text-muted-foreground">
        {pending
          ? t(($) => $.native_sheet.pending)
          : t(($) => $.native_sheet.calculated)}
      </div>
      {calculation?.error && <p role="alert">{calculation.error}</p>}
      {error && <p role="alert">{error}</p>}
      {onChange && (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex min-w-40 flex-1 items-center gap-2 text-label">
              {address}
              <Input
                ref={input}
                aria-label={t(($) => $.native_sheet.cell, { address })}
                value={cellInput(cell)}
                onChange={(event) =>
                  update(() =>
                    editSheetCell(raw, row, column, event.target.value),
                  )
                }
              />
            </label>
            <select
              className={selectClass}
              disabled={!!cell?.formula}
              aria-label={t(($) => $.native_sheet.type)}
              value={cell?.type ?? "text"}
              onChange={(event) =>
                update(() =>
                  editSheetCell(
                    raw,
                    row,
                    column,
                    cellInput(cell),
                    event.target.value as SheetCell["type"],
                  ),
                )
              }
            >
              <option value="text">{t(($) => $.native_sheet.text)}</option>
              <option value="number">{t(($) => $.native_sheet.number)}</option>
              <option value="boolean">
                {t(($) => $.native_sheet.boolean)}
              </option>
              <option value="date">{t(($) => $.native_sheet.date)}</option>
            </select>
            <Popover>
              <PopoverTrigger render={<Button size="sm" variant="outline" />}>
                {t(($) => $.native_sheet.format)}
              </PopoverTrigger>
              <PopoverContent
                align="end"
                className="grid max-h-[min(32rem,var(--available-height))] gap-2 overflow-y-auto p-3"
              >
                <PopoverTitle className="sr-only">
                  {t(($) => $.native_sheet.format)}
                </PopoverTitle>
                <label className="grid gap-1 text-label">
                  {t(($) => $.native_sheet.number_format)}
                  <Input
                    value={style?.numberFormat ?? "General"}
                    list={`formats-${sheet.id}`}
                    onChange={(event) =>
                      format({ numberFormat: event.target.value })
                    }
                  />
                </label>
                <datalist id={`formats-${sheet.id}`}>
                  {["General", "0.00", "0.00%", "$0.00", "yyyy-mm-dd", "@"].map(
                    (value) => (
                      <option key={value} value={value} />
                    ),
                  )}
                </datalist>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant={style?.bold ? "secondary" : "outline"}
                    aria-pressed={!!style?.bold}
                    onClick={() => format({ bold: !style?.bold })}
                  >
                    {t(($) => $.native_sheet.bold)}
                  </Button>
                  <Button
                    size="sm"
                    variant={style?.italic ? "secondary" : "outline"}
                    aria-pressed={!!style?.italic}
                    onClick={() => format({ italic: !style?.italic })}
                  >
                    {t(($) => $.native_sheet.italic)}
                  </Button>
                </div>
                <label className="flex items-center justify-between text-label">
                  {t(($) => $.native_sheet.text_color)}
                  <input
                    type="color"
                    value={"#" + (style?.color ?? "111111").replace(/^#/, "")}
                    onChange={(event) => format({ color: event.target.value })}
                  />
                </label>
                <label className="flex items-center justify-between text-label">
                  {t(($) => $.native_sheet.background)}
                  <input
                    type="color"
                    value={
                      "#" + (style?.background ?? "ffffff").replace(/^#/, "")
                    }
                    onChange={(event) =>
                      format({ background: event.target.value })
                    }
                  />
                </label>
                <select
                  className={selectClass}
                  aria-label={t(($) => $.native_sheet.alignment)}
                  value={style?.alignment ?? "left"}
                  onChange={(event) =>
                    format({
                      alignment: event.target.value as SheetStyle["alignment"],
                    })
                  }
                >
                  <option value="left">{t(($) => $.native_sheet.left)}</option>
                  <option value="center">
                    {t(($) => $.native_sheet.center)}
                  </option>
                  <option value="right">
                    {t(($) => $.native_sheet.right)}
                  </option>
                </select>
                <Button
                  size="sm"
                  variant="outline"
                  aria-pressed={!!style?.borders?.length}
                  onClick={() =>
                    format({
                      borders: style?.borders?.length
                        ? []
                        : (["left", "right", "top", "bottom"] as const).map(
                            (type) => ({ type, style: 1, color: "888888" }),
                          ),
                    })
                  }
                >
                  {t(($) => $.native_sheet.borders)}
                </Button>
                <label className="grid gap-1 text-label">
                  {t(($) => $.native_sheet.row_height)}
                  <Input
                    type="number"
                    min={1}
                    max={409}
                    value={sheet.rowHeights[row] ?? 21}
                    onChange={(event) =>
                      update(() =>
                        resizeSheet(
                          raw,
                          "rows",
                          row,
                          Number(event.target.value),
                        ),
                      )
                    }
                  />
                </label>
                <label className="grid gap-1 text-label">
                  {t(($) => $.native_sheet.column_width)}
                  <Input
                    type="number"
                    min={1}
                    max={255}
                    value={sheet.columnWidths[column] ?? 16}
                    onChange={(event) =>
                      update(() =>
                        resizeSheet(
                          raw,
                          "columns",
                          column,
                          Number(event.target.value),
                        ),
                      )
                    }
                  />
                </label>
              </PopoverContent>
            </Popover>
          </div>
          <div className="flex flex-wrap gap-1">
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                update(() => changeSheetAxis(raw, "rows", r, false))
              }
            >
              {t(($) => $.native_sheet.row_before)}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                update(() => changeSheetAxis(raw, "rows", r + 1, false))
              }
            >
              {t(($) => $.native_sheet.row_after)}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={sheet.rows.length === 1}
              onClick={() =>
                update(() => changeSheetAxis(raw, "rows", r, true))
              }
            >
              {t(($) => $.native_sheet.delete_row)}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                update(() => changeSheetAxis(raw, "columns", c, false))
              }
            >
              {t(($) => $.native_sheet.column_before)}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              onClick={() =>
                update(() => changeSheetAxis(raw, "columns", c + 1, false))
              }
            >
              {t(($) => $.native_sheet.column_after)}
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={sheet.columns.length === 1}
              onClick={() =>
                update(() => changeSheetAxis(raw, "columns", c, true))
              }
            >
              {t(($) => $.native_sheet.delete_column)}
            </Button>
          </div>
        </>
      )}
      <div
        ref={scroll}
        className="relative max-h-80 overflow-auto border"
        style={{ height: Math.min(height + 2, 320) }}
      >
        <div
          role="grid"
          aria-label={t(($) => $.native_sheet.title)}
          aria-rowcount={sheet.rows.length + 1}
          aria-colcount={sheet.columns.length + 1}
          aria-readonly={!onChange}
          style={{ height, width, position: "relative" }}
        >
          <div
            role="row"
            className="sticky top-0 z-20 h-7 bg-muted"
            style={{ width }}
          >
            <span
              role="columnheader"
              className="sticky left-0 z-20 inline-block w-11 bg-muted"
            />
            {columns.map((col) => (
              <span
                role="columnheader"
                key={sheet.columns[col.index]}
                className="absolute border-r px-2 text-center text-caption"
                style={{ left: col.start, width: col.size }}
              >
                {columnName(col.index)}
              </span>
            ))}
          </div>
          {rows.map((line) => (
            <div
              role="row"
              aria-rowindex={line.index + 2}
              key={sheet.rows[line.index]}
              style={{
                position: "absolute",
                top: line.start,
                height: line.size,
                width,
              }}
            >
              <span
                role="rowheader"
                className="sticky left-0 z-10 inline-flex h-full w-11 items-center justify-center border-b bg-muted text-caption"
              >
                {line.index + 1}
              </span>
              {columns.map((col) => {
                const rowId = sheet.rows[line.index]!,
                  colId = sheet.columns[col.index]!,
                  key = rowId + ":" + colId,
                  current = sheet.cells[key];
                const display =
                  calculation?.cells[key]?.display ??
                  (current?.formula ? current.formula : cellInput(current));
                const selected = rowId === row && colId === column,
                  name = columnName(col.index) + (line.index + 1);
                return (
                  <button
                    key={colId}
                    type="button"
                    role="gridcell"
                    aria-colindex={col.index + 2}
                    aria-selected={selected}
                    aria-label={name + ": " + display}
                    tabIndex={selected ? 0 : -1}
                    data-cell-address={name}
                    data-document-row={rowId}
                    data-document-column={colId}
                    className={
                      "absolute top-0 h-full overflow-hidden whitespace-nowrap border-b border-r px-2 text-label outline-none focus-visible:ring-2 focus-visible:ring-ring " +
                      (selected
                        ? "ring-2 ring-inset ring-primary"
                        : "hover:bg-muted/50")
                    }
                    style={{
                      left: col.start,
                      width: col.size,
                      ...cellStyle(
                        current?.styleId
                          ? sheet.styles[current.styleId]
                          : undefined,
                      ),
                    }}
                    onClick={() => setSelection([rowId, colId])}
                    onDoubleClick={() => input.current?.focus()}
                    onKeyDown={(event) => {
                      const delta = (
                        {
                          ArrowUp: [-1, 0],
                          ArrowDown: [1, 0],
                          ArrowLeft: [0, -1],
                          ArrowRight: [0, 1],
                        } as Record<string, number[]>
                      )[event.key];
                      if (delta) {
                        event.preventDefault();
                        move(line.index + delta[0]!, col.index + delta[1]!);
                      } else if (
                        onChange &&
                        (event.key === "Enter" || event.key === "F2")
                      ) {
                        event.preventDefault();
                        input.current?.focus();
                      }
                    }}
                  >
                    {display}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}
