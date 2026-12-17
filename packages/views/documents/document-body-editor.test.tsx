import { ApiError } from "@multica/core/api";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { defaultStorage } from "@multica/core/platform";
import type { Issue } from "@multica/core/types";
import type { DocumentContent } from "@multica/core/documents/schema";
import { DocumentDraftRepository } from "@multica/core/documents/drafts";
import { useActiveDocumentDraftBody, useDocumentDraftPresence } from "@multica/core/documents/session";
import { renderWithI18n } from "../test/i18n";
import { DocumentBodyEditor } from "./document-body-editor";
import { useContext, useImperativeHandle, type Ref } from "react";
import { DocumentImageContext } from "./document-image-context";
import { PlantUMLPreview } from "./plantuml-preview";
import { createExcalidrawSource, updateExcalidrawSource } from "@multica/core/documents/excalidraw";
import { documentBlock, documentFence, documentSourceHeader } from "@multica/core/documents/source";
import { parseDocumentView } from "./document-view-source";
import { documentReadingKey } from "@multica/core/documents/reading";
import type { UploadResult } from "@multica/core/hooks/use-file-upload";

const api = vi.hoisted(() => ({ getDocumentContent: vi.fn(), commitDocumentContent: vi.fn(), copyDocument: vi.fn(), analyzeDocumentPlantUML: vi.fn(), renderDocumentPlantUML: vi.fn(), listAgents: vi.fn() }));
const auth = vi.hoisted(() => ({ user: { id: "alice" } }));
const flushPendingUpdate = vi.hoisted(() => vi.fn<() => string | null>());
vi.mock("@multica/core/api", async original => ({
  api, ApiError: (await original<typeof import("@multica/core/api")>()).ApiError,
}));
vi.mock("./document-content", () => ({ DocumentContent: ({ content }: { content: string }) => <div aria-label="Saved body">{content}</div> }));
vi.mock("@multica/core/auth", () => {
  const state = auth;
  return { useAuthStore: Object.assign((selector: (value: typeof state) => unknown) => selector(state), { getState: () => state }) };
});
vi.mock("../editor", () => ({
  ContentEditor: ({ value, onDraftChange, onUpdate, onContentAdopt, ref }: {
    ref?: Ref<{ flushPendingUpdate: typeof flushPendingUpdate }>;
    value: string; onDraftChange: (body: string, base: string) => void; onUpdate: (body: string, base: string) => void; onContentAdopt?: (source: string) => void;
  }) => {
    const upload = useContext(DocumentImageContext);
    useImperativeHandle(ref, () => ({ flushPendingUpdate }), []);
    return <>{value.includes("Alice -> Bob") && <PlantUMLPreview source="@startuml\nAlice -> Bob\n@enduml" />}
      <textarea aria-label="Body" value={value} onFocus={() => onContentAdopt?.(value)} onChange={(event) => onDraftChange(event.target.value, "Original")} onBlur={(event) => onUpdate(event.target.value, "Original")} />
      <button onClick={() => { void upload?.("00000000-0000-4000-8000-000000000001", new File(["image"], "image.png"), { id: "image", type: "image", fileId: "file", x: 0, y: 0, width: 10, height: 10 }); }}>Upload image</button></>;
  },
}));
const original = { id: "doc", workspace_id: "ws", kind: "doc", description: "Original", document_revision: 1, revision: 1 } as Issue;
const scope = { actorId: "alice", workspaceId: "ws", documentId: "doc" };
const repository = new DocumentDraftRepository(defaultStorage);
const snapshot = (body: string, version = 1, documentRevision = version): DocumentContent => ({ title: "Document", body, version, document_revision: documentRevision, source_hash: "a".repeat(64), document_format: 0, supported_format_versions: [0, 1], merged: false });
beforeEach(() => {
  vi.resetAllMocks();
  api.listAgents.mockResolvedValue([]);
  auth.user = { id: "alice" };
  localStorage.clear();
  api.getDocumentContent.mockResolvedValue(snapshot("Original", 4, 1));
  api.commitDocumentContent.mockImplementation(async (_id, input) => snapshot(input.body, 5, 2));
});
afterEach(cleanup);
it.each(["oversized", "duplicate-block"])("retains the complete draft when attachment discovery cannot parse it: %s", async (kind) => {
  const id = "00000000-0000-4000-8000-000000000001";
  const body = kind === "oversized" ? "x".repeat(2 * 1024 * 1024 + 1)
    : documentSourceHeader + "\n\n" + documentBlock(id, "first") + documentBlock(id, "latest typing");
  const view = await mount();
  const attachmentId = "00000000-0000-4000-8000-000000000002";
  const scene = updateExcalidrawSource(createExcalidrawSource(id), [{ id: "picture", type: "image", fileId: "file", x: 0, y: 0, width: 10, height: 10 }], {}, { file: { attachmentId } });
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: documentSourceHeader + "\n\n" + documentBlock(id, documentFence("multica-diagram", scene)) } });
  expect(repository.list(scope).drafts[0]!.attachmentIds).toEqual([attachmentId]);
  const errors: unknown[] = [];
  const onError = (event: ErrorEvent) => { errors.push(event.error); event.preventDefault(); };
  window.addEventListener("error", onError);
  try { fireEvent.change(screen.getByLabelText("Body"), { target: { value: body } }); }
  finally { window.removeEventListener("error", onError); }
  const retained = repository.list(scope).drafts;
  expect(retained).toHaveLength(1);
  expect(retained[0]!.body === body).toBe(true);
  expect(retained[0]!.attachmentIds).toEqual([attachmentId]);
  expect(errors).toEqual([]);
  expect(retained[0]!.base).toMatchObject({ body: "Original", version: 4, documentRevision: 1 });
  expect(api.commitDocumentContent).not.toHaveBeenCalled();
  view.unmount();
  await mount(original, undefined, undefined, true);
  expect(repository.list(scope).drafts[0]!.body === body).toBe(true);
  expect(screen.getAllByRole("button", { name: "Download source" }).length).toBeGreaterThan(0);
  fireEvent.click(screen.getByRole("button", { name: /^Recover local drafts / }));
  fireEvent.click(screen.getByRole("button", { name: "Save private copy" }));
  await screen.findByText("Copy failed. Your draft is preserved. Retry the same copy.");
  expect(api.copyDocument).not.toHaveBeenCalled();
  expect(repository.list(scope).drafts[0]!.body === body).toBe(true);
  expect(api.commitDocumentContent).not.toHaveBeenCalled();
});
it("checks the retained PlantUML draft through the scoped API before committing and permits repair", async () => {
  api.analyzeDocumentPlantUML.mockRejectedValueOnce(Object.assign(new Error("unknown model; draft retained"), { status: 422 })).mockResolvedValue({ count: 3 });
  await mount();
  const editor = screen.getByLabelText("Body");
  const body = "```plantuml\n@startuml\nunknown syntax\n@enduml\n```";
  fireEvent.change(editor, { target: { value: body } }); fireEvent.blur(editor);
  await waitFor(() => expect(api.analyzeDocumentPlantUML).toHaveBeenCalledExactlyOnceWith("doc", "@startuml\nunknown syntax\n@enduml", { workspaceId: "ws", signal: expect.any(AbortSignal) }));
  expect(await screen.findByText("unknown model; draft retained")).toBeVisible();
  expect(api.commitDocumentContent).not.toHaveBeenCalled();
  expect(repository.list(scope).drafts[0]?.body).toBe(body);
  const repaired = body.replace("unknown syntax", "A -> B");
  fireEvent.change(editor, { target: { value: repaired } }); fireEvent.blur(editor);
  await waitFor(() => expect(api.commitDocumentContent).toHaveBeenCalledExactlyOnceWith("doc", expect.objectContaining({ body: repaired }), "ws", "alice"));
});
it.each(["success", "failure", "actor changed"])("waits for an in-flight PlantUML preview (%s) before manual revalidation", async result => {
  let finish!: () => void;
  let rendering = false;
  api.renderDocumentPlantUML.mockImplementation(() => new Promise((resolve, reject) => {
    rendering = true;
    finish = () => {
      rendering = false;
      if (result === "failure") reject(new Error("preview failed"));
      else resolve({ png: "b2s=", source_hash: "a".repeat(64) });
    };
  }));
  const busy = Object.assign(new Error("busy"), { status: 503 });
  api.analyzeDocumentPlantUML.mockRejectedValueOnce(busy).mockImplementation(async () => {
    if (rendering) throw busy;
    return { count: 2 };
  });
  await mount();
  const editor = screen.getByLabelText("Body");
  const body = "```plantuml\n@startuml\nAlice -> Bob\n@enduml\n```";
  fireEvent.change(editor, { target: { value: body } });
  fireEvent.blur(editor);
  await screen.findByText("busy");
  await waitFor(() => expect(api.renderDocumentPlantUML).toHaveBeenCalledTimes(1));
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Save draft" })); });
  expect(repository.list(scope).drafts[0]?.body).toBe(body);
  expect(api.analyzeDocumentPlantUML).toHaveBeenCalledTimes(1);
  expect(api.commitDocumentContent).not.toHaveBeenCalled();
  if (result === "actor changed") auth.user = { id: "bob" };
  await act(async () => { finish(); });
  if (result === "actor changed") {
    expect(api.analyzeDocumentPlantUML).toHaveBeenCalledTimes(1);
    expect(api.commitDocumentContent).not.toHaveBeenCalled();
    expect(repository.list(scope).drafts[0]?.body).toBe(body);
    return;
  }
  await waitFor(() => expect(repository.list(scope).drafts).toEqual([]));
  expect(api.analyzeDocumentPlantUML).toHaveBeenCalledTimes(2);
  expect(api.commitDocumentContent).toHaveBeenCalledExactlyOnceWith("doc", expect.objectContaining({ body }), "ws", "alice");
});
it("does not let a route's older parse make a newer unknown source editable", async () => {
  const future = "<!-- multica-document:2 -->\n\nFuture source";
  api.getDocumentContent.mockResolvedValue(snapshot(future));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  renderWithI18n(<QueryClientProvider client={client}><DocumentBodyEditor issue={original}
    attachmentIds={() => []} documentSource={parseDocumentView("Original", documentReadingKey(scope), false)}
  /></QueryClientProvider>);
  expect((await screen.findByText(/Future source/)).textContent).toBe(future);
  expect(screen.queryByLabelText("Body")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Download source" })).toBeVisible();
});
it("advances the adopted baseline after ACK even when the editor does not replace identical content", async () => {
  await mount();
  const editor = screen.getByLabelText("Body");
  fireEvent.focus(editor);
  fireEvent.change(editor, { target: { value: "First saved edit" } });
  fireEvent.blur(editor);
  await waitFor(() => expect(repository.list(scope).drafts).toEqual([]));
  fireEvent.change(editor, { target: { value: "Next edit" } });
  fireEvent.blur(editor);
  await waitFor(() => expect(api.commitDocumentContent).toHaveBeenLastCalledWith("doc", expect.objectContaining({ body: "Next edit", base_version: 5, expected_document_revision: 2 }), "ws", "alice"));
});
function DraftObserver() {
  const present = useDocumentDraftPresence(scope);
  const body = useActiveDocumentDraftBody(scope);
  return <output aria-label="Draft observer">{JSON.stringify({ present, body })}</output>;
}
async function mount(issue = original, onUploadFile?: () => Promise<UploadResult | null>, onCopyCreated?: (id: string) => void, readOnly = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const ui = (value: Issue, readonly = readOnly) => <QueryClientProvider client={client}><DocumentBodyEditor issue={value} readOnly={readonly} attachmentIds={() => []} onUploadFile={onUploadFile} onCopyCreated={onCopyCreated} /><DraftObserver /></QueryClientProvider>;
  const result = renderWithI18n(ui(issue));
  await screen.findByLabelText(readOnly ? "Saved body" : "Body");
  return { ...result, ui, client };
}

it("keeps refused source editable without offering an unchanged retry, then saves the repair", async () => {
  api.commitDocumentContent.mockRejectedValueOnce(Object.assign(new Error("Diagram exceeds capacity"), { status: 413 }));
  await mount();
  const editor = screen.getByLabelText("Body");
  fireEvent.change(editor, { target: { value: "oversized source" } });
  fireEvent.blur(editor);
  await screen.findByText("Diagram exceeds capacity");
  expect(editor).toHaveValue("oversized source");
  expect(screen.queryByRole("button", { name: "Retry save" })).not.toBeInTheDocument();
  await act(async () => { window.dispatchEvent(new Event("online")); window.dispatchEvent(new Event("focus")); });
  expect(api.commitDocumentContent).toHaveBeenCalledTimes(1);
  fireEvent.change(editor, { target: { value: "repaired source" } });
  fireEvent.blur(editor);
  await screen.findByText("Saved", { exact: true });
  expect(api.commitDocumentContent).toHaveBeenLastCalledWith("doc", expect.objectContaining({ body: "repaired source" }), "ws", "alice");
});

it.each(["navigate", "typing", "unmount", "account"])("settles a private copy without discarding newer work: %s", async (scenario) => {
  const navigate = vi.fn();
  let finish!: (issue: Issue) => void;
  api.commitDocumentContent.mockRejectedValue(Object.assign(new Error("conflict"), { status: 409 }));
  api.copyDocument.mockImplementation(() => new Promise<Issue>((resolve) => { finish = resolve; }));
  const view = await mount(original, undefined, navigate);
  const editor = screen.getByLabelText("Body");
  fireEvent.change(editor, { target: { value: "retained draft" } }); fireEvent.blur(editor);
  fireEvent.click(await screen.findByRole("button", { name: "Save private copy" }));
  await waitFor(() => expect(api.copyDocument).toHaveBeenCalledTimes(1));
  if (scenario === "typing") fireEvent.change(editor, { target: { value: "newer typing" } });
  if (scenario === "unmount") view.unmount();
  if (scenario === "account") auth.user = { id: "bob" };
  await act(async () => finish({ id: "copy", workspace_id: "ws", kind: "doc" } as Issue));
  await waitFor(() => {
    if (scenario === "navigate") expect(navigate).toHaveBeenCalledWith("copy");
    else expect(navigate).not.toHaveBeenCalled();
    if (scenario === "typing") expect(repository.list(scope).drafts[0]?.body).toBe("newer typing");
    else if (scenario === "account") expect(repository.list(scope).drafts[0]?.body).toBe("retained draft");
    else expect(repository.list(scope).drafts).toHaveLength(0);
  });
});
it("preserves the active draft through a permission downgrade and copies without writing the source", async () => {
  const navigate = vi.fn();
  api.copyDocument.mockResolvedValue({ id: "copy", workspace_id: "ws", kind: "doc" });
  const view = await mount(original, undefined, navigate);
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: "local before downgrade" } });
  view.rerender(view.ui(original, true));
  await screen.findByLabelText("Saved body");
  expect(screen.queryByLabelText("Body")).toBeNull();
  expect(screen.getByLabelText("Saved body")).toHaveTextContent("Original");
  expect(screen.getByText("local before downgrade")).toBeVisible();
  await act(async () => { window.dispatchEvent(new Event("online")); window.dispatchEvent(new Event("focus")); });
  expect(api.commitDocumentContent).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Save private copy" }));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith("copy"));
  expect(api.copyDocument).toHaveBeenCalledWith("doc", expect.objectContaining({ body: "local before downgrade" }), "ws", "alice");
  expect(repository.list(scope).drafts).toHaveLength(0);
});

