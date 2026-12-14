// @vitest-environment jsdom
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../api";
import { refreshDataSource } from "../data-source/query";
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

it.each(["allowed", "denied", "unsupported", "unmount"] as const)(
  "uses the replacement read when reconnect supersedes save verification (%s)",
  async (outcome) => {
    const { session, client, base, scope, snapshot, unmount } = await mountEditor();
    const reads: Array<{ resolve: (value: typeof snapshot) => void; reject: (error: Error) => void }> = [];
    vi.mocked(api.getDocumentContent).mockImplementation(() =>
      new Promise<typeof snapshot>((resolve, reject) => reads.push({ resolve, reject })));
    vi.mocked(api.commitDocumentContent).mockResolvedValue({
      ...snapshot, body: "local", version: 2, document_revision: 2,
    });
    const key = ["documents", scope.workspaceId];
    let saving!: Promise<void>;
    let refreshing!: Promise<void>;
    act(() => {
      session.edit("local", base, []);
      window.dispatchEvent(new Event("online"));
      saving = session.flush();
      refreshing = refreshDataSource(client, key);
    });
    await waitFor(() => expect(reads).toHaveLength(2));
    expect(api.commitDocumentContent).not.toHaveBeenCalled();
    await act(async () => {
      if (outcome === "unmount") unmount();
      reads[0]!.resolve(snapshot);
      if (outcome === "denied") reads[1]!.reject(Object.assign(new Error("denied"), { status: 404 }));
      else reads[1]!.resolve({ ...snapshot, document_format: outcome === "unsupported" ? 27 : 0 });
      await Promise.all([saving, refreshing]);
    });
    const drafts = session.repository.list(scope).drafts;
    for (const draft of drafts) session.repository.remove(scope, draft.id);
    client.clear();
    expect(reads).toHaveLength(2);
    if (outcome === "allowed") {
      expect(api.commitDocumentContent).toHaveBeenCalledTimes(1);
      expect(session.store.getState().draft).toBeNull();
    } else {
      expect(api.commitDocumentContent).not.toHaveBeenCalled();
      expect(drafts).toMatchObject([{ body: "local", operation: null }]);
    }
  },
);

it("waits for the last reconnect read before submitting one queued offline draft", async () => {
  const { session, client, base, scope, unmount, snapshot } = await mountEditor();
  const reads: Array<(value: typeof snapshot) => void> = [];
  vi.mocked(api.getDocumentContent).mockImplementation(() =>
    new Promise<typeof snapshot>(resolve => reads.push(resolve)));
  vi.mocked(api.commitDocumentContent).mockResolvedValue({
    ...snapshot, body: "local", version: 2, document_revision: 2,
  });
  const key = ["documents", scope.workspaceId];
  try {
    onlineManager.setOnline(false);
    let saving!: Promise<void>;
    act(() => {
      session.edit("local", base, []);
      saving = session.flush();
    });
    expect(reads).toHaveLength(0);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      onlineManager.setOnline(true);
    });
    await waitFor(() => expect(reads).toHaveLength(1));
    const refresh = refreshDataSource(client, key);
    await waitFor(() => expect(reads).toHaveLength(2));
    const revision = client.invalidateQueries({ queryKey: key });
    await waitFor(() => expect(reads).toHaveLength(3));
    reads[0]!(snapshot);
    reads[1]!(snapshot);
    expect(api.commitDocumentContent).not.toHaveBeenCalled();
    await act(async () => {
      reads[2]!(snapshot);
      await Promise.all([saving, refresh, revision]);
    });
    expect(reads).toHaveLength(3);
    expect(api.commitDocumentContent).toHaveBeenCalledTimes(1);
    expect(session.repository.list(scope).drafts).toHaveLength(0);
  } finally {
    onlineManager.setOnline(true);
    unmount();
    client.clear();
  }
});
