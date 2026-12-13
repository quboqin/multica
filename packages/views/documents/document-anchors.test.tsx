import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiError } from "@multica/core/api";
import { anchorDraftKey, useDocumentAnchorDraft } from "@multica/core/documents/anchor-draft";
import { textSelectionAnchor } from "@multica/core/documents/anchors";
import * as documentSource from "@multica/core/documents/source";
import { documentBlock, documentFence, documentSourceHeader } from "@multica/core/documents/source";
import { renderWithI18n } from "../test/i18n";
import { DocumentCommentInput } from "./document-comment-input";
import { DocumentAnchorPicker } from "./document-anchor-picker";
import { DocumentAnchorBadge, DocumentAnchorProvider } from "./document-anchor-badge";

const state = vi.hoisted(() => ({ user: { id: "alice" }, draftBody: undefined as string | undefined }));
const api = vi.hoisted(() => ({ getDocumentContent: vi.fn() }));
vi.mock("@multica/core/auth", () => ({ useAuthStore: Object.assign((selector: (s: typeof state) => unknown) => selector(state), { getState: () => state }) }));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws" }));
vi.mock("@multica/core/api", async (original) => ({
  ApiError: (await original<typeof import("@multica/core/api")>()).ApiError,
  api,
}));
vi.mock("@multica/core/documents/session", async (original) => ({
  ...await original<typeof import("@multica/core/documents/session")>(),
  useActiveDocumentDraftBody: () => state.draftBody,
}));
vi.mock("../issues/components/comment-input", () => ({ CommentInput: ({ onSubmit }: { onSubmit: (content: string) => Promise<unknown> }) => <button onClick={() => { void onSubmit("review"); }}>Send</button> }));
const id = "11111111-1111-4111-8111-111111111111";
const body = documentSourceHeader + "\n\n" + documentBlock(id, "unique words");
const anchor = textSelectionAnchor(documentSource.parseDocumentSource(body), 2, id, "unique")!;
const key = anchorDraftKey("alice", "ws", "doc");
function AnchoredComment({ client, readOnly = false }: { client: QueryClient; readOnly?: boolean }) {
  return <QueryClientProvider client={client}>
    <DocumentAnchorProvider enabled documentId="doc" readOnly={readOnly}>
      <DocumentAnchorBadge documentId="doc" anchor={{ ...anchor, revision: 1, location: { valid: true } }} />
    </DocumentAnchorProvider>
  </QueryClientProvider>;
}

afterEach(cleanup);
beforeEach(() => { state.user.id = "alice"; state.draftBody = undefined; useDocumentAnchorDraft.setState({ drafts: {} }); vi.clearAllMocks(); });

it("does not insert the anchor toolbar during a diagram gesture or when using its controls", async () => {
  window.getSelection()?.removeAllRanges();
  const source = documentSourceHeader + "\n\n" + documentBlock(id, documentFence("multica-diagram", JSON.stringify({
    schemaVersion: 1, id, kind: "flowchart", nodes: [{ id: "node" }], edges: [],
  })));
  renderWithI18n(<DocumentAnchorPicker actorId="alice" workspaceId="ws" documentId="doc" body={source} version={2} save={vi.fn()}>
    <div data-document-block-id={id}><div data-native-diagram="flowchart">
      <button>Add node</button><div className="react-flow__node" data-id="node">Review node</div>
    </div></div>
  </DocumentAnchorPicker>);
  const control = screen.getByRole("button", { name: "Add node" });
  fireEvent.pointerDown(control);
  expect(screen.queryByRole("button", { name: "Comment on selection" })).not.toBeInTheDocument();
  fireEvent.mouseUp(control);
  expect(screen.queryByRole("button", { name: "Comment on selection" })).not.toBeInTheDocument();
  const node = screen.getByText("Review node");
  fireEvent.pointerDown(node);
  expect(screen.queryByRole("button", { name: "Comment on selection" })).not.toBeInTheDocument();
  fireEvent.pointerUp(node);
  expect(screen.queryByRole("button", { name: "Comment on selection" })).not.toBeInTheDocument();
  await screen.findByRole("button", { name: "Comment on selection" });
});

