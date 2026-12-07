// @vitest-environment node
import { expect, it } from "vitest";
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
