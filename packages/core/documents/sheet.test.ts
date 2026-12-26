// @vitest-environment node
import { expect, it, vi } from "vitest";
import { modify, parseTree } from "jsonc-parser";
import {
  cellInput,
  changeSheetAxis,
  columnName,
  editSheetCell,
  readSheet,
  resizeSheet,
  shiftSheetReferences,
  styleSheetCell,
  duplicateSheet,
} from "./sheet";

vi.mock("jsonc-parser", { spy: true });

const raw = `{"schemaVersion":1,"id":"sheet","rows":["r1","r2"],"columns":["a","b"],"cells":{"r1:a":{"type":"number","value":2,"future":90071992547409931234,"styleId":"money"},"r1:b":{"formula":"=$A$1+3","styleId":"money"},"r2:a":{"type":"text","value":"中文"}},"styles":{"money":{"numberFormat":"0.00","future":1.00000000000000000009}},"future":90071992547409931235}`;
it("copies identities in one AST pass while preserving raw cells and style extensions", () => {
  const next = duplicateSheet(resizeSheet(raw, "rows", "r1", 30), "copy");
  const copy = readSheet(next);
  expect(copy.id).toBe("copy");
  expect(copy.rows).not.toContain("r1");
  expect(copy.columns).not.toContain("a");
  expect(copy.cells[copy.rows[0] + ":" + copy.columns[1]]?.formula).toBe(
    "=$A$1+3",
  );
  expect(copy.rowHeights[copy.rows[0]!]).toBe(30);
  expect(next).toContain('"future":90071992547409931234');
  expect(next).toContain('"future":1.00000000000000000009');
  const deleted = changeSheetAxis(next, "columns", 0, true);
  expect(
    readSheet(deleted).cells[copy.rows[0] + ":" + copy.columns[1]]?.formula,
  ).toBe("=#REF!+3");
  expect(deleted).toContain('"future":1.00000000000000000009');
});
it("edits known cell fields without rounding or dropping unknown source", () => {
  const next = editSheetCell(raw, "r1", "a", "4");
  expect(readSheet(next).cells["r1:a"]?.value).toBe(4);
  expect(next).toContain('"future":90071992547409931234');
  expect(next).toContain('"future":1.00000000000000000009');
  expect(next).toContain('"future":90071992547409931235');
  expect(
    readSheet(editSheetCell(next, "r1", "a", "=SUM(A2:B2)")).cells["r1:a"],
  ).toMatchObject({ formula: "=SUM(A2:B2)" });
});
it("retains intermediate invalid input without replacing it with zero", () => {
  const next = editSheetCell(raw, "r1", "a", "-");
  expect(cellInput(readSheet(next).cells["r1:a"])).toBe("-");
  const cleared = editSheetCell(raw, "r1", "a", "");
  expect(readSheet(cleared).cells["r1:a"]).toEqual({ styleId: "money" });
  expect(cleared).toContain('"future":90071992547409931234');
  expect(
    readSheet(editSheetCell(raw, "r2", "a", "")).cells["r2:a"],
  ).toBeUndefined();
  expect(
    readSheet(editSheetCell(raw, "r2", "b", "false", "boolean")).cells["r2:b"]
      ?.value,
  ).toBe(false);
  expect(
    readSheet(editSheetCell(raw, "r2", "b", "2026-12-07", "date")).cells["r2:b"]
      ?.value,
  ).toBe("2026-12-07T00:00:00Z");
});
it("forks shared styles losslessly and subsequently edits only that cell's style", () => {
  const next = styleSheetCell(raw, "r1", "a", { bold: true });
  const sheet = readSheet(next),
    id = sheet.cells["r1:a"]!.styleId!;
  expect(id).not.toBe("money");
  expect(sheet.styles.money?.bold).toBeUndefined();
  expect(sheet.styles[id]?.bold).toBe(true);
  expect(next.match(/1\.00000000000000000009/g)).toHaveLength(2);
  const italic = readSheet(styleSheetCell(next, "r1", "a", { italic: true }));
  expect(italic.cells["r1:a"]?.styleId).toBe(id);
  expect(Object.keys(italic.styles)).toHaveLength(2);
});
it("preserves remaining identities and moves absolute references on structural edits", () => {
  const next = changeSheetAxis(raw, "rows", 0, false),
    sheet = readSheet(next);
  expect(sheet.rows.slice(1)).toEqual(["r1", "r2"]);
  expect(sheet.cells["r1:b"]?.formula).toBe("=$A$2+3");
  const removed = readSheet(changeSheetAxis(next, "rows", 1, true));
  expect(removed.cells["r1:a"]).toBeUndefined();
  expect(removed.cells["r2:a"]?.value).toBe("中文");
  const deletedColumn = readSheet(changeSheetAxis(raw, "columns", 0, true));
  expect(deletedColumn.columns).toEqual(["b"]);
  expect(deletedColumn.cells["r1:b"]?.formula).toBe("=#REF!+3");
});
it("shifts ranges while preserving string literals and unsupported external references", () => {
  expect(
    shiftSheetReferences(
      '=SUM(A1:$B$2)+IF(TRUE,"A1 and ""B2""",A2)',
      "rows",
      0,
      false,
    ),
  ).toBe('=SUM(A2:$B$3)+IF(TRUE,"A1 and ""B2""",A3)');
  expect(shiftSheetReferences("=Sheet2!A1", "rows", 0, false)).toBe(
    "=Sheet2!A1",
  );
  expect(shiftSheetReferences('="A1', "rows", 0, false)).toBe('="A1');
  expect(shiftSheetReferences("=1E10+A1", "columns", 0, false)).toBe(
    "=1E10+B1",
  );
  expect(shiftSheetReferences("=LOG10(A1)", "rows", 0, false)).toBe(
    "=LOG10(A2)",
  );
});
it("persists dimensions by identity and rejects removing the final axis", () => {
  const sized = resizeSheet(
    resizeSheet(raw, "rows", "r1", 30),
    "columns",
    "a",
    20,
  );
  expect(readSheet(sized)).toMatchObject({
    rowHeights: { r1: 30 },
    columnWidths: { a: 20 },
  });
  const one = changeSheetAxis(sized, "columns", 0, true);
  expect(readSheet(one).columnWidths).toEqual({});
  expect(() => changeSheetAxis(one, "columns", 0, true)).toThrow();
  expect(columnName(0)).toBe("A");
  expect(columnName(26)).toBe("AA");
  expect(columnName(16383)).toBe("XFD");
});

