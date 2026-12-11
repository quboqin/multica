import { cleanup, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { documentBlock, documentFence, documentSourceHeader } from "@multica/core/documents/source";
import type { DocumentSnapshot } from "@multica/core/documents/schema";
import { renderWithI18n } from "../test/i18n";
import { DocumentVersionComparison } from "./document-version-comparison";

vi.mock("../editor/readonly-content", () => ({
  ReadonlyContent: ({ content }: { content: string }) => <div>{content}</div>,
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
  renderWithI18n(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <DocumentVersionComparison left={snapshot(1, "=1+1", "2")} right={snapshot(2, "=3+1", "4")} documentId="doc" workspaceId="ws" />
  </QueryClientProvider>);
  expect(screen.getAllByText("Unchanged neighbor")).toHaveLength(2);
  expect(screen.getAllByRole("grid")).toHaveLength(2);
  expect(screen.getByRole("gridcell", { name: "A1: 2" })).toBeVisible();
  expect(screen.getByRole("gridcell", { name: "A1: 4" })).toBeVisible();
  expect(screen.getAllByRole("status").map((node) => node.textContent)).toEqual([
    "Calculated from saved content", "Calculated from saved content",
  ]);
  expect(within(screen.getByRole("region", { name: "Version comparison" })).getByText("Modified")).toBeVisible();
});
