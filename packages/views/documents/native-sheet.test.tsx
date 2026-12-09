import { useState } from "react";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  documentBlock,
  documentFence,
  documentSourceHeader,
  parseDocumentSource,
} from "@multica/core/documents/source";
import { readSheet } from "@multica/core/documents/sheet";
import { renderWithI18n } from "../test/i18n";
import {
  DocumentCalculationContext,
  NativeSheet,
  type DocumentCalculationSnapshot,
} from "./native-sheet";

const id = "019abcde-1111-7111-8111-111111111111";
const original = JSON.stringify({
  schemaVersion: 1,
  id,
  rows: ["r1", "r2"],
  columns: ["a", "b"],
  cells: { "r1:a": { type: "number", value: 2 }, "r1:b": { formula: "=A1+3" } },
});
const body = (raw: string) =>
  documentSourceHeader +
  "\n\n" +
  documentBlock(id, documentFence("multica-sheet", raw));
const snapshot = (
  raw: string,
  result: string,
): DocumentCalculationSnapshot => ({
  body: body(raw),
  source_hash: "a".repeat(64),
  sheets: {
    [id]: {
      cells: {
        "r1:a": { display: String(readSheet(raw).cells["r1:a"]?.value) },
        "r1:b": { display: result },
      },
    },
  },
});
let latest = original;
function Harness({
  saved = snapshot(original, "5"),
  readOnly = false,
}: {
  saved?: DocumentCalculationSnapshot;
  readOnly?: boolean;
}) {
  const [raw, setRaw] = useState(original);
  latest = raw;
  return (
    <DocumentCalculationContext.Provider
      value={{ snapshot: saved, currentBody: body(raw) }}
    >
      <NativeSheet raw={raw} onChange={readOnly ? undefined : setRaw} />
    </DocumentCalculationContext.Provider>
  );
}
afterEach(cleanup);
it("never uses a draft parse as the acknowledged calculation source", () => {
  const changed = original.replace('"=A1+3"', '"=A1+4"');
  const parsedBody = { body: body(changed), parsed: parseDocumentSource(body(changed)) };
  const saved = snapshot(original, "5");
  const view = renderWithI18n(<DocumentCalculationContext.Provider value={{ snapshot: saved, currentBody: saved.body, parsedBody }}>
    <NativeSheet raw={original} />
  </DocumentCalculationContext.Provider>);
  expect(screen.getByRole("status")).toHaveTextContent("Calculated from saved content");
  view.rerender(<DocumentCalculationContext.Provider value={{ snapshot: saved, currentBody: parsedBody.body, parsedBody }}>
    <NativeSheet raw={changed} />
  </DocumentCalculationContext.Provider>);
  expect(screen.getByRole("status")).not.toHaveTextContent("Calculated from saved content");
  expect(screen.getByRole("gridcell", { name: "B1: 5" })).toBeVisible();
});
it("prints all cells beyond the virtual viewport and releases the projection without changing the source", () => {
  const rows = Array.from({ length: 100 }, (_, i) => "r" + i);
  const columns = Array.from({ length: 100 }, (_, i) => "c" + i);
  const cells = Object.fromEntries(
    rows.flatMap((r, ri) =>
      columns.map((c, ci) => [r + ":" + c, { value: `cell-${ri}-${ci}` }]),
    ),
  );
  const raw = JSON.stringify({ schemaVersion: 1, id, rows, columns, cells });
  const changed = vi.fn();
  const view = renderWithI18n(
    <DocumentCalculationContext.Provider value={{ currentBody: body(raw) }}>
      <NativeSheet raw={raw} onChange={changed} />
    </DocumentCalculationContext.Provider>,
  );
  expect(
    view.container.querySelectorAll("[data-cell-address]").length,
  ).toBeLessThan(10000);
  fireEvent(window, new Event("beforeprint"));
  const printed = view.container.querySelector("[data-document-print-sheet]");
  expect(printed?.querySelectorAll("td")).toHaveLength(10000);
  expect(printed).toHaveTextContent("cell-99-99");
  expect(printed?.querySelectorAll("thead")).toHaveLength(25);
  expect(changed).not.toHaveBeenCalled();
  fireEvent(window, new Event("afterprint"));
  expect(
    view.container.querySelector("[data-document-print-sheet]"),
  ).toBeNull();
  expect(
    view.container.querySelectorAll("[data-cell-address]").length,
  ).toBeLessThan(10000);
  expect(changed).not.toHaveBeenCalled();
});
it("keeps last confirmed values visibly pending until the exact edited source is acknowledged", () => {
  const view = renderWithI18n(<Harness />);
  expect(screen.getByRole("status")).toHaveTextContent(
    "Calculated from saved content",
  );
  fireEvent.change(screen.getByLabelText("Cell A1"), {
    target: { value: "4" },
  });
  expect(readSheet(latest).cells["r1:a"]?.value).toBe(4);
  expect(screen.getByRole("status")).toHaveTextContent("Pending calculation");
  expect(screen.getByRole("gridcell", { name: "B1: 5" })).toBeVisible();
  view.rerender(<Harness saved={snapshot(latest, "7")} />);
  expect(screen.getByRole("status")).toHaveTextContent(
    "Calculated from saved content",
  );
  expect(screen.getByRole("gridcell", { name: "B1: 7" })).toBeVisible();
});
it("wires selection, formatting, dimensions and structural controls to the source", async () => {
  renderWithI18n(<Harness />);
  fireEvent.click(screen.getByRole("gridcell", { name: "B1: 5" }));
  expect(screen.getByLabelText("Cell B1")).toHaveValue("=A1+3");
  fireEvent.click(screen.getByRole("button", { name: "Format" }));
  fireEvent.click(await screen.findByRole("button", { name: "Bold" }));
  fireEvent.change(screen.getByLabelText("Number format"), {
    target: { value: "$0.00" },
  });
  fireEvent.change(screen.getByLabelText("Row height (pt)"), {
    target: { value: "30" },
  });
  const sheet = readSheet(latest);
  expect(sheet.styles[sheet.cells["r1:b"]!.styleId!]).toMatchObject({
    bold: true,
    numberFormat: "$0.00",
  });
  expect(sheet.rowHeights.r1).toBe(30);
  fireEvent.click(screen.getByRole("button", { name: "Column before" }));
  expect(readSheet(latest).columns).toHaveLength(3);
  fireEvent.click(screen.getByRole("button", { name: "Row above" }));
  expect(readSheet(latest).cells["r1:b"]?.formula).toBe("=A2+3");
});
it("renders a saved sheet read-only with no write controls", () => {
  renderWithI18n(<Harness readOnly />);
  expect(screen.getByRole("grid")).toHaveAttribute("aria-readonly", "true");
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Delete row" }),
  ).not.toBeInTheDocument();
  expect(screen.getByRole("gridcell", { name: "B1: 5" })).toBeVisible();
});