it.each(["pointer", "keyboard"])("replaces an image anchor with a native cell button using %s, but ignores sheet controls", async (gesture) => {
  window.getSelection()?.removeAllRanges();
  const imageId = "22222222-2222-4222-8222-222222222222";
  const attachmentId = "33333333-3333-4333-8333-333333333333";
  const source = documentSourceHeader + "\n\n"
    + documentBlock(imageId, `![Review image](/api/attachments/${attachmentId}/download)`)
    + documentBlock(id, documentFence("multica-sheet", JSON.stringify({ schemaVersion: 1, id,
      rows: ["row"], columns: ["column"], cells: { "row:column": { type: "text", value: "Review cell" } },
    })));
  renderWithI18n(<DocumentAnchorPicker actorId="alice" workspaceId="ws" documentId="doc" body={source} version={2} save={vi.fn().mockResolvedValue({ body: source, version: 2 })}>
    <div data-document-block-id={imageId}><div data-document-attachment={attachmentId}><img alt="Review image" /></div></div>
    <div data-document-block-id={id}>
      <button role="gridcell" data-document-row="row" data-document-column="column" aria-label="A1: Review cell"><span>Review cell</span></button>
      <button>Format</button>
    </div>
  </DocumentAnchorPicker>);
  fireEvent.mouseUp(screen.getByAltText("Review image"));
  fireEvent.click(await screen.findByRole("button", { name: "Comment on selection" }));
  await waitFor(() => expect(useDocumentAnchorDraft.getState().drafts[key]?.kind).toBe("image"));
  if (gesture === "pointer") {
    fireEvent.pointerUp(screen.getByText("Review cell"));
    fireEvent.mouseUp(screen.getByText("Review cell"));
  } else fireEvent.keyUp(screen.getByRole("gridcell"), { key: "Enter" });
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  fireEvent.click(screen.getByRole("button", { name: "Comment on selection" }));
  await waitFor(() => expect(useDocumentAnchorDraft.getState().drafts[key]).toMatchObject({
    kind: "cell", block_id: id, target: { sheet_id: id, row_id: "row", column_id: "column" },
  }));
  fireEvent.mouseUp(screen.getByRole("button", { name: "Format" }));
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  fireEvent.click(screen.getByRole("button", { name: "Comment on selection" }));
  await waitFor(() => expect(useDocumentAnchorDraft.getState().drafts[key]?.kind).toBe("cell"));
});

it("locates the saved readonly source even when a recovered draft has deleted the target", async () => {
  state.draftBody = documentSourceHeader;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  api.getDocumentContent.mockResolvedValue({ body });
  const view = renderWithI18n(<AnchoredComment client={client} readOnly />);
  await waitFor(() => expect(screen.getByRole("button", { name: "Locate source" })).toBeEnabled());
  view.rerender(<AnchoredComment client={client} />);
  expect(screen.getByRole("button", { name: "Locate source" })).toBeDisabled();
});

it("keeps a target after failed sends, then consumes only that target after an ACK even when unmounted", async () => {
  useDocumentAnchorDraft.getState().set(key, anchor);
  let accept!: (value: string) => void;
  const submit = vi.fn().mockResolvedValueOnce(false).mockImplementationOnce(() => new Promise<string>((resolve) => { accept = resolve; }));
  const view = renderWithI18n(<DocumentCommentInput issueId="doc" onSubmit={submit} />);
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect(useDocumentAnchorDraft.getState().drafts[key]).toBe(anchor);
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
  expect(submit.mock.calls[1]?.[5]).toBe(anchor);
  view.unmount();
  await act(async () => accept("comment-id"));
  expect(useDocumentAnchorDraft.getState().drafts[key]).toBeUndefined();
});

it("does not send the old actor's pending target after account switch", () => {
  useDocumentAnchorDraft.getState().set(key, anchor);
  const submit = vi.fn();
  renderWithI18n(<DocumentCommentInput issueId="doc" onSubmit={submit} />);
  state.user.id = "bob";
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(submit).not.toHaveBeenCalled();
  expect(useDocumentAnchorDraft.getState().drafts[key]).toBe(anchor);
});

it("requires a saved uniquely resolvable text selection and preserves selection after offline save failure", async () => {
  const save = vi.fn().mockResolvedValueOnce(null).mockResolvedValue({ body, version: 2 });
  renderWithI18n(<DocumentAnchorPicker actorId="alice" workspaceId="ws" documentId="doc" body={body} version={2} save={save}><div data-document-block-id={id}><p>unique words</p></div></DocumentAnchorPicker>);
  const text = screen.getByText("unique words");
  const range = document.createRange(); range.setStart(text.firstChild!, 0); range.setEnd(text.firstChild!, 6);
  window.getSelection()?.removeAllRanges(); window.getSelection()?.addRange(range);
  fireEvent.mouseUp(text);
  fireEvent.click(await screen.findByRole("button", { name: "Comment on selection" }));
  await screen.findByRole("alert");
  expect(useDocumentAnchorDraft.getState().drafts[key]).toBeUndefined();
  fireEvent.click(screen.getByRole("button", { name: "Comment on selection" }));
  await waitFor(() => expect(useDocumentAnchorDraft.getState().drafts[key]).toMatchObject(anchor));
});