it("disables an unchanged refused copy and re-enables a new copy after source repair", async () => {
  api.commitDocumentContent.mockRejectedValue(Object.assign(new Error("conflict"), { status: 409 }));
  api.copyDocument.mockRejectedValueOnce(Object.assign(new Error("capacity"), { status: 413 }));
  api.copyDocument.mockResolvedValue({ id: "copy", workspace_id: "ws", kind: "doc" });
  const navigate = vi.fn();
  await mount(original, undefined, navigate);
  const editor = screen.getByLabelText("Body");
  fireEvent.change(editor, { target: { value: "refused source" } }); fireEvent.blur(editor);
  fireEvent.click(await screen.findByRole("button", { name: "Save private copy" }));
  await screen.findByText("Copy refused. Your complete draft is preserved. Repair the source before saving a new private copy.");
  expect(screen.getByRole("button", { name: "Save private copy" })).toBeDisabled();
  expect(screen.queryByRole("button", { name: "Retry private copy" })).not.toBeInTheDocument();
  expect(editor).toHaveValue("refused source");
  fireEvent.change(editor, { target: { value: "repaired source" } }); fireEvent.blur(editor);
  expect(screen.getByRole("button", { name: "Save private copy" })).toBeEnabled();
  expect(api.commitDocumentContent).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Save private copy" }));
  await waitFor(() => expect(navigate).toHaveBeenCalledWith("copy"));
  expect(api.copyDocument).toHaveBeenLastCalledWith("doc", expect.objectContaining({ body: "repaired source" }), "ws", "alice");
});
it("warns before closing when a recovered read-only draft cannot persist a copy request", async () => {
  repository.save({ scope, id: crypto.randomUUID(), generation: 1, body: "offline draft", base: { body: "Original", version: 4, documentRevision: 1 }, attachmentIds: [], operation: null, updatedAt: Date.now() });
  await mount(original, undefined, vi.fn(), true);
  fireEvent.click(screen.getByRole("button", { name: /^Recover local drafts / }));
  const write = vi.spyOn(defaultStorage, "setItem").mockImplementationOnce(() => {
    throw new DOMException("Storage full", "QuotaExceededError");
  });
  try {
    fireEvent.click(screen.getByRole("button", { name: "Save private copy" }));
    expect(await screen.findByText("Draft is not safely saved on this device")).toBeVisible();
    expect(await screen.findByText("Copy not confirmed. Download the source before closing this page.")).toBeVisible();
    expect(screen.queryByText(/Your draft is preserved/)).toBeNull();
    expect(api.copyDocument).not.toHaveBeenCalled();
  } finally {
    write.mockRestore();
  }
});

