import { screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { ParsedDocumentBody } from "@multica/core/documents/source";
import { renderWithI18n } from "../test/i18n";
import { DocumentsPage } from "./documents-page";

const state = vi.hoisted(() => ({ issue: undefined as undefined | { id: string; description: string },
  detail: vi.fn(), preferences: { visit: vi.fn(), favorites: {}, toggleFavorite: vi.fn() } }));
vi.mock("@multica/core/auth", () => ({ useAuthStore: Object.assign(
  (select: (value: { user: null }) => unknown) => select({ user: null }), { getState: () => ({ user: null }) },
) }));
vi.mock("@tanstack/react-query", async (original) => ({
  ...await original<typeof import("@tanstack/react-query")>(),
  useQuery: ({ queryKey }: { queryKey: string[] }) => ({ data: queryKey[0] === "detail"
    ? state.issue : queryKey[0] === "access" ? undefined : [], isError: false }),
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
vi.mock("@multica/core/documents/session", () => ({ useDocumentDraftPresence: () => false, useActiveDocumentDraftBody: () => undefined }));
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
vi.mock("./document-rail", () => ({ DocumentRail: () => null }));
vi.mock("../issues/components/issue-detail", () => ({
  IssueDetail: (props: { documentSource?: ParsedDocumentBody }) => { state.detail(props); return <div>Loaded detail</div>; },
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