it("disables locate when the target is gone and enables it when the same source identity returns", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  api.getDocumentContent.mockResolvedValue({ body: documentSourceHeader });
  renderWithI18n(<AnchoredComment client={client} />);
  await screen.findByText("The original target changed or was deleted.");
  expect(screen.getByRole("button", { name: "Locate source" })).toBeDisabled();
  act(() => client.setQueryData(["documents", "ws", "content", "doc"], { body }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Locate source" })).toBeEnabled());
});

it("scrolls to the whiteboard and reports an unavailable element until its canvas accepts location", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const source = documentSourceHeader + "\n\n" + documentBlock(id, documentFence("multica-diagram", JSON.stringify({
    id, schemaVersion: 1, kind: "excalidraw", elements: [{ id: "rect", type: "rectangle", x: 0, y: 0, width: 100, height: 100 }], files: {}, appState: {},
  })));
  api.getDocumentContent.mockResolvedValue({ body: source });
  const view = renderWithI18n(<QueryClientProvider client={client}><DocumentAnchorProvider enabled documentId="doc" readOnly={false}>
    <div data-document-owner="doc"><div data-document-block-id={id}><div data-native-excalidraw /></div></div>
    <DocumentAnchorBadge documentId="doc" anchor={{ kind: "diagram", block_id: id, base_version: 2, quote: "", target: { element_id: "rect" }, revision: 1, location: { valid: true } }} />
  </DocumentAnchorProvider></QueryClientProvider>);
  const block = view.container.querySelector<HTMLElement>("[data-document-block-id]")!;
  const scroll = vi.fn();
  block.scrollIntoView = scroll;
  await waitFor(() => expect(screen.getByRole("button", { name: "Locate source" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Locate source" }));
  expect(scroll).toHaveBeenCalledWith({ block: "center" });
  expect(screen.getByRole("status")).toBeVisible();
  block.querySelector("[data-native-excalidraw]")!.addEventListener("multica:locate-diagram-element", (event) => event.preventDefault());
  fireEvent.click(screen.getByRole("button", { name: "Locate source" }));
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});

it("parses a shared body only once for several comments and a subsequent render", () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  const source = body + "\n\n" + documentBlock("22222222-2222-4222-8222-222222222222", "other block");
  client.setQueryData(["documents", "ws", "content", "doc"], { body: source });
  const parsed = documentSource.parseDocumentSource(source);
  const anchors = [anchor, textSelectionAnchor(parsed, 2, id, "words")!,
    textSelectionAnchor(parsed, 2, "22222222-2222-4222-8222-222222222222", "other")!];
  const parse = vi.spyOn(documentSource, "parseDocumentSource");
  try {
    const comments = () => <QueryClientProvider client={client}>
      <DocumentAnchorProvider enabled documentId="doc" readOnly={false}>
        {anchors.map(item => (
          <DocumentAnchorBadge key={item.quote} documentId="doc" anchor={{ ...item, revision: 1, location: { valid: true } }} />
        ))}
      </DocumentAnchorProvider>
    </QueryClientProvider>;
    const view = renderWithI18n(comments());
    view.rerender(comments());
    const buttons = screen.getAllByRole("button", { name: "Locate source" });
    expect(buttons).toHaveLength(3);
    buttons.forEach(button => expect(button).toBeEnabled());
    expect(parse).toHaveBeenCalledTimes(1);
  } finally { parse.mockRestore(); }
});

it.each([401, 403, 404])("disables stale saved and draft locations after a %i content read", async (status) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const queryKey = ["documents", "ws", "content", "doc"];
  client.setQueryData(queryKey, { body });
  state.draftBody = body;
  api.getDocumentContent.mockRejectedValueOnce(new ApiError("Access lost", status, "Denied"));
  renderWithI18n(<AnchoredComment client={client} />);
  const button = screen.getByRole("button", { name: "Locate source" });
  expect(button).toBeEnabled();
  await act(async () => { await client.refetchQueries({ queryKey }); });
  expect(client.getQueryState(queryKey)?.status).toBe("error");
  await waitFor(() => expect(button).toBeDisabled());
  act(() => { client.setQueryData(queryKey, { body }); });
  await waitFor(() => expect(button).toBeEnabled());
});

it("uses the page parse only for the exact visible body and isolates document switches", () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  client.setQueryData(["documents", "ws", "content", "doc"], { body });
  client.setQueryData(["documents", "ws", "content", "next"], { body: documentSourceHeader });
  const page = { body, parsed: documentSource.parseDocumentSource(body) };
  const parse = vi.spyOn(documentSource, "parseDocumentSource");
  const render = (documentId: string, readOnly: boolean) => <QueryClientProvider client={client}>
    <DocumentAnchorProvider documentId={documentId} enabled readOnly={readOnly} documentSource={page}>
      <DocumentAnchorBadge documentId={documentId} anchor={{ ...anchor, revision: 1, location: { valid: true } }} />
    </DocumentAnchorProvider>
  </QueryClientProvider>;
  try {
    const view = renderWithI18n(render("doc", false));
    const locate = () => screen.getByRole("button", { name: "Locate source" });
    expect(locate()).toBeEnabled();
    expect(parse).not.toHaveBeenCalled();
    state.draftBody = body.replace("unique", "changed");
    view.rerender(render("doc", false));
    expect(locate()).toBeDisabled();
    expect(parse).toHaveBeenCalledExactlyOnceWith(state.draftBody);
    view.rerender(render("doc", true));
    expect(locate()).toBeEnabled();
    expect(parse).toHaveBeenCalledTimes(1);
    view.rerender(render("next", true));
    expect(locate()).toBeDisabled();
    expect(parse).toHaveBeenLastCalledWith(documentSourceHeader);
  } finally { parse.mockRestore(); }
});

it("keeps an editable draft locatable on a transient content failure", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  state.draftBody = body;
  api.getDocumentContent.mockRejectedValueOnce(new TypeError("Network unavailable"));
  renderWithI18n(<AnchoredComment client={client} />);
  await waitFor(() => expect(client.getQueryState(["documents", "ws", "content", "doc"])?.status).toBe("error"));
  expect(screen.getByRole("button", { name: "Locate source" })).toBeEnabled();
});