it("recovers a read-only draft and preserves it if current read access is revoked", async () => {
  repository.save({ scope, id: crypto.randomUUID(), generation: 1, body: "offline draft", base: { body: "Original", version: 4, documentRevision: 1 }, attachmentIds: [], operation: null, updatedAt: Date.now() });
  api.copyDocument.mockRejectedValue(Object.assign(new Error("not found"), { status: 404 }));
  await mount(original, undefined, vi.fn(), true);
  fireEvent.click(screen.getByRole("button", { name: /^Recover local drafts / }));
  fireEvent.click(screen.getByRole("button", { name: "Save private copy" }));
  await screen.findByText("Copy failed. Your draft is preserved. Retry the same copy.");
  expect(api.commitDocumentContent).not.toHaveBeenCalled();
  expect(repository.list(scope).drafts.every((draft) => draft.body === "offline draft")).toBe(true);
  expect(screen.getByText("offline draft")).toBeVisible();
});
it("does not send a save that finishes reading after edit permission is removed", async () => {
  const view = await mount();
  let read!: (value: DocumentContent) => void;
  api.getDocumentContent.mockImplementationOnce(() => new Promise<DocumentContent>((resolve) => { read = resolve; }));
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: "pending read" } });
  fireEvent.blur(screen.getByLabelText("Body"));
  await waitFor(() => expect(read).toBeDefined());
  view.rerender(view.ui(original, true));
  await act(async () => read(snapshot("Original", 4, 1)));
  expect(api.commitDocumentContent).not.toHaveBeenCalled();
  expect(repository.list(scope).drafts[0]?.body).toBe("pending read");
  view.rerender(view.ui(original, false));
  expect(await screen.findByLabelText("Body")).toHaveValue("pending read");
});
it.each([false, true])("settles an image after unmount against current draft; account switch=%s", async (switchAccount) => {
  const id = "00000000-0000-4000-8000-000000000001";
  const body = documentSourceHeader + "\n\n" + documentBlock(id, documentFence("multica-diagram", createExcalidrawSource(id)));
  api.getDocumentContent.mockResolvedValue({ ...snapshot(body), document_format: 1 });
  let complete!: (result: UploadResult) => void;
  const upload = vi.fn(() => new Promise<UploadResult>((resolve) => { complete = resolve; }));
  const view = await mount(original, upload);
  fireEvent.click(screen.getByText("Upload image"));
  const latest = body + documentBlock("00000000-0000-4000-8000-000000000002", "Newer text");
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: latest } });
  view.unmount();
  if (switchAccount) auth.user = { id: "bob" };
  await act(async () => { complete({ id: "00000000-0000-4000-8000-000000000003" } as UploadResult); });
  if (switchAccount) {
    expect(api.commitDocumentContent).not.toHaveBeenCalled();
    expect(repository.list(scope).drafts[0]!.body).toBe(latest);
  } else {
    await waitFor(() => expect(api.commitDocumentContent).toHaveBeenCalled());
    const input = api.commitDocumentContent.mock.calls[0]![1];
    expect(input.body).toContain("Newer text");
    expect(input.body).toContain('"attachmentId":"00000000-0000-4000-8000-000000000003"');
    expect(input.attachment_ids).toEqual(["00000000-0000-4000-8000-000000000003"]);
    await waitFor(() => expect(repository.list(scope).drafts).toEqual([]));
  }
});
it("discovers another window's draft, removes stale protection, and keeps active input visible", async () => {
  await mount();
  const id = crypto.randomUUID();
  const key = "document-draft:1:" + JSON.stringify(["alice", "ws", "doc"]) + ":" + id;
  const draft = { id, scope, body: "Other window draft", generation: 1, base: { body: "Original", version: 4, documentRevision: 1 }, operation: null, attachmentIds: [], updatedAt: Date.now() };
  const external = (value: string | null) => {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    fireEvent(window, new StorageEvent("storage", { key, storageArea: localStorage, newValue: value }));
  };
  external(JSON.stringify(draft));
  expect(await screen.findByText("Other window draft")).toBeVisible();
  expect(screen.getByLabelText("Draft observer")).toHaveTextContent('"present":true');
  external(null);
  await waitFor(() => expect(screen.queryByText("Other window draft")).not.toBeInTheDocument());
  expect(screen.getByLabelText("Draft observer")).toHaveTextContent('"present":false');
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: "# Unsaved heading" } });
  expect(screen.getByLabelText("Draft observer")).toHaveTextContent('"body":"# Unsaved heading"');
  localStorage.clear();
  fireEvent(window, new StorageEvent("storage", { key: null, storageArea: localStorage }));
  expect(screen.getByLabelText("Draft observer")).toHaveTextContent('"present":true');
  expect(api.commitDocumentContent).not.toHaveBeenCalled();
});
it("does not submit queued edits or restore a cleared cache after the account changes", async () => {
  let resolve!: (value: DocumentContent) => void;
  api.commitDocumentContent.mockImplementationOnce(() => new Promise<DocumentContent>((done) => { resolve = done; }));
  const view = await mount();
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: "Alice private" } });
  fireEvent.blur(screen.getByLabelText("Body"));
  await waitFor(() => expect(api.commitDocumentContent).toHaveBeenCalledTimes(1));
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: "Alice newer" } });
  view.unmount();
  view.client.clear();
  auth.user = { id: "bob" };
  await act(async () => { resolve(snapshot("Alice private", 5, 2)); });
  expect(api.commitDocumentContent).toHaveBeenCalledTimes(1);
  expect(view.client.getQueryData(["documents", "ws", "content", "doc"])).toBeUndefined();
  expect(repository.list(scope).drafts[0]?.body).toBe("Alice newer");
  expect(repository.list({ ...scope, actorId: "bob" }).drafts).toEqual([]);
});
it("captures the read history version before debounce even if the server advances", async () => {
  api.commitDocumentContent.mockRejectedValue({ status: 409, message: "conflict" });
  const view = await mount();
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: "Local" } });
  expect(repository.list(scope).drafts[0]?.base).toMatchObject({ version: 4, documentRevision: 1 });
  api.getDocumentContent.mockResolvedValue(snapshot("Remote", 6, 2));
  view.rerender(view.ui({ ...original, document_revision: 2, revision: 2 }));
  fireEvent.blur(screen.getByLabelText("Body"));
  await waitFor(() => expect(api.commitDocumentContent).toHaveBeenCalledWith("doc", expect.objectContaining({ body: "Local", base_version: 4, expected_document_revision: 1 }), "ws", "alice"));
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
  await waitFor(() => expect(api.commitDocumentContent).toHaveBeenLastCalledWith("doc", expect.objectContaining({ body: "Newest", base_version: 5, expected_document_revision: 2 }), "ws", "alice"));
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
  await waitFor(() => expect(api.commitDocumentContent).toHaveBeenLastCalledWith("doc", expect.objectContaining({ body: "Merged", base_version: 6, expected_document_revision: 2 }), "ws", "alice"));
});
it("retires the editor's pending update before the merge form takes over the draft", async () => {
  api.commitDocumentContent.mockReset()
    .mockRejectedValueOnce(Object.assign(new Error("conflict"), { status: 409 }))
    .mockRejectedValueOnce(new Error("offline"));
  await mount();
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: "Local" } });
  api.getDocumentContent.mockResolvedValue(snapshot("Remote", 6, 2));
  // Reconnect can surface a conflict before the editor debounce has fired.
  fireEvent(window, new Event("online"));
  const merge = await screen.findByRole("textbox", { name: "Your draft — edit to merge" });
  flushPendingUpdate.mockImplementationOnce(() => {
    expect(repository.list(scope).drafts[0]?.body).toBe("Local");
    return "Local";
  });
  fireEvent.change(merge, { target: { value: "Local\n\nRemote" } });
  expect(flushPendingUpdate).toHaveBeenCalledTimes(1);
  expect(api.commitDocumentContent).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Save merged draft" }));
  await screen.findByRole("button", { name: "Save draft" });
  expect(screen.getByLabelText("Body")).toHaveValue("Local\n\nRemote");
  expect(repository.list(scope).drafts[0]?.body).toBe("Local\n\nRemote");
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

