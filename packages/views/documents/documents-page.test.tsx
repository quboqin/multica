import { screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { DocumentViewSource } from "./document-view-source";
import { renderWithI18n } from "../test/i18n";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { Issue } from "@multica/core/types";
import { DocumentBodyEditor } from "./document-body-editor";
import { DocumentsPage } from "./documents-page";

vi.mock("mdast-util-from-markdown", { spy: true });
vi.mock("../editor", () => ({ ContentEditor: ({ value }: { value: string }) => <div data-testid="editor">{value}</div> }));
vi.mock("./document-content", () => ({ DocumentContent: ({ content }: { content: string }) => <div data-testid="reader">{content}</div> }));
vi.mock("./document-translation", () => ({ DocumentTranslation: ({ children }: { children: React.ReactNode }) => children }));
const state = vi.hoisted(() => ({ issue: undefined as undefined | { id: string; description: string },
  actorId: "alice", denied: false, remote: undefined as string | undefined,
  session: { repository: { list: () => ({ drafts: [], unreadable: 0 }), subscribe: () => () => {} } },
  detail: vi.fn(), rail: vi.fn(), access: undefined as undefined | { can_edit: boolean; can_manage: boolean; collaborators: unknown[] },
  preferences: { visit: vi.fn(), favorites: {}, toggleFavorite: vi.fn() } }));
vi.mock("@multica/core/auth", () => ({ useAuthStore: Object.assign(
  (select: (value: { user: { id: string } }) => unknown) => select({ user: { id: state.actorId } }), { getState: () => ({ user: { id: state.actorId } }) },
) }));
vi.mock("@tanstack/react-query", async (original) => ({
  ...await original<typeof import("@tanstack/react-query")>(),
  useQuery: ({ queryKey }: { queryKey: string[] }) => ({ data: queryKey[0] === "detail"
    ? state.issue : queryKey[0] === "access" ? state.access : [], isError: queryKey[0] === "access" && state.denied }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("@multica/core/issues/queries", () => ({
  issueDetailOptions: () => ({ queryKey: ["detail"] }), issueTimelineOptions: () => ({ queryKey: ["timeline"] }),
}));
vi.mock("@multica/core/documents", () => ({
  documentTreeOptions: () => ({ queryKey: ["tree"] }), documentAccessOptions: () => ({ queryKey: ["access"] }),
  documentKeys: { all: () => [] }, documentPath: () => [],
  useDocumentPreferences: Object.assign((select: (value: typeof state.preferences) => unknown) => select(state.preferences), { getState: () => state.preferences }),
}));
vi.mock("@multica/core/documents/session", () => ({ useDocumentDraftPresence: () => false, useActiveDocumentDraftBody: () => undefined,
  useDocumentSession: () => ({ session: state.session, query: { data: { body: state.remote, version: 1 } } }), }));
vi.mock("@multica/core/paths", () => ({ useCurrentWorkspace: () => ({ id: "ws" }), useWorkspacePaths: () => ({ documents: () => "/ws/documents" }) }));
vi.mock("@multica/core/workspace/hooks", () => ({ useActorName: () => ({ getActorName: () => "Author" }) }));
vi.mock("../navigation", () => ({ useNavigation: () => ({ push: vi.fn() }), AppLink: () => null }));
vi.mock("../cortex", () => ({ DocumentNavigator: () => null }));
vi.mock("../cortex/use-document-commands", () => ({ useCreateDocument: () => ({}), useDocumentCommand: () => ({}) }));
vi.mock("../issues/actions/use-issue-actions", () => ({ useIssueActions: () => ({}) }));
vi.mock("./document-breadcrumb", () => ({ DocumentBreadcrumb: () => null }));
vi.mock("./document-sharing", () => ({ DocumentSharing: () => null }));
vi.mock("./document-export", () => ({ DocumentExport: () => null }));
vi.mock("./document-history", () => ({ useDocumentHistory: () => ({}), DocumentVersionPreview: () => null }));
vi.mock("./document-rail", () => ({ DocumentRail: (props: unknown) => { state.rail(props); return null; } }));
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
