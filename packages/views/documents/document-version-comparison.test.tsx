import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { documentBlock, documentBlocks, documentFence, documentSourceHeader } from "@multica/core/documents/source";
import type { Attachment } from "@multica/core/types";
import type { DocumentSnapshot } from "@multica/core/documents/schema";
import { renderWithI18n } from "../test/i18n";
import { fromMarkdown } from "mdast-util-from-markdown";
import { readSheet } from "@multica/core/documents/sheet";
import { DocumentContent } from "./document-content";
import { DocumentVersionComparison } from "./document-version-comparison";

vi.mock("mdast-util-from-markdown", { spy: true });
vi.mock("@multica/core/documents/sheet", { spy: true });
vi.mock("@multica/core/documents/source", { spy: true });
vi.mock("../editor/readonly-content", () => ({
  ReadonlyContent: ({ content, attachments }: { content: string; attachments?: { id: string }[] }) => <div data-file={attachments?.[0]?.id}>{content}</div>,
}));
afterEach(cleanup);

it("renders each historical block once while keeping each sheet's full calculation snapshot", () => {
  const id = "019abcde-1111-7111-8111-111111111111";
  const paragraphId = "019abcde-1111-7111-8111-222222222222";
  const snapshot = (version: number, formula: string, display: string): DocumentSnapshot => ({
    version, title: "History", actor_type: "member", actor_id: null, action: "update",
    restored_from: null, created_at: "2026-12-07T00:00:00Z", source_hash: "a".repeat(64),
    body: documentSourceHeader + "\n\n" + documentBlock(id, documentFence("multica-sheet", JSON.stringify({
      schemaVersion: 1, id, rows: ["r"], columns: ["c"], cells: { "r:c": { formula } },
    }))) + documentBlock(paragraphId, "Unchanged neighbor"),
    sheets: { [id]: { cells: { "r:c": { display } } } },
  });
  const sheets = vi.mocked(readSheet).mockClear();
  const parse = vi.mocked(fromMarkdown).mockClear();
  const scans = vi.mocked(documentBlocks).mockClear();
  const left = snapshot(1, "=1+1", "2"), right = snapshot(2, "=3+1", "4");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const compare = (second: DocumentSnapshot) => <QueryClientProvider client={client}>
    <DocumentVersionComparison left={left} right={second} documentId="doc" workspaceId="ws" />
  </QueryClientProvider>;
  const view = renderWithI18n(compare(right));
  expect(screen.getAllByText("Unchanged neighbor")).toHaveLength(2);
  expect(screen.getAllByRole("grid")).toHaveLength(2);
  expect(screen.getByRole("gridcell", { name: "A1: 2" })).toBeVisible();
  expect(screen.getByRole("gridcell", { name: "A1: 4" })).toBeVisible();
  expect(screen.getAllByRole("status").map((node) => node.textContent)).toEqual([
    "Calculated from saved content", "Calculated from saved content",
  ]);
  expect(within(screen.getByRole("region", { name: "Version comparison" })).getByText("Modified")).toBeVisible();
  expect(scans.mock.calls.map(([source]) => source.blocks.map(block => block.id))).toEqual([[id], [id]]);
  expect([left, right].map(s => parse.mock.calls.filter(([input]) => input === s.body).length)).toEqual([1, 1]);
  const reads = [sheets.mock.calls.length];
  view.rerender(compare(snapshot(3, "=9+1", "10")));
  expect(screen.getByRole("gridcell", { name: "A1: 2" })).toBeVisible();
  expect(screen.getByRole("gridcell", { name: "A1: 10" })).toBeVisible();
  expect(screen.queryByRole("gridcell", { name: "A1: 4" })).toBeNull();
  expect([...reads, sheets.mock.calls.length]).toEqual([2, 3]);
});

