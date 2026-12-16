import { defaultStorage } from "@multica/core/platform";
import { DocumentDraftRepository } from "@multica/core/documents/drafts";
import { fireEvent, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { DocumentViewSource } from "./document-view-source";
import { renderWithI18n } from "../test/i18n";
import { fromMarkdown } from "mdast-util-from-markdown";
import { documentBlock, documentFence, documentSourceHeader } from "@multica/core/documents/source";
import type { Issue } from "@multica/core/types";
import { DocumentBodyEditor } from "./document-body-editor";
import * as recovery from "./document-draft-recovery";
import { DocumentsPage } from "./documents-page";

vi.mock("mdast-util-from-markdown", { spy: true });
vi.mock("../editor", () => ({ ContentEditor: ({ value }: { value: string }) => <div data-testid="editor">{value}</div> }));
vi.mock("../editor/readonly-content", () => ({ ReadonlyContent: ({ content }: { content: string }) => <div data-testid="reader">{content}</div> }));
vi.mock("./document-translation", () => ({ DocumentTranslation: ({ children }: { children: React.ReactNode }) => children }));
const state = vi.hoisted(() => ({ issue: undefined as undefined | { id: string; description: string },
  actorId: "alice", changed: false, denied: false, detailError: false, remote: undefined as string | undefined,
  session: { store: { getState: vi.fn((): {
    storageError: string | null; draft: { id: string; updatedAt: number; body: string; scope: { actorId: string; workspaceId: string; documentId: string } } | null;
  } => ({ storageError: null, draft: null })) }, repository: { list: () => ({ drafts: [], unreadable: 0 }), subscribe: () => () => {} } },
  detail: vi.fn(), rail: vi.fn(), access: undefined as undefined | { can_edit: boolean; can_manage: boolean; collaborators: unknown[] },
  preferences: { visit: vi.fn(), favorites: {}, toggleFavorite: vi.fn() } }));
vi.mock("@multica/core/auth", () => ({ useAuthStore: Object.assign(
  (select: (value: { user: { id: string } }) => unknown) => select({ user: { id: state.actorId } }), { getState: () => ({ user: { id: state.actorId } }) },
) }));
vi.mock("@tanstack/react-query", async (original) => ({
  ...await original<typeof import("@tanstack/react-query")>(),
  useQuery: ({ queryKey }: { queryKey: string[] }) => ({
    data: queryKey[0] === "detail" ? state.issue : queryKey[0] === "access" ? state.access : [],
    isError: queryKey[0] === "detail" ? state.detailError : queryKey[0] === "access" && state.denied,
  }),
  useQueryClient: () => ({
    invalidateQueries: vi.fn(), getQueryState: () => undefined,
    getQueryCache: () => ({ subscribe: () => () => {} }),
  }),
}));
vi.mock("@multica/core/issues/queries", () => ({
  issueDetailOptions: () => ({ queryKey: ["detail"] }), issueTimelineOptions: () => ({ queryKey: ["timeline"] }),
}));
vi.mock("@multica/core/documents", () => ({
  documentTreeOptions: () => ({ queryKey: ["tree"] }), documentAccessOptions: () => ({ queryKey: ["access"] }),
  documentKeys: { all: () => [] }, documentPath: () => [],
  useDocumentPreferences: Object.assign((select: (value: typeof state.preferences) => unknown) => select(state.preferences), { getState: () => state.preferences }),
}));
vi.mock("@multica/core/documents/session", async () => ({
  WebDocumentContext: (await import("react")).createContext(null),
  useDocumentEditorGuard: () => ({ locked: state.changed, concealed: false, canRead: () => !state.changed }), useDocumentDraftPresence: () => false, useActiveDocumentDraftBody: () => undefined,
  documentContentKey: (ws: string, doc: string) => ["content", ws, doc],
  useDocumentSession: (scope: unknown) => ({
    session: { ...state.session, canRead: () => !state.changed, scope, repository: new DocumentDraftRepository(defaultStorage), recover: vi.fn() },
    query: { data: { body: state.remote, version: 1 } },
  }), }));
vi.mock("@multica/core/paths", () => ({ useCurrentWorkspace: () => ({ id: "ws" }), useWorkspacePaths: () => ({ documents: () => "/ws/documents" }) }));
vi.mock("@multica/core/workspace/hooks", () => ({ useActorName: () => ({ getActorName: () => "Author" }) }));
vi.mock("../navigation", () => ({ useNavigation: () => ({ push: vi.fn() }), AppLink: () => null }));
vi.mock("../cortex", () => ({ DocumentNavigator: () => null }));
vi.mock("../cortex/use-document-commands", () => ({ useCreateDocument: () => ({}), useDocumentCommand: () => ({}) }));
vi.mock("../issues/actions/use-issue-actions", () => ({ useIssueActions: () => ({}) }));
vi.mock("./document-breadcrumb", () => ({ DocumentBreadcrumb: () => null }));
vi.mock("./document-sharing", () => ({ DocumentSharing: () => null }));
vi.mock("./document-export", () => ({ DocumentExport: () => null }));
vi.mock("./document-history", () => ({
  useDocumentHistory: (_issue: Issue, _enabled: boolean, memoryDraft: boolean) => ({ cancelRestore: vi.fn(), memoryDraft }),
  DocumentVersionPreview: ({ history }: { history: { memoryDraft: boolean } }) => <section aria-label="Version preview" data-protected={history.memoryDraft} />,
}));
vi.mock("./document-rail", () => ({
  DocumentRail: (props: { onTabChange: (tab: "versions") => void }) => {
    state.rail(props);
    return <button type="button" onClick={() => props.onTabChange("versions")}>Versions</button>;
  },
}));
vi.mock("../issues/components/issue-detail", () => ({
  IssueDetail: (props: { documentSource?: DocumentViewSource }) => { state.detail(props);
    if (state.remote === undefined) return <div>Loaded detail</div>;
    return <DocumentBodyEditor issue={{ ...state.issue, workspace_id: "ws", kind: "doc" } as Issue}
      attachmentIds={() => []} readOnly={!state.access?.can_edit} documentSource={props.documentSource} />;
   },
  IssueDetailSkeleton: () => <div>Loading detail</div>,
}));

it("waits for the route body before mounting a detail that could seed itself from list data", () => {
  const view = renderWithI18n(<DocumentsPage documentId="doc" />);
  expect(screen.getByText("Loading detail")).toBeVisible();
  expect(state.detail).not.toHaveBeenCalled();
  state.issue = { id: "doc", description: "<!-- multica-document:1 -->\n\n<!-- multica:block 019abcde-1111-7111-8111-111111111111 -->\n![image](https://example.test/image.png)\n" };
  view.rerender(<DocumentsPage documentId="doc" />);
  expect(screen.getByText("Loading detail")).toBeVisible();
  expect(state.detail).not.toHaveBeenCalled();
  state.access = { can_edit: false, can_manage: false, collaborators: [] };
  view.rerender(<DocumentsPage documentId="doc" />);
  expect(screen.getByText("Loaded detail")).toBeVisible();
  expect(state.detail.mock.lastCall?.[0].documentSource?.parsed.attachmentReferences?.body).toBe(state.issue.description);
});

it("supplies the current legacy source headings to the outline rail", () => {
  state.issue = { id: "doc", description: "# Before\n\n$$ x\n\n# formula text\n\nx $$\n\n$$\n\n## Unclosed is text" };
  state.access = { can_edit: true, can_manage: true, collaborators: [] };
  renderWithI18n(<DocumentsPage documentId="doc" />);
  expect(state.rail.mock.lastCall?.[0].headings.map((heading: { text: string }) => heading.text)).toEqual(["Before", "Unclosed is text"]);
});

it.each([true, false])("builds one outline from the visible legacy body (editable %s)", (canEdit) => {
  const body = "# 章节\n\n[reference][key]\n\n" + "long paragraph\n\n".repeat(600) + "[key]: /target";
  const parse = vi.mocked(fromMarkdown).mockClear();
  const calls = (value: string) => parse.mock.calls.filter(([input]) => input === value).length;
  state.issue = undefined;
  state.access = { can_edit: canEdit, can_manage: false, collaborators: [] };
  const view = renderWithI18n(<DocumentsPage documentId="doc" />);
  const surface = canEdit ? "editor" : "reader";
  try {
    state.issue = { id: "doc", description: body };
    state.remote = body;
    view.rerender(<DocumentsPage documentId="doc" />);
    expect(screen.getByTestId(surface).textContent).toBe(body);
    expect(calls(body)).toBe(1);
    view.rerender(<DocumentsPage documentId="doc" />);
    expect(calls(body)).toBe(1);
    state.remote = "# Newer\n\n" + body;
    view.rerender(<DocumentsPage documentId="doc" />);
    expect(screen.getByTestId(surface).textContent).toBe(state.remote);
    expect(calls(state.remote)).toBe(1);
    state.issue = { id: "doc", description: state.remote };
    view.rerender(<DocumentsPage documentId="doc" />);
    expect(state.rail.mock.lastCall?.[0].headings[0].text).toBe("Newer");
    expect(calls(state.remote)).toBe(2);
    state.actorId = "bob";
    view.rerender(<DocumentsPage documentId="doc" />);
    expect(calls(state.remote)).toBe(3);
    state.access = { ...state.access, can_edit: !canEdit };
    view.rerender(<DocumentsPage documentId="doc" />);
    expect(screen.getByTestId(canEdit ? "reader" : "editor").textContent).toBe(state.remote);
    expect(calls(state.remote)).toBe(4);
    state.denied = true;
    view.rerender(<DocumentsPage documentId="doc" />);
    expect(screen.queryByTestId("editor")).toBeNull();
    expect(screen.queryByTestId("reader")).toBeNull();
    expect(calls(state.remote)).toBe(4);
    expect(screen.getByRole("alert")).toBeVisible();
  } finally {
    state.remote = undefined;
    state.actorId = "alice";
    state.denied = false;
    view.unmount();
  }
});

it("uses the current reader's validated subtree once per source and rechecks access and identities", () => {
  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const root = documentSourceHeader + "\n\n";
  const columns = (n: number, ...bodies: string[]) => root + documentBlock(id(n), documentFence("multica-columns", JSON.stringify({
    schemaVersion: 1, id: id(n), columns: bodies.map((body, i) => ({ id: id(10 * n + i), body })),
  })));
  const leaf = root + documentBlock(id(3), "正文 😀").replaceAll("\n", "\r\n");
  const inner = columns(2, leaf);
  const sibling = root + documentBlock(id(4), "neighbor");
  const body = columns(1, inner, sibling);
  const calls = vi.mocked(fromMarkdown).mockClear();
  const counts = (...inputs: string[]) => inputs.map(body => calls.mock.calls.filter(([input]) => input === body).length);
  state.actorId = "alice";
  state.access = { can_edit: false, can_manage: false, collaborators: [] };
  state.issue = { id: "doc", description: body };
  state.remote = body;
  const view = renderWithI18n(<DocumentsPage documentId="doc" />);
  try {
    expect(screen.getByText("正文 😀").closest("[data-document-column]")).toHaveAttribute("data-document-column", id(20));
    expect(screen.getByText("neighbor")).toBeVisible();
    expect(counts(body, inner, leaf, sibling)).toEqual([1, 1, 1, 1]);
    state.actorId = "bob";
    view.rerender(<DocumentsPage documentId="doc" />);
    expect(counts(body, inner, leaf, sibling)).toEqual([2, 2, 2, 2]);
    const changed = columns(1, inner, root + documentBlock(id(4), "replacement"));
    state.remote = changed;
    view.rerender(<DocumentsPage documentId="doc" />);
    expect(screen.getByText("replacement")).toBeVisible();
    expect(screen.queryByText("neighbor")).toBeNull();
    expect(counts(changed, inner, leaf, sibling)).toEqual([1, 3, 3, 2]);
    state.remote = columns(1, inner, leaf);
    view.rerender(<DocumentsPage documentId="doc" />);
    expect(view.container.querySelector("pre")?.textContent).toBe(state.remote);
    expect(view.container.querySelector("[data-document-column]")).toBeNull();
    state.denied = true;
    view.rerender(<DocumentsPage documentId="doc" />);
    expect(view.container.querySelector("pre")).toBeNull();
    expect(screen.getByRole("alert")).toBeVisible();
  } finally {
    state.actorId = "alice";
    state.remote = undefined;
    state.denied = false;
    view.unmount();
  }
});

it("hides open history and cached content when the detail refresh fails despite edit access", () => {
  state.issue = { id: "doc", description: "Cached body" };
  state.remote = state.issue.description;
  state.access = { can_edit: true, can_manage: false, collaborators: [] };
  const view = renderWithI18n(<DocumentsPage documentId="doc" />);
  try {
    expect(screen.getByTestId("editor")).toHaveTextContent("Cached body");
    fireEvent.click(screen.getByRole("button", { name: "Versions" }));
    expect(screen.getByRole("region", { name: "Version preview" })).toBeVisible();

    state.detailError = true;
    view.rerender(<DocumentsPage documentId="doc" />);
    expect(screen.queryByRole("region", { name: "Version preview" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Versions" })).toBeNull();
    expect(screen.queryByTestId("editor")).toBeNull();
    expect(screen.queryByText("Cached body")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(/document is unavailable/i);
  } finally {
    view.unmount();
    state.detailError = false;
    state.issue = undefined;
    state.access = undefined;
    state.remote = undefined;
  }
});

it("locks all local drafts while unavailable, then restores only the authorized account and workspace", () => {
  const repository = new DocumentDraftRepository(defaultStorage);
  const scope = { actorId: "alice", workspaceId: "ws", documentId: "doc" };
  const drafts = [scope, scope, { ...scope, workspaceId: "other" }, { ...scope, documentId: "other" }]
    .map((scope, index) => ({
      id: crypto.randomUUID(), scope, body: "Local text " + index, generation: 1,
      base: { body: "Server text", version: 1, documentRevision: 1 },
      operation: null, attachmentIds: [], updatedAt: Date.now() + index * 1000,
    }));
  for (const draft of drafts) repository.save(draft);
  state.issue = { id: "doc", description: "Server text" };
  state.remote = state.issue.description;
  state.access = { can_edit: false, can_manage: false, collaborators: [] };
  state.denied = true;
  const view = renderWithI18n(<DocumentsPage documentId="doc" />);
  try {
    expect(screen.queryByRole("button", { name: "Download source" })).toBeNull();
    expect(screen.queryByText(/Local text|Server text/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Save private copy|Discard|Recover/ })).toBeNull();
    state.actorId = "bob";
    state.denied = false;
    view.rerender(<DocumentsPage documentId="doc" />);
    expect(screen.queryByRole("button", { name: "Download source" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Discard|Recover/ })).toBeNull();
    expect(repository.list(scope).drafts).toHaveLength(2);
    state.actorId = "alice";
    view.rerender(<DocumentsPage documentId="doc" />);
    expect(screen.getAllByRole("button", { name: "Download source" })).toHaveLength(2);
    expect(screen.getByText("Local text 0")).toBeVisible();
    expect(screen.getByText("Local text 1")).toBeVisible();
    expect(screen.queryByText(/Local text [23]/)).toBeNull();
  } finally {
    view.unmount();
    state.denied = false;
    state.remote = undefined;
    state.actorId = "alice";
    for (const draft of drafts) repository.remove(draft.scope, draft.id);
  }
});

it("keeps separate unsaved drafts across access failures only for the current user", () => {
  state.issue = { id: "doc", description: "Server text" };
  state.remote = state.issue.description;
  state.access = { can_edit: true, can_manage: false, collaborators: [] };
  const view = renderWithI18n(<DocumentsPage documentId="doc" />);
  const download = vi.spyOn(recovery, "downloadSource").mockImplementation(() => {});
  try {
    expect(screen.getByTestId("editor")).toBeVisible();
    state.session.store.getState.mockReturnValueOnce({
      storageError: "quota",
      draft: { id: "first", updatedAt: 1000, scope: { actorId: "alice", workspaceId: "ws", documentId: "doc" }, body: "Memory only" },
    });
    state.denied = true;
    view.rerender(<DocumentsPage documentId="doc" />);
    expect(screen.queryByRole("button", { name: /Download|Discard|Recover|Save private copy/ })).toBeNull();
    expect(download).not.toHaveBeenCalled();
    state.denied = false;
    view.rerender(<DocumentsPage documentId="doc" />);
    expect(screen.getByText(/before closing or reloading/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Download source" })).toHaveAccessibleDescription(/before closing or reloading/);
    expect(screen.getByTestId("editor")).toBeVisible();
    state.session.store.getState.mockReturnValueOnce({
      storageError: "quota",
      draft: { id: "second", updatedAt: 3000, scope: { actorId: "alice", workspaceId: "ws", documentId: "doc" }, body: "Another edit" },
    });
    state.denied = true;
    view.rerender(<DocumentsPage documentId="doc" />);
    expect(screen.queryByText(/Memory only|Another edit|Server text/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Download|Discard|Recover|Save private copy/ })).toBeNull();
    expect(download).not.toHaveBeenCalled();
    state.denied = false;
    view.rerender(<DocumentsPage documentId="doc" />);
    const buttons = screen.getAllByRole("button", { name: "Download source" });
    expect(buttons).toHaveLength(2);
    for (const [index, time] of [3000, 1000].entries()) {
      expect(buttons[index]).toHaveAccessibleDescription(expect.stringContaining(new Date(time).toLocaleString()));
    }
    fireEvent.click(screen.getByRole("button", { name: "Versions" }));
    expect(screen.getByRole("region", { name: "Version preview" })).toBeVisible();
    expect(screen.getByText(/before closing or reloading/)).toBeVisible();
    for (const button of screen.getAllByRole("button", { name: "Download source" })) {
      fireEvent.click(button);
    }
    expect(download.mock.calls).toEqual([["Another edit"], ["Memory only"]]);
    state.changed = true;
    view.rerender(<DocumentsPage documentId="doc" />);
    expect(screen.getByRole("alert")).toHaveTextContent("The signed-in account changed");
    expect(screen.queryByRole("button", { name: "Download source" })).toBeNull();
    expect(screen.queryByTestId("editor")).toBeNull();
    state.changed = false;
    view.rerender(<DocumentsPage documentId="doc" />);
    const preview = screen.getByRole("region", { name: "Version preview" });
    expect(preview).toHaveAttribute("data-protected", "true");
    const discard = () => fireEvent.click(screen.getAllByRole("button", { name: "Discard unsaved edits" })[0]!);
    discard();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getAllByRole("button", { name: "Download source" })).toHaveLength(2);
    discard();
    fireEvent.click(screen.getByRole("button", { name: "Discard permanently" }));
    expect(preview).toHaveAttribute("data-protected", "true");
    expect(screen.getByRole("button", { name: "Download source" })).toHaveAccessibleDescription(expect.stringContaining(new Date(1000).toLocaleString()));
    state.actorId = "bob";
    view.rerender(<DocumentsPage documentId="doc" />);
    expect(screen.getByRole("region", { name: "Version preview" })).toHaveAttribute("data-protected", "false");
    state.actorId = "alice";
    view.rerender(<DocumentsPage documentId="doc" />);
    discard();
    fireEvent.click(screen.getByRole("button", { name: "Discard permanently" }));
    expect(screen.getByRole("region", { name: "Version preview" })).toHaveAttribute("data-protected", "false");

    state.denied = true;
    state.actorId = "bob";
    view.rerender(<DocumentsPage documentId="doc" />);
    expect(screen.queryByRole("button", { name: "Download source" })).toBeNull();
    expect(screen.queryByText(/before closing or reloading/)).toBeNull();
  } finally {
    download.mockRestore();
    view.unmount();
    state.actorId = "alice";
    state.denied = false;
    state.remote = undefined;
    state.session.store.getState.mockReset();
  }
});
