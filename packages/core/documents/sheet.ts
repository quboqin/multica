import {
  applyEdits,
  findNodeAtLocation,
  modify,
  parseTree,
  type Edit,
  type Node,
} from "jsonc-parser";
import { z } from "zod";

const identity = z
  .string()
  .min(1)
  .refine((id) => !id.includes(":"));
const border = z.object({
  type: z.enum(["left", "right", "top", "bottom"]),
  style: z.number().int().min(0).max(13),
  color: z.string().optional(),
});
export const sheetCellSchema = z.object({
  type: z.enum(["text", "number", "boolean", "date"]).optional(),
  value: z
    .union([z.string(), z.number().finite(), z.boolean(), z.null()])
    .optional(),
  formula: z.string().optional(),
  styleId: z.string().optional(),
});
export const sheetStyleSchema = z.object({
  numberFormat: z.string().optional(),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  color: z.string().optional(),
  background: z.string().optional(),
  alignment: z.enum(["left", "center", "right"]).optional(),
  borders: z.array(border).optional(),
});
const sheetSchema = z.object({
  schemaVersion: z.literal(1),
  id: identity,
  rows: z.array(identity).min(1).max(1048576),
  columns: z.array(identity).min(1).max(16384),
  cells: z.record(z.string(), sheetCellSchema).default({}),
  styles: z.record(z.string(), sheetStyleSchema).default({}),
  rowHeights: z.record(z.string(), z.number().positive().max(409)).default({}),
  columnWidths: z
    .record(z.string(), z.number().positive().max(255))
    .default({}),
});
export type NativeSheet = z.infer<typeof sheetSchema>;
export type SheetCell = z.infer<typeof sheetCellSchema>;
export type SheetStyle = z.infer<typeof sheetStyleSchema>;
export const maxSheetCells = 10000;

export function readSheet(raw: string): NativeSheet {
  const sheet = sheetSchema.parse(JSON.parse(raw));
  if (
    new Set(sheet.rows).size !== sheet.rows.length ||
    new Set(sheet.columns).size !== sheet.columns.length
  )
    throw new Error("Duplicate sheet identity");
  if (Object.keys(sheet.cells).length > maxSheetCells)
    throw new Error("Sheet exceeds 10,000 used cells");
  const rows = new Set(sheet.rows),
    columns = new Set(sheet.columns);
  for (const key of Object.keys(sheet.cells)) {
    const [row, column, extra] = key.split(":");
    if (extra !== undefined || !rows.has(row!) || !columns.has(column!))
      throw new Error("Cell has no row or column");
  }
  return sheet;
}

// Modify only named paths. Never stringify the decoded model: newer clients'
// unknown fields may contain numeric lexemes a JS Number cannot represent.
function patch(raw: string, path: (string | number)[], value: unknown): string {
  if (value === undefined && !findNodeAtLocation(parseTree(raw)!, path))
    return raw;
  return applyEdits(raw, modify(raw, path, value, {}));
}

function replaceNode(node: Node, value: unknown): Edit {
  return {
    offset: node.offset,
    length: node.length,
    content: JSON.stringify(value),
  };
}

// Apply disjoint AST edits in one pass, avoiding repeated parsing/copying on large sheets.
function applySourceEdits(raw: string, edits: Edit[]): string {
  const parts: string[] = [];
  let offset = 0;
  for (const edit of edits.sort((a, b) => a.offset - b.offset)) {
    parts.push(raw.slice(offset, edit.offset), edit.content);
    offset = edit.offset + edit.length;
  }
  parts.push(raw.slice(offset));
  return parts.join("");
}

export function duplicateSheet(raw: string, id: string): string {
  const sheet = readSheet(raw),
    tree = parseTree(raw)!;
  const rows = new Map(sheet.rows.map((row) => [row, crypto.randomUUID()]));
  const columns = new Map(
    sheet.columns.map((column) => [column, crypto.randomUUID()]),
  );
  const edits = [
    replaceNode(findNodeAtLocation(tree, ["id"])!, id),
    replaceNode(findNodeAtLocation(tree, ["rows"])!, [...rows.values()]),
    replaceNode(findNodeAtLocation(tree, ["columns"])!, [...columns.values()]),
  ];
  for (const property of findNodeAtLocation(tree, ["cells"])?.children ?? []) {
    const key = property.children![0]!;
    const [row, column] = String(key.value).split(":");
    edits.push(replaceNode(key, rows.get(row!) + ":" + columns.get(column!)));
  }
  for (const [field, ids] of [
    ["rowHeights", rows],
    ["columnWidths", columns],
  ] as const) {
    for (const property of findNodeAtLocation(tree, [field])?.children ?? []) {
      const key = property.children![0]!,
        next = ids.get(key.value);
      if (next) edits.push(replaceNode(key, next));
    }
  }
  return applySourceEdits(raw, edits);
}

