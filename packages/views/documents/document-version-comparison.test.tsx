import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { documentBlock, documentBlocks, documentFence, documentSourceHeader } from "@multica/core/documents/source";
import type { Attachment } from "@multica/core/types";
import type { DocumentSnapshot } from "@multica/core/documents/schema";
import { renderWithI18n } from "../test/i18n";
import { fromMarkdown } from "mdast-util-from-markdown";
import { DocumentContent } from "./document-content";
import { DocumentVersionComparison } from "./document-version-comparison";

vi.mock("mdast-util-from-markdown", { spy: true });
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
  const parse = vi.mocked(fromMarkdown).mockClear();
  const scans = vi.mocked(documentBlocks).mockClear();
  const left = snapshot(1, "=1+1", "2"), right = snapshot(2, "=3+1", "4");
  renderWithI18n(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <DocumentVersionComparison left={left} right={right} documentId="doc" workspaceId="ws" />
  </QueryClientProvider>);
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
  const parse = vi.mocked(fromMarkdown).mockClear();
  const preview = (saved: typeof snapshot) => <QueryClientProvider client={client}>
    <DocumentContent documentId="doc" workspaceId="ws" content={body} snapshot={saved}
      attachments={[{ id: "file" } as Attachment]} />
  </QueryClientProvider>;
  const view = renderWithI18n(preview(snapshot));
  expect(screen.getByText("Historical image")).toHaveAttribute("data-file", "file");
  expect(screen.getByRole("gridcell", { name: "A1: 5" }).closest(".document-column[data-document-column]")).toHaveAttribute("data-document-column", column);
  expect([body, nested].map(s => parse.mock.calls.filter(([input]) => input === s).length)).toEqual([1, 1]);
  view.rerender(preview({ ...snapshot, body: "different version" }));
  expect(screen.getByRole("status")).toHaveTextContent("Pending calculation");
  expect(client.isFetching()).toBe(0);
});