it("renders a historical column with its own attachment and saved calculation without rereading the document", () => {
  const id = "019abcde-1111-7111-8111-111111111111";
  const column = "019abcde-1111-7111-8111-222222222222";
  const sheet = "019abcde-1111-7111-8111-333333333333";
  const text = "019abcde-1111-7111-8111-444444444444";
  const root = documentSourceHeader + "\n\n";
  const nested = root + documentBlock(sheet, documentFence("multica-sheet", JSON.stringify({
    schemaVersion: 1, id: sheet, rows: ["r"], columns: ["c"], cells: { "r:c": { formula: "=2+3" } },
  }))) + documentBlock(text, "Historical image");
  const body = root + documentBlock(id, documentFence("multica-columns", JSON.stringify({
    schemaVersion: 1, id, columns: [{ id: column, body: nested }],
  })));
  const snapshot = { body, source_hash: "a".repeat(64), sheets: { [sheet]: { cells: { "r:c": { display: "5" } } } } };
  const client = new QueryClient();
  const sheets = vi.mocked(readSheet).mockClear();
  const parse = vi.mocked(fromMarkdown).mockClear();
  const preview = (saved: typeof snapshot) => <QueryClientProvider client={client}>
    <DocumentContent documentId="doc" workspaceId="ws" content={body} snapshot={saved}
      attachments={[{ id: "file" } as Attachment]} />
  </QueryClientProvider>;
  const view = renderWithI18n(preview(snapshot));
  expect(screen.getByText("Historical image")).toHaveAttribute("data-file", "file");
  expect(screen.getByRole("gridcell", { name: "A1: 5" }).closest(".document-column[data-document-column]")).toHaveAttribute("data-document-column", column);
  expect([body, nested].map(s => parse.mock.calls.filter(([input]) => input === s).length)).toEqual([1, 1]);
  const first = sheets.mock.calls.length;
  view.rerender(preview({ ...snapshot, body: "different version" }));
  expect(screen.getByRole("status")).toHaveTextContent("Pending calculation");
  expect(client.isFetching()).toBe(0);
  view.rerender(preview(snapshot));
  expect(screen.getByRole("status")).toHaveTextContent("Calculated from saved content");
  expect([first, sheets.mock.calls.length]).toEqual([1, 1]);
});

it("revalidates a sheet on payload or reading scope changes and preserves invalid source", () => {
  const id = "019abcde-1111-7111-8111-111111111111";
  const raw = JSON.stringify({
    schemaVersion: 1, id, rows: ["r"], columns: ["c"], cells: { "r:c": { value: "First" } },
  });
  const client = new QueryClient();
  const preview = (payload: string, scope: string) => {
    const body = documentSourceHeader + "\n\n" + documentBlock(id, documentFence("multica-sheet", payload));
    return <QueryClientProvider client={client}>
      <DocumentContent documentId="doc" workspaceId="ws" readingScope={scope} content={body} snapshot={{ body, sheets: {} }} />
    </QueryClientProvider>;
  };
  const sheets = vi.mocked(readSheet).mockClear();
  const view = renderWithI18n(preview(raw, "alice/ws/doc"));
  expect(screen.getByRole("gridcell", { name: "A1: First" })).toBeVisible();
  const calls = [sheets.mock.calls.length];
  for (const [payload, scope] of [
    [raw, "alice/ws/doc"],
    [raw, "bob/ws/doc"],
    [raw.replace("First", "Second"), "bob/ws/doc"],
  ] as const) {
    view.rerender(preview(payload, scope));
    calls.push(sheets.mock.calls.length);
  }
  expect(screen.getByRole("gridcell", { name: "A1: Second" })).toBeVisible();
  expect(screen.queryByText("First")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();

  const invalid = raw.replace('["r"]', '["r","r"]');
  const future = raw.replace('"schemaVersion":1', '"schemaVersion":2');
  for (const payload of [invalid, invalid, future]) {
    view.rerender(preview(payload, "bob/ws/doc"));
    expect(screen.queryByRole("grid")).toBeNull();
    expect(view.container.querySelector("pre")?.textContent).toContain(documentFence("multica-sheet", payload).trimEnd());
    calls.push(sheets.mock.calls.length);
  }
  view.rerender(preview(raw, "bob/ws/doc"));
  expect(screen.getByRole("gridcell", { name: "A1: First" })).toBeVisible();
  expect([...calls, sheets.mock.calls.length]).toEqual([1, 1, 2, 3, 4, 4, 4, 5]);
});