const repeated = "first same last **same** end";
const selectionBody = documentSourceHeader + "\n\n" + documentBlock(id, repeated);

function selectSecondOccurrence(save: () => Promise<{ body: string; version: number } | null>) {
  const page = { body: selectionBody, parsed: documentSource.parseDocumentSource(selectionBody) };
  const view = renderWithI18n(
    <DocumentAnchorPicker actorId="alice" workspaceId="ws" documentId="doc" body={selectionBody} parsedBody={page} version={2} save={save}>
      <div data-document-block-id={id}><p>first same last <strong>same</strong> end</p></div>
    </DocumentAnchorPicker>,
  );
  const text = screen.getByText("same", { selector: "strong" });
  const range = document.createRange();
  range.selectNodeContents(text);
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(range);
  fireEvent.keyUp(text, { key: "Shift" });
  return view;
}

it.each(["", "😀新增 "])("uses the saved version and parses only changed selection bytes (%j)", async (extra) => {
  const saved = documentSourceHeader + "\n\n" + documentBlock(id, extra + repeated);
  const save = vi.fn().mockResolvedValue({ body: saved, version: 7 });
  selectSecondOccurrence(save);
  const parse = vi.spyOn(documentSource, "parseDocumentSource");
  try {
    fireEvent.click(screen.getByRole("button", { name: "Comment on selection" }));
    await waitFor(() => expect(useDocumentAnchorDraft.getState().drafts[key]).toMatchObject({
      block_id: id, kind: "text", base_version: 7, quote: "same",
      target: { start: 16 + extra.length, end: 20 + extra.length, prefix: extra + "first same last ", suffix: " end" },
    }));
    expect(save).toHaveBeenCalledTimes(1);
    expect(parse.mock.calls.map(([input]) => input)).toEqual(extra ? [saved] : []);
  } finally { parse.mockRestore(); }
});

it.each([
  ["deleted", documentSourceHeader, 7],
  ["ambiguous", documentSourceHeader + "\n\n" + documentBlock(id, repeated + " " + repeated), 7],
  ["changed", selectionBody.replace("last", "altered"), 7],
  ["invalid version", selectionBody, 0],
] as const)("keeps the pending target when the saved selection is %s", async (_, saved, version) => {
  useDocumentAnchorDraft.getState().set(key, anchor);
  selectSecondOccurrence(async () => ({ body: saved, version }));
  fireEvent.click(screen.getByRole("button", { name: "Comment on selection" }));
  await screen.findByRole("alert");
  expect(useDocumentAnchorDraft.getState().drafts[key]).toBe(anchor);
});

it.each(["account switch", "unmount"])("ignores a selection save that returns after %s", async (action) => {
  let complete!: (value: { body: string; version: number }) => void;
  const save = vi.fn(() => new Promise<{ body: string; version: number }>(resolve => { complete = resolve; }));
  const view = selectSecondOccurrence(save);
  fireEvent.click(screen.getByRole("button", { name: "Comment on selection" }));
  expect(save).toHaveBeenCalledTimes(1);
  if (action === "unmount") view.unmount();
  else state.user.id = "bob";
  await act(async () => complete({ body: selectionBody, version: 7 }));
  expect(useDocumentAnchorDraft.getState().drafts).toEqual({});
});