export function createSheet(id = crypto.randomUUID()): string {
  return JSON.stringify({
    schemaVersion: 1,
    id,
    rows: Array.from({ length: 4 }, () => crypto.randomUUID()),
    columns: Array.from({ length: 3 }, () => crypto.randomUUID()),
    cells: {},
    styles: {},
  });
}

export function columnName(index: number): string {
  let value = index + 1,
    name = "";
  while (value > 0) {
    name = String.fromCharCode(65 + ((value - 1) % 26)) + name;
    value = Math.floor((value - 1) / 26);
  }
  return name;
}

export function cellInput(cell?: SheetCell): string {
  return (
    cell?.formula ||
    (cell?.value === undefined || cell.value === null ? "" : String(cell.value))
  );
}

function insertEmptyCell(raw: string, sheet: NativeSheet, key: string): string {
  if (Object.keys(sheet.cells).length >= maxSheetCells)
    throw new Error("Sheet exceeds 10,000 used cells");
  return patch(raw, ["cells", key], {});
}

export function editSheetCell(
  raw: string,
  row: string,
  column: string,
  input: string,
  type?: SheetCell["type"],
): string {
  const sheet = readSheet(raw),
    key = row + ":" + column;
  if (!sheet.rows.includes(row) || !sheet.columns.includes(column))
    throw new Error("Cell no longer exists");
  if (input === "" && type === undefined && !sheet.cells[key]) return raw;
  const path = ["cells", key];
  if (!sheet.cells[key]) raw = insertEmptyCell(raw, sheet, key);

  // jsonc-parser builds a tree per modification. Patch only the cell slice
  // so extensions keep their exact lexemes even when clearing a value.
  const node = findNodeAtLocation(parseTree(raw)!, path)!;
  const end = node.offset + node.length;
  let cell = raw.slice(node.offset, end);
  const field = (name: keyof SheetCell, value: unknown) => {
    cell = patch(cell, [name], value);
  };
  if (input === "" && type === undefined) {
    field("formula", undefined);
    field("value", undefined);
    field("type", undefined);
    if (!parseTree(cell)!.children?.length)
      return applyEdits(raw, modify(raw, path, undefined, {}));
  } else if (input.startsWith("=")) {
    field("formula", input);
    field("value", undefined);
  } else {
    const kind =
      type ??
      sheet.cells[key]?.type ??
      (input.trim() !== "" && Number.isFinite(Number(input))
        ? "number"
        : "text");
    let value: string | number | boolean = input;
    if (
      kind === "number" &&
      input.trim() !== "" &&
      Number.isFinite(Number(input))
    )
      value = Number(input);
    if (kind === "boolean" && /^(true|false)$/i.test(input))
      value = input.toLowerCase() === "true";
    if (
      kind === "date" &&
      /^\d{4}-\d\d-\d\d$/.test(input) &&
      !Number.isNaN(Date.parse(input))
    )
      value = input + "T00:00:00Z";
    // Intermediate invalid numeric/date input stays in the durable source. The
    // server rejects it without clearing the draft; never coerce it to zero.
    field("formula", undefined);
    field("type", kind);
    field("value", value);
  }
  return raw.slice(0, node.offset) + cell + raw.slice(end);
}

export function styleSheetCell(
  raw: string,
  row: string,
  column: string,
  changes: Partial<SheetStyle>,
): string {
  const sheet = readSheet(raw),
    key = row + ":" + column;
  if (!sheet.rows.includes(row) || !sheet.columns.includes(column))
    throw new Error("Cell no longer exists");
  const cell = sheet.cells[key];
  if (!cell) raw = insertEmptyCell(raw, sheet, key);

  const previous = cell?.styleId;
  const shared =
    previous && Object.values(sheet.cells).some(
      (other) => other !== cell && other.styleId === previous,
    );
  const id = previous && !shared ? previous : crypto.randomUUID();
  if (!sheet.styles[id]) raw = patch(raw, ["styles", id], {});

  // All insertions must precede offset lookup. A shared style is copied from
  // the original slice, including fields and numbers outside the schema.
  const tree = parseTree(raw)!;
  const target = findNodeAtLocation(tree, ["styles", id])!;
  const source = previous && shared && sheet.styles[previous]
    ? findNodeAtLocation(tree, ["styles", previous])!
    : target;
  let style = raw.slice(source.offset, source.offset + source.length);
  for (const [field, value] of Object.entries(changes))
    style = patch(style, [field], value);

  const node = findNodeAtLocation(tree, ["cells", key])!;
  let payload = raw.slice(node.offset, node.offset + node.length);
  if (!cell) {
    payload = patch(payload, ["type"], "text");
    payload = patch(payload, ["value"], "");
  }
  payload = patch(payload, ["styleId"], id);
  return applySourceEdits(raw, [
    { offset: target.offset, length: target.length, content: style },
    { offset: node.offset, length: node.length, content: payload },
  ]);
}