it.each([
  ["a", "42", 1],
  ["a", "=A1+2", 1],
  ["a", "", 2],
  ["b", "中文", 2],
] as const)("limits whole-sheet JSON edits for r2:%s input %j", (column, input, limit) => {
  vi.mocked(parseTree).mockClear();
  vi.mocked(modify).mockClear();
  const next = editSheetCell(raw, "r2", column, input);
  expect(cellInput(readSheet(next).cells["r2:" + column])).toBe(input);
  const whole = [...vi.mocked(parseTree).mock.calls, ...vi.mocked(modify).mock.calls]
    .filter(([source]) => source.includes('"schemaVersion"'));
  expect(whole.length).toBeLessThanOrEqual(limit);
});

it("preserves whitespace and extensions on the edited cell and its neighbors", () => {
  const spaced = raw.replace('"value":2,', '"value" : 2,\r\n    ');
  const next = editSheetCell(spaced, "r1", "a", "3");
  expect(next).toBe(spaced.replace('"value" : 2', '"value" : 3'));
  const cleared = editSheetCell(next, "r1", "a", "");
  expect(cleared).toContain('"future":90071992547409931234,"styleId":"money"');
  expect(cleared.slice(cleared.indexOf('"r1:b"'))).toBe(raw.slice(raw.indexOf('"r1:b"')));
});

