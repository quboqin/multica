// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../api";
import { useDocumentSession } from "./use-document-session";

vi.mock("../api", () => ({
  api: { getDocumentContent: vi.fn(), commitDocumentContent: vi.fn() },
}));
vi.mock("../auth", () => ({ useAuthStore: { getState: () => ({ user: { id: "actor" } }) } }));

afterEach(() => {
  vi.resetAllMocks();
});

async function mountEditor() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const scope = { actorId: "actor", workspaceId: "workspace", documentId: "doc" };
  const base = { body: "original", version: 1, documentRevision: 1 };
  const snapshot = {
    title: "doc", body: base.body, version: 1, document_revision: 1, source_hash: "a".repeat(64),
    document_format: 0, supported_format_versions: [0, 1], merged: false,
  };
  vi.mocked(api.getDocumentContent).mockResolvedValue(snapshot);
  const { result, unmount } = renderHook(() => useDocumentSession(scope, 1), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  await waitFor(() => expect(result.current.query.isSuccess).toBe(true));
  const { session } = result.current;
  return { session, client, scope, base, unmount, snapshot };
}

it("does not submit a local draft against cached content when the editor leaves during verification", async () => {
  const { session, client, scope, base, unmount } = await mountEditor();
  let rejectRead!: (error: Error) => void;
  vi.mocked(api.getDocumentContent).mockImplementationOnce(() =>
    new Promise((_, reject) => { rejectRead = reject; }));
  let saving!: Promise<void>;
  act(() => {
    session.edit("local", base, []);
    saving = session.flush();
  });
  unmount();
  rejectRead(Object.assign(new Error("Unavailable"), { status: 404 }));
  await saving;
  expect(api.commitDocumentContent).not.toHaveBeenCalled();
  expect(session.repository.list(scope).drafts).toMatchObject([{ body: "local", operation: null }]);
  session.repository.remove(scope, session.store.getState().draft!.id);
  client.clear();
});

it("submits after an unchanged but successfully refreshed version", async () => {
  const { session, client, base, snapshot, unmount } = await mountEditor();
  vi.mocked(api.commitDocumentContent).mockResolvedValue({
    ...snapshot, body: "local", version: 2, document_revision: 2,
  });
  await act(async () => {
    session.edit("local", base, []);
    await session.flush();
  });
  expect(api.commitDocumentContent).toHaveBeenCalledTimes(1);
  expect(session.store.getState().draft).toBeNull();
  unmount();
  client.clear();
});