it("cancels replacement without clearing a draft and submits the confirmed version despite background refresh", async () => {
  api.commitDocumentContent.mockRejectedValue(Object.assign(new Error("conflict"), { status: 409 }));
  const view = await mount();
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: "Local" } });
  api.getDocumentContent.mockResolvedValue(snapshot("Remote", 6, 2));
  fireEvent.blur(screen.getByLabelText("Body"));
  await screen.findByText("Remote");
  fireEvent.click(screen.getByRole("button", { name: "Replace with draft" }));
  await screen.findByRole("alertdialog");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(repository.list(scope).drafts[0]?.body).toBe("Local");
  expect(api.commitDocumentContent).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Replace with draft" }));
  await screen.findByRole("alertdialog");
  await act(async () => view.client.setQueryData(["documents", "ws", "content", "doc"], snapshot("Remote newer", 7, 3)));
  fireEvent.click(screen.getByRole("button", { name: "Confirm replacement" }));
  await waitFor(() => expect(api.commitDocumentContent).toHaveBeenLastCalledWith("doc", expect.objectContaining({ body: "Local", base_version: 6, expected_document_revision: 2, require_current_version: true }), "ws", "alice"));
  await screen.findByText("The version or draft changed, or saving failed. Cancel, compare again, then retry.");
  expect(repository.list(scope).drafts[0]?.body).toBe("Local");
});

