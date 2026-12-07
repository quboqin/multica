import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { defaultStorage } from "@multica/core/platform";
import type { Issue } from "@multica/core/types";
import type { DocumentContent } from "@multica/core/documents/schema";
import { DocumentDraftRepository } from "@multica/core/documents/drafts";
import { renderWithI18n } from "../test/i18n";
import { DocumentBodyEditor } from "./document-body-editor";

const api = vi.hoisted(() => ({ getDocumentContent: vi.fn(), commitDocumentContent: vi.fn() }));
vi.mock("@multica/core/api", () => ({ api }));
vi.mock("@multica/core/auth", () => {
  const state = { user: { id: "alice" } };
  return { useAuthStore: Object.assign((selector: (value: typeof state) => unknown) => selector(state), { getState: () => state }) };
});
vi.mock("../editor", () => ({
  ContentEditor: ({ value, onDraftChange, onUpdate }: {
    value: string; onDraftChange: (body: string, base: string) => void; onUpdate: (body: string, base: string) => void;
  }) => <textarea aria-label="Body" value={value} onChange={(event) => onDraftChange(event.target.value, "Original")} onBlur={(event) => onUpdate(event.target.value, "Original")} />,
}));
const original = { id: "doc", workspace_id: "ws", kind: "doc", description: "Original", document_revision: 1, revision: 1 } as Issue;
const scope = { actorId: "alice", workspaceId: "ws", documentId: "doc" };
const repository = new DocumentDraftRepository(defaultStorage);
const snapshot = (body: string, version = 1, documentRevision = version): DocumentContent => ({ title: "Document", body, version, document_revision: documentRevision, source_hash: "a".repeat(64), document_format: 0, supported_format_versions: [0, 1], merged: false });
beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  api.getDocumentContent.mockResolvedValue(snapshot("Original", 4, 1));
  api.commitDocumentContent.mockImplementation(async (_id, input) => snapshot(input.body, 5, 2));
});
afterEach(cleanup);
async function mount(issue = original) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const ui = (value: Issue) => <QueryClientProvider client={client}><DocumentBodyEditor issue={value} attachmentIds={() => []} /></QueryClientProvider>;
  const result = renderWithI18n(ui(issue));
  await screen.findByLabelText("Body");
  return { ...result, ui };
}
it("captures the read history version before debounce even if the server advances", async () => {
  api.commitDocumentContent.mockRejectedValue({ status: 409, message: "conflict" });
  const view = await mount();
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: "Local" } });
  expect(repository.list(scope).drafts[0]?.base).toMatchObject({ version: 4, documentRevision: 1 });
  api.getDocumentContent.mockResolvedValue(snapshot("Remote", 6, 2));
  view.rerender(view.ui({ ...original, document_revision: 2, revision: 2 }));
  fireEvent.blur(screen.getByLabelText("Body"));
  await waitFor(() => expect(api.commitDocumentContent).toHaveBeenCalledWith("doc", expect.objectContaining({ body: "Local", base_version: 4, expected_document_revision: 1 }), "ws"));
  await screen.findByRole("alert");
  expect(repository.list(scope).drafts[0]?.body).toBe("Local");
});
it("acknowledges a save after the caller unmounts without clearing newer input", async () => {
  let resolve!: (value: DocumentContent) => void;
  api.commitDocumentContent.mockImplementationOnce(() => new Promise<DocumentContent>((done) => { resolve = done; }));
  const view = await mount();
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: "First" } });
  fireEvent.blur(screen.getByLabelText("Body"));
  await waitFor(() => expect(api.commitDocumentContent).toHaveBeenCalledTimes(1));
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: "Newest" } });
  view.unmount();
  await act(async () => { resolve(snapshot("First", 5, 2)); });
  await waitFor(() => expect(api.commitDocumentContent).toHaveBeenLastCalledWith("doc", expect.objectContaining({ body: "Newest", base_version: 5, expected_document_revision: 2 }), "ws"));
  await waitFor(() => expect(repository.list(scope).drafts).toEqual([]));
});
it("allows explicit comparison and merged retry against a fetched saved version", async () => {
  api.commitDocumentContent.mockReset().mockRejectedValueOnce(Object.assign(new Error("conflict"), { status: 409 })).mockResolvedValue(snapshot("Merged", 7, 3));
  await mount();
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: "Local" } });
  api.getDocumentContent.mockResolvedValue(snapshot("Remote", 6, 2));
  fireEvent.blur(screen.getByLabelText("Body"));
  await screen.findByText("Remote");
  fireEvent.change(screen.getByRole("textbox", { name: "Your draft — edit to merge" }), { target: { value: "Merged" } });
  fireEvent.click(screen.getByRole("button", { name: "Save merged draft" }));
  await waitFor(() => expect(api.commitDocumentContent).toHaveBeenLastCalledWith("doc", expect.objectContaining({ body: "Merged", base_version: 6, expected_document_revision: 2 }), "ws"));
});
it("keeps a failed draft durable and retries on a browser online event", async () => {
  api.commitDocumentContent.mockRejectedValueOnce(new Error("offline"));
  await mount();
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: "Offline draft" } });
  fireEvent.blur(screen.getByLabelText("Body"));
  await screen.findByRole("alert");
  expect(repository.list(scope).drafts[0]?.body).toBe("Offline draft");
  fireEvent(window, new Event("online"));
  await waitFor(() => expect(repository.list(scope).drafts).toEqual([]));
  expect(api.commitDocumentContent.mock.calls[1]![1].mutation_id).toBe(api.commitDocumentContent.mock.calls[0]![1].mutation_id);
});
