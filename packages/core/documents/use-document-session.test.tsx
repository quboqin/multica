// @vitest-environment jsdom
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../api";
import { ApiError } from "../api/client";
import { refreshDataSource } from "../data-source/query";
import type { DocumentContent } from "./schema";
import { documentContentKey, useDocumentEditorGuard, useDocumentSession } from "./use-document-session";

vi.mock("../api", () => ({
  api: { getMe: vi.fn(), getDocumentContent: vi.fn(), commitDocumentContent: vi.fn() },
}));
vi.mock("../auth", () => ({ useAuthStore: { getState: () => ({ user: { id: "actor" } }) } }));

afterEach(() => {
  vi.resetAllMocks();
});

async function mountEditor(current?: DocumentContent) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const scope = { actorId: "actor", workspaceId: "workspace", documentId: "doc" };
  const snapshot = current ?? {
    title: "doc", body: "original", version: 1, document_revision: 1, source_hash: "a".repeat(64),
    document_format: 0, supported_format_versions: [0, 1], merged: false,
  };
  const base = { body: snapshot.body, version: snapshot.version, documentRevision: snapshot.document_revision };
  vi.mocked(api.getDocumentContent).mockResolvedValue(snapshot);
  const { result, unmount } = renderHook(() => useDocumentSession(scope, snapshot.document_revision), {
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

it("replays a recovered save on focus without replacing a newer version with the old receipt", async () => {
  const first = await mountEditor();
  const { scope, snapshot } = first;
  const receipt = { ...snapshot, body: "my edit", version: 2, document_revision: 2, source_hash: "b".repeat(64) };
  const current = { ...snapshot, body: "later edit", version: 3, document_revision: 3, source_hash: "c".repeat(64) };
  const commit = vi.mocked(api.commitDocumentContent);
  commit.mockRejectedValueOnce(new Error("response lost")).mockResolvedValueOnce(receipt);
  await act(async () => {
    first.session.edit(receipt.body, first.base, []);
    await first.session.flush();
  });
  first.unmount();
  first.client.clear();

  const { session, client, unmount } = await mountEditor(current);
  const [original] = session.repository.list(scope).drafts;
  try {
    expect(original?.operation?.input).toEqual(commit.mock.calls[0]![1]);
    act(() => session.recover(original!));
    const fork = session.store.getState().draft!;
    expect(fork.id).not.toBe(original!.id);
    expect(session.repository.read(scope, fork.id)?.body).toBe(receipt.body);
    expect(commit).toHaveBeenCalledTimes(1);

    vi.mocked(api.getDocumentContent).mockClear();
    act(() => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(session.store.getState().status).toBe("saved"));
    expect(api.getDocumentContent).toHaveBeenCalledWith(scope.documentId, expect.objectContaining({ workspaceId: scope.workspaceId }));
    expect(commit).toHaveBeenCalledTimes(2);
    expect(commit.mock.calls[1]).toEqual(commit.mock.calls[0]);
    expect(client.getQueryData(documentContentKey(scope.workspaceId, scope.documentId))).toEqual(current);
    expect(session.repository.list(scope).drafts).toEqual([original]);
  } finally {
    unmount();
    client.clear();
    for (const draft of session.repository.list(scope).drafts) session.repository.remove(scope, draft.id);
  }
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

it("conceals drafts while returning to a tab and unlocks only after the original account returns", async () => {
  const me = vi.mocked(api.getMe);
  type Identity = Awaited<ReturnType<typeof api.getMe>>;
  me.mockResolvedValue({ id: "actor" } as Identity);
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  const guard = renderHook(() => useDocumentEditorGuard("actor"));
  try {
    expect(guard.result.current.concealed).toBe(true);
    expect(guard.result.current.canRead("doc")).toBe(false);
    hidden.mockReturnValue(false);
    me.mockResolvedValueOnce({ id: "other" } as Identity);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(guard.result.current.locked).toBe(true);
    expect(guard.result.current.canRead("doc")).toBe(false);
    me.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(guard.result.current.locked).toBe(true);
    expect(guard.result.current.canRead("doc")).toBe(false);
    await act(async () => { window.dispatchEvent(new Event("online")); });
    const { canRead, ...state } = guard.result.current;
    expect(state).toEqual({ locked: false, concealed: false });
    expect(canRead("doc")).toBe(true);
  } finally {
    hidden.mockRestore();
    guard.unmount();
  }
});

it("requires a fresh identity after a denied read even when an older identity check finishes late", async () => {
  type Identity = Awaited<ReturnType<typeof api.getMe>>;
  let resolve!: (value: Identity) => void;
  const me = vi.mocked(api.getMe);
  me.mockReturnValueOnce(new Promise<Identity>(done => { resolve = done; }))
    .mockRejectedValueOnce(new Error("identity unavailable"))
    .mockResolvedValueOnce({ id: "other" } as Identity)
    .mockResolvedValueOnce({ id: "actor" } as Identity);
  const guard = renderHook(failed => useDocumentEditorGuard("actor", failed), { initialProps: false });
  try {
    guard.rerender(true);
    guard.rerender(false);
    await act(async () => { resolve({ id: "actor" } as Identity); });
    expect(guard.result.current.locked).toBe(true);
    expect(guard.result.current.canRead("doc")).toBe(false);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(guard.result.current.locked).toBe(true);
    expect(guard.result.current.canRead("doc")).toBe(false);
    await act(async () => { window.dispatchEvent(new Event("online")); });
    expect(guard.result.current.locked).toBe(false);
  } finally {
    guard.unmount();
  }
});

it("stops focus retries without clearing the original draft if the cookie changes after verification", async () => {
  const { session, scope, base, client, unmount } = await mountEditor();
  const commit = vi.mocked(api.commitDocumentContent);
  commit.mockRejectedValueOnce(new Error("not delivered"))
    .mockRejectedValueOnce(new ApiError("changed", 412, "Precondition Failed", { code: "document_editor_changed" }));
  try {
    await act(async () => {
      session.edit("private input", base, []);
      await session.flush();
    });
    const original = session.repository.list(scope).drafts[0]!;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(2));
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("online"));
      await session.flush();
    });
    expect(commit).toHaveBeenCalledTimes(2);
    expect(commit).toHaveBeenLastCalledWith("doc", original.operation!.input, "workspace", "actor");
    expect(session.repository.list(scope).drafts).toEqual([original]);
    expect(session.repository.list({ ...scope, actorId: "other" }).drafts).toEqual([]);
  } finally {
    unmount();
    client.clear();
    for (const draft of session.repository.list(scope).drafts) session.repository.remove(scope, draft.id);
  }
});