it.each([401, 403, 404])("stops showing a retained reader snapshot after a %i response", async status => {
  const { client, rerender, ui } = await mount(original, undefined, undefined, true);
  const queryKey = ["documents", "ws", "content", "doc"];
  api.getDocumentContent.mockRejectedValueOnce(new ApiError("Access lost", status, "Denied"));
  await act(async () => { await client.refetchQueries({ queryKey }); });
  expect(client.getQueryState(queryKey)?.status).toBe("error");
  expect(client.getQueryData(queryKey)).toMatchObject({ body: "Original" });
  await waitFor(() => expect(screen.queryByLabelText("Saved body")).toBeNull());
  api.getDocumentContent.mockRejectedValueOnce(new ApiError("Unavailable", 503, "Temporary"));
  await act(async () => { await client.refetchQueries({ queryKey }); });
  rerender(ui(original));
  expect(client.getQueryState(queryKey)?.error).toMatchObject({ status: 503 });
  expect(screen.queryByLabelText("Saved body")).toBeNull();
  api.getDocumentContent.mockResolvedValue(snapshot("Reauthorized", 5));
  await act(async () => { await client.refetchQueries({ queryKey }); });
  expect(await screen.findByLabelText("Saved body")).toHaveTextContent("Reauthorized");
});

it.each([false, true])("isolates local drafts through denial and a temporary failure, then restores them (readOnly=%s)", async readOnly => {
  const queryKey = ["documents", "ws", "content", "doc"];
  repository.save({
    scope, id: crypto.randomUUID(), generation: 1, body: "Separate draft",
    base: { body: "Original", version: 4, documentRevision: 1 },
    attachmentIds: [], operation: null, updatedAt: Date.now(),
  });
  const { client } = await mount(original, undefined, undefined, readOnly);
  await screen.findByRole("region", { name: "Recover local drafts" });
  if (!readOnly) fireEvent.change(screen.getByLabelText("Body"), { target: { value: "Local edit" } });
  const saved = repository.list(scope).drafts;
  for (const status of [403, 503]) {
    api.getDocumentContent.mockRejectedValueOnce(new ApiError("Unavailable", status, "Unavailable"));
    await act(async () => { await client.refetchQueries({ queryKey }); });
    await screen.findByText(/document is unavailable/i);
    expect(screen.queryByLabelText("Body")).toBeNull();
    expect(screen.queryByLabelText("Saved body")).toBeNull();
    expect(screen.queryByRole("region", { name: "Recover local drafts" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Download source" })).toBeNull();
    expect(repository.list(scope).drafts).toEqual(saved);
    expect(api.commitDocumentContent).not.toHaveBeenCalled();
  }
  await act(async () => { await client.refetchQueries({ queryKey }); });
  if (readOnly) {
    expect(await screen.findByLabelText("Saved body")).toHaveTextContent("Original");
    expect(screen.getByText("Separate draft")).toBeVisible();
  } else expect(await screen.findByLabelText("Body")).toHaveValue("Local edit");
  expect(repository.list(scope).drafts).toEqual(saved);
});

it("keeps a retained readable body on a temporary outage", async () => {
  const { client, rerender, ui } = await mount(original, undefined, undefined, true);
  const queryKey = ["documents", "ws", "content", "doc"];
  api.getDocumentContent.mockRejectedValueOnce(new ApiError("Unavailable", 503, "Temporary"));
  await act(async () => { await client.refetchQueries({ queryKey }); });
  rerender(ui(original));
  expect(client.getQueryState(queryKey)?.status).toBe("error");
  expect(screen.getByLabelText("Saved body")).toHaveTextContent("Original");
});

it("offers only the original recovery after the current tab saves its repaired fork", async () => {
  const id = crypto.randomUUID();
  repository.save({
    scope, id, generation: 1, body: "Original offline edit",
    base: { body: "Original", version: 4, documentRevision: 1 },
    attachmentIds: [], operation: null, updatedAt: Date.now(),
  });
  await mount();
  fireEvent.click(screen.getByRole("button", { name: /^Recover local drafts / }));
  const editor = screen.getByLabelText("Body");
  expect(editor).toHaveValue("Original offline edit");
  fireEvent.change(editor, { target: { value: "Repaired offline edit" } });
  fireEvent(window, new Event("focus"));
  fireEvent.blur(editor);
  await waitFor(() => expect(editor).toHaveValue("Repaired offline edit"));
  await screen.findByText("Saved", { exact: true });
  expect(api.commitDocumentContent).toHaveBeenCalledTimes(1);
  expect(repository.list(scope).drafts.map(draft => draft.id)).toEqual([id]);
  expect(screen.getAllByRole("button", { name: /^Recover local drafts / })).toHaveLength(1);
  expect(screen.getByText("Original offline edit")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Discard this local draft" }));
  expect(repository.list(scope).drafts).toHaveLength(0);
  expect(screen.queryByRole("button", { name: /^Recover local drafts / })).toBeNull();
});
it("keeps a manual merge based on the compared version through a background refresh", async () => {
  const conflict = Object.assign(new Error("conflict"), { status: 409 });
  api.commitDocumentContent.mockReset()
    .mockRejectedValueOnce(conflict)
    .mockRejectedValueOnce(conflict)
    .mockResolvedValue(snapshot("Revised merge", 8, 4));
  const { client } = await mount();
  fireEvent.change(screen.getByLabelText("Body"), { target: { value: "Local" } });
  api.getDocumentContent.mockResolvedValue(snapshot("First change", 5, 2));
  fireEvent.blur(screen.getByLabelText("Body"));
  await screen.findByText("First change");
  api.getDocumentContent.mockResolvedValue(snapshot("Reviewed", 6, 3));
  fireEvent.click(screen.getByRole("button", { name: "Compare latest version" }));
  await screen.findByText("Reviewed");
  const merge = () => screen.getByRole("textbox", { name: "Your draft — edit to merge" });
  const save = () => screen.getByRole("button", { name: "Save merged draft" });
  fireEvent.change(merge(), { target: { value: "Proposed merge" } });
  api.getDocumentContent.mockResolvedValue(snapshot("Later change", 7, 4));
  await act(async () => { await client.refetchQueries({ queryKey: ["documents", "ws", "content", "doc"] }); });
  await screen.findByText("Newer version available. Comparing with v6.");
  expect(screen.getByText("Reviewed")).toBeTruthy();
  expect(api.commitDocumentContent).toHaveBeenCalledTimes(1);
  fireEvent.click(save());
  await waitFor(() => expect(api.commitDocumentContent).toHaveBeenCalledTimes(2));
  expect(api.commitDocumentContent.mock.calls[1]![1]).toMatchObject({
    body: "Proposed merge", base_version: 6, expected_document_revision: 3,
  });
  expect(repository.list(scope).drafts[0]?.body).toBe("Proposed merge");
  await screen.findByText("Later change");
  fireEvent.change(merge(), { target: { value: "Revised merge" } });
  fireEvent.click(save());
  await waitFor(() => expect(repository.list(scope).drafts).toEqual([]));
  expect(api.commitDocumentContent.mock.calls[2]![1]).toMatchObject({
    body: "Revised merge", base_version: 7, expected_document_revision: 4,
  });
});