it("inserts a first formula when the optional cells object is absent", () => {
  const empty = '{"schemaVersion":1,"id":"sheet","rows":["r"],"columns":["c"],"opaque":90071992547409931234}';
  const next = editSheetCell(empty, "r", "c", "=1");
  expect(readSheet(next).cells["r:c"]).toEqual({ formula: "=1" });
  expect(next).toContain('"opaque":90071992547409931234');
  expect(next).toContain('{"formula": "=1"}');
});

it.each([
  ["shared", raw, "r1", "b", 2],
  ["exclusive", raw.replace(',"styleId":"money"', ""), "r1", "b", 1],
  ["unstyled", raw, "r2", "a", 2],
  ["empty", raw, "r2", "b", 3],
] as const)("bounds whole-sheet JSON operations when formatting cells (%s)", (_, source, row, column, limit) => {
  vi.mocked(parseTree).mockClear();
  vi.mocked(modify).mockClear();
  const next = styleSheetCell(source, row, column, {
    borders: [{ type: "left", style: 1, color: "888888" }],
  });
  const sheet = readSheet(next);
  const target = sheet.cells[row + ":" + column]!;
  expect(sheet.styles[target.styleId!]?.borders).toEqual([
    { type: "left", style: 1, color: "888888" },
  ]);
  expect(target.formula).toBe(readSheet(source).cells[row + ":" + column]?.formula);
  const whole = [...vi.mocked(parseTree).mock.calls, ...vi.mocked(modify).mock.calls]
    .filter(([text]) => text.includes('"schemaVersion"'));
  expect(whole.length).toBeLessThanOrEqual(limit);
});

it("forks the exact shared style and edits the copy without changing its peer", () => {
  const money = '{"numberFormat":"0.00","future":1.00000000000000000009}';
  const spaced = money.replace(',"future"', ',\r\n  "future"');
  const source = raw.replace(money, spaced);
  const next = styleSheetCell(source, "r1", "a", { color: "#113355", bold: true });
  const id = readSheet(next).cells["r1:a"]!.styleId!;
  expect(next).toContain('"money":' + spaced);
  expect(next).toContain(spaced.slice(0, -1) + ',"color": "#113355","bold": true}');
  const again = styleSheetCell(next, "r1", "a", { color: undefined, italic: true });
  const model = readSheet(again);
  expect(model.cells["r1:a"]).toEqual({ type: "number", value: 2, styleId: id });
  expect(model.styles[id]).toEqual({ numberFormat: "0.00", bold: true, italic: true });
  expect(model.cells["r1:b"]).toEqual({ formula: "=$A$1+3", styleId: "money" });
  expect(again).toContain('"money":' + spaced);
  expect(again.match(/1\.00000000000000000009/g)).toHaveLength(2);
  expect(again).toContain('"future":90071992547409931234');
});

it("formats the first empty cell but refuses stale coordinates or an extra used cell", () => {
  const empty = '{"schemaVersion":1,"id":"sheet","rows":["r"],"columns":["c"]}';
  const first = readSheet(styleSheetCell(empty, "r", "c", { italic: true }));
  const cell = first.cells["r:c"]!;
  expect(cell).toMatchObject({ type: "text", value: "" });
  expect(first.styles[cell.styleId!]).toEqual({ italic: true });
  expect(() => styleSheetCell(empty, "gone", "c", { bold: true })).toThrow("Cell no longer exists");
  const columns = Array.from({ length: 10001 }, (_, i) => String(i));
  const full = JSON.stringify({
    schemaVersion: 1, id: "sheet", rows: ["r"], columns,
    cells: Object.fromEntries(columns.slice(0, -1).map(c => ["r:" + c, { value: 1 }])),
  });
  expect(() => styleSheetCell(full, "r", "10000", { bold: true })).toThrow("10,000 used cells");
});
