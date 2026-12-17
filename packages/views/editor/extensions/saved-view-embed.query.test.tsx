import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, screen } from "@testing-library/react";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, expect, it, vi } from "vitest";
import { issueViewKeys } from "@multica/core/issue-views/queries";
import { renderWithI18n } from "../../test/i18n";
import { SavedViewEmbed } from "./saved-view-embed";

const api = vi.hoisted(() => ({ getIssueView: vi.fn() }));
vi.mock("@multica/core/api", () => ({ api }));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws" }));
vi.mock("../../documents/insert-view-dialog", () => ({ InsertViewDialog: () => null }));
vi.mock("../../documents/embedded-saved-view", () => ({ default: () => <div>Private rows</div> }));

function DocumentEditor() {
  const editor = useEditor({
    extensions: [StarterKit, SavedViewEmbed],
    content: { type: "doc", content: [{ type: "savedViewEmbed", attrs: { viewId: "records" } }] },
  });
  return <EditorContent editor={editor} />;
}

afterEach(cleanup);

it("stops presenting cached view details as live after a failed refresh and recovers on a later success", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const refresh = () => act(async () => {
    await client.invalidateQueries({ queryKey: issueViewKeys.detail("ws", "records") });
  });
  api.getIssueView.mockResolvedValue({ id: "records", name: "Project budget" });
  renderWithI18n(<QueryClientProvider client={client}><DocumentEditor /></QueryClientProvider>);
  expect(await screen.findByText("Live")).toBeVisible();
  expect(await screen.findByText("Private rows")).toBeVisible();
  api.getIssueView.mockRejectedValueOnce(new Error("view not found"));
  await refresh();
  expect(await screen.findByText("View unavailable")).toBeVisible();
  expect(screen.queryByText("Project budget")).toBeNull();
  expect(screen.queryByText("Live")).toBeNull();
  expect(screen.queryByText("Private rows")).toBeNull();
  expect(screen.getByRole("button", { name: "Replace view" })).toBeEnabled();
  await refresh();
  expect(await screen.findByText("Project budget")).toBeVisible();
  expect(await screen.findByText("Live")).toBeVisible();
  expect(await screen.findByText("Private rows")).toBeVisible();
});