export function resizeSheet(
  raw: string,
  axis: "rows" | "columns",
  id: string,
  size: number,
): string {
  const sheet = readSheet(raw);
  if (
    !sheet[axis].includes(id) ||
    !Number.isFinite(size) ||
    size <= 0 ||
    size > (axis === "rows" ? 409 : 255)
  )
    throw new Error("Invalid sheet dimension");
  return patch(
    raw,
    [axis === "rows" ? "rowHeights" : "columnWidths", id],
    size,
  );
}

/** Structural shifts move absolute references too, while quoted text stays literal. */
export function shiftSheetReferences(
  formula: string,
  axis: "rows" | "columns",
  at: number,
  remove: boolean,
): string {
  // Excel string literals escape quotes by doubling them. External references
  // remain unsupported and untouched; they must not turn into local references.
  const unquoted = formula.replace(/"(?:[^"]|"")*"/g, "");
  if (/[![\]'"]/.test(unquoted.replaceAll("#REF!", ""))) return formula;
  return formula.replace(
    /"(?:[^"]|"")*"|(?<![\w.$])\$?[A-Za-z]{1,3}\$?[1-9][0-9]*(?![\w(])/g,
    (token) => {
      if (token.startsWith('"')) return token;
      const match = /^(\$?)([A-Za-z]+)(\$?)([0-9]+)$/.exec(token)!;
      const col =
        [...match[2]!.toUpperCase()].reduce(
          (n, char) => n * 26 + char.charCodeAt(0) - 64,
          0,
        ) - 1;
      const row = Number(match[4]) - 1;
      const index = axis === "rows" ? row : col;
      if (index < at) return token;
      if (remove && index === at) return "#REF!";
      const next = index + (remove ? -1 : 1);
      if (next >= (axis === "rows" ? 1048576 : 16384)) return "#REF!";
      return (
        match[1]! +
        (axis === "columns" ? columnName(next) : match[2]!) +
        match[3]! +
        (axis === "rows" ? next + 1 : match[4]!)
      );
    },
  );
}

export function changeSheetAxis(
  raw: string,
  axis: "rows" | "columns",
  at: number,
  remove: boolean,
): string {
  const sheet = readSheet(raw),
    ids = [...sheet[axis]];
  if (
    !Number.isInteger(at) ||
    at < 0 ||
    at > ids.length ||
    (remove && (at === ids.length || ids.length === 1))
  )
    throw new Error("Invalid row or column change");
  if (!remove && ids.length >= (axis === "rows" ? 1048576 : 16384))
    throw new Error("Sheet dimension limit reached");
  const removed = remove ? ids.splice(at, 1)[0] : undefined;
  if (!remove) ids.splice(at, 0, crypto.randomUUID());
  raw = patch(raw, [axis], ids);
  if (removed)
    raw = patch(
      raw,
      [axis === "rows" ? "rowHeights" : "columnWidths", removed],
      undefined,
    );
  const tree = parseTree(raw)!;
  const cells = findNodeAtLocation(tree, ["cells"]);
  if (!cells) return raw;
  const edits: Edit[] = [],
    members: string[] = [];
  for (const property of cells.children ?? []) {
    const key = property.children![0]!.value as string,
      value = property.children![1]!;
    const pair = key.split(":");
    if (removed && pair[axis === "rows" ? 0 : 1] === removed) continue;
    const formulaNode = findNodeAtLocation(value, ["formula"]);
    let formulaEdit: Edit | undefined;
    if (formulaNode?.value) {
      const formula = shiftSheetReferences(formulaNode.value, axis, at, remove);
      if (formula !== formulaNode.value)
        formulaEdit = replaceNode(formulaNode, formula);
    }
    if (removed) {
      const member = raw.slice(
        property.offset,
        property.offset + property.length,
      );
      members.push(
        formulaEdit
          ? applySourceEdits(member, [
              { ...formulaEdit, offset: formulaEdit.offset - property.offset },
            ])
          : member,
      );
    } else if (formulaEdit) edits.push(formulaEdit);
  }
  if (removed)
    edits.push({
      offset: cells.offset,
      length: cells.length,
      content: "{" + members.join(",") + "}",
    });
  raw = applySourceEdits(raw, edits);
  return raw;
}
