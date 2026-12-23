import { fromMarkdown } from "mdast-util-from-markdown";
import { useState } from "react";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  documentBlock,
  documentBlocks,
  documentFence,
  documentSourceHeader,
  parseDocumentSource,
} from "@multica/core/documents/source";
import { readSheet, styleSheetCell } from "@multica/core/documents/sheet";
import { renderWithI18n } from "../test/i18n";
import {
  DocumentCalculationProvider,
  NativeSheet,
  type DocumentCalculationSnapshot,
} from "./native-sheet";

vi.mock("mdast-util-from-markdown", { spy: true });
vi.mock("@multica/core/documents/source", { spy: true });
vi.mock("@multica/core/documents/sheet", { spy: true });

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
    <DocumentCalculationProvider
      snapshot={saved} currentBody={body(raw)}
    >
      <NativeSheet raw={raw} onChange={readOnly ? undefined : setRaw} />
    </DocumentCalculationProvider>
  );
}
afterEach(cleanup);
it("never uses a draft parse as the acknowledged calculation source", () => {
  const changed = original.replace('"=A1+3"', '"=A1+4"');
  const parsedBody = { body: body(changed), parsed: parseDocumentSource(body(changed)) };
  const saved = snapshot(original, "5");
  const view = renderWithI18n(<DocumentCalculationProvider snapshot={saved} currentBody={saved.body} parsedBody={parsedBody}>
    <NativeSheet raw={original} />
  </DocumentCalculationProvider>);
  expect(screen.getByRole("status")).toHaveTextContent("Calculated from saved content");
  view.rerender(<DocumentCalculationProvider snapshot={saved} currentBody={parsedBody.body} parsedBody={parsedBody}>
    <NativeSheet raw={changed} />
  </DocumentCalculationProvider>);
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
    <DocumentCalculationProvider currentBody={body(raw)}>
      <NativeSheet raw={raw} onChange={changed} />
    </DocumentCalculationProvider>,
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

it("checks two confirmed sheets together and never rebuilds the previous version during edits", () => {
  const second = "019abcde-1111-7111-8111-222222222222";
  const container = "019abcde-1111-7111-8111-333333333333";
  const column = "019abcde-1111-7111-8111-444444444444";
  const nested = original.replace(id, second);
  const suffix = documentBlock(container, documentFence("multica-columns", JSON.stringify({
    schemaVersion: 1, id: container, columns: [{ id: column, body: body(original).replaceAll(id, second) }],
  })));
  const version = (raw: string, result: string) => {
    const saved = snapshot(raw, result);
    const text = saved.body + suffix;
    const sheets = { ...saved.sheets, [second]: { cells: { "r1:b": { display: "5" } } } };
    return { raw, parsedBody: { body: text, parsed: parseDocumentSource(text) }, snapshot: { ...saved, body: text, sheets } };
  };
  const initial = version(original, "5");
  const edit = version(original.replace('"value":2', '"value":4'), "7");
  const later = version(original.replace('"value":2', '"value":6'), "9");
  const ui = (current: typeof initial, saved: typeof initial) => (
    <DocumentCalculationProvider
      currentBody={current.parsedBody.body} parsedBody={current.parsedBody} snapshot={saved.snapshot}
    >
      <NativeSheet raw={current.raw} onChange={vi.fn()} />
      <NativeSheet raw={nested} onChange={vi.fn()} />
    </DocumentCalculationProvider>
  );
  const parses = vi.mocked(fromMarkdown).mockClear();
  const scans = vi.mocked(documentBlocks).mockClear();
  const costs: number[][] = [];
  function check(pending: boolean, value: string) {
    costs.push([parses.mock.calls.length, scans.mock.calls.length]);
    parses.mockClear();
    scans.mockClear();
    const states = screen.getAllByRole("status");
    expect(states).toHaveLength(2);
    for (const status of states) {
      expect(status).toHaveTextContent(pending ? "Pending calculation" : "Calculated from saved content");
    }
    expect(screen.getAllByRole("gridcell", { name: /B1:/ }).map(cell => cell.textContent)).toEqual([value, "5"]);
  }
  const view = renderWithI18n(ui(initial, initial));
  check(false, "5");
  view.rerender(ui(edit, initial));
  check(true, "5");
  view.rerender(ui(later, initial));
  check(true, "5");
  view.rerender(ui(later, edit));
  check(true, "7");
  view.rerender(ui(edit, edit));
  check(false, "7");
  view.rerender(ui(later, later));
  check(false, "9");
  expect(costs).toEqual([[0, 1], [0, 0], [0, 0], [0, 0], [0, 1], [0, 1]]);
});

it.each(["hash", "result"])("does not parse an unconfirmed snapshot missing its %s", missing => {
  const saved = snapshot(original, "5");
  if (missing === "hash") saved.source_hash = undefined;
  else saved.sheets = {};
  const parses = vi.mocked(fromMarkdown).mockClear();
  renderWithI18n(<Harness saved={saved} readOnly />);
  expect(screen.getByRole("status")).toHaveTextContent("Pending calculation");
  expect(parses).not.toHaveBeenCalled();
});

it("requires the exact saved payload even when the sheet identity and document body match", () => {
  const saved = snapshot(original, "5");
  const changed = original.replace('"=A1+3"', '"=A1+4"');
  const ui = (raw: string, version: DocumentCalculationSnapshot) => (
    <DocumentCalculationProvider snapshot={version} currentBody={version.body}>
      <NativeSheet raw={raw} />
    </DocumentCalculationProvider>
  );
  const view = renderWithI18n(ui(changed, saved));
  expect(screen.getByRole("status")).toHaveTextContent("Pending calculation");
  expect(screen.getByRole("gridcell", { name: "B1: 5" })).toBeVisible();
  view.rerender(ui(changed, snapshot(changed, "6")));
  expect(screen.getByRole("status")).toHaveTextContent("Calculated from saved content");
  expect(screen.getByRole("gridcell", { name: "B1: 6" })).toBeVisible();
  view.rerender(ui(original, { ...saved, body: saved.body + documentBlock(id, "Duplicate") }));
  expect(screen.getByRole("status")).toHaveTextContent("Pending calculation");
  view.rerender(ui(original, saved));
  expect(screen.getByRole("status")).toHaveTextContent("Calculated from saved content");
  expect(screen.getByRole("gridcell", { name: "B1: 5" })).toBeVisible();
});

it("formats a shared formula from the toolbar and keeps the neighboring cell unchanged", async () => {
  const initial = JSON.stringify({
    ...JSON.parse(original),
    cells: {
      "r1:a": { type: "number", value: 2, styleId: "shared" },
      "r1:b": { formula: "=A1+3", styleId: "shared" },
    },
    styles: { shared: { numberFormat: "0.00" } },
  });
  const changes = vi.fn();
  function Editor() {
    const [raw, setRaw] = useState(initial);
    return <NativeSheet raw={raw} onChange={value => { changes(value); setRaw(value); }} />;
  }
  const format = vi.mocked(styleSheetCell).mockClear();
  renderWithI18n(<Editor />);
  fireEvent.click(screen.getByRole("gridcell", { name: "B1: =A1+3" }));
  fireEvent.click(screen.getByRole("button", { name: "Format" }));
  fireEvent.click(await screen.findByRole("button", { name: "Borders" }));
  fireEvent.change(screen.getByLabelText("Text color"), { target: { value: "#112233" } });
  fireEvent.click(screen.getByRole("button", { name: "Borders" }));
  expect(format.mock.calls.map(call => call[3])).toEqual([
    { borders: ["left", "right", "top", "bottom"].map(type => ({ type, style: 1, color: "888888" })) },
    { color: "#112233" },
    { borders: [] },
  ]);
  expect(changes).toHaveBeenCalledTimes(3);
  const fork = readSheet(changes.mock.calls[0]![0]);
  const id = fork.cells["r1:b"]!.styleId!;
  expect(id).not.toBe("shared");
  const edited = readSheet(changes.mock.calls[2]![0]);
  expect(edited.cells["r1:b"]).toEqual({ formula: "=A1+3", styleId: id });
  expect(edited.styles[id]).toEqual({ numberFormat: "0.00", color: "#112233", borders: [] });
  expect(edited.styles.shared).toEqual({ numberFormat: "0.00" });
  expect(edited.cells["r1:a"]?.styleId).toBe("shared");
});
