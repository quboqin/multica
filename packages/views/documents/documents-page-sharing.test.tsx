import { ApiError } from "@multica/core/api";
import { documentAccessOptions } from "@multica/core/documents";
import { createQueryClient } from "@multica/core/query-client";
import { copyText } from "@multica/ui/lib/clipboard";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { expect, it, vi } from "vitest";
import { renderWithI18n } from "../test/i18n";
import type { DocumentViewSource } from "./document-view-source";
import { DocumentsPage } from "./documents-page";

const api = vi.hoisted(() => ({
  getMe: vi.fn().mockResolvedValue({ id: "owner" }),
  getIssue: vi.fn().mockResolvedValue({ id: "doc", kind: "doc", description: "Private body" }),
  listDocuments: vi.fn().mockResolvedValue([]),
  moveDocument: vi.fn(),
  listPins: vi.fn().mockResolvedValue([]),
  listIssueStatuses: vi.fn().mockResolvedValue([]),
  listTimeline: vi.fn().mockResolvedValue([]),
  listMembers: vi.fn().mockResolvedValue([
    { user_id: "reader", name: "Reader", email: "reader@test.local" },
  ]),
  listProjects: vi.fn().mockResolvedValue([]),
  getDocumentAccess: vi.fn(),
  updateDocumentAccess: vi.fn(),
}));
vi.mock("@multica/core/api", async original => {
  const { ApiError, errorCode } = await original<typeof import("@multica/core/api")>();
  return { api, ApiError, errorCode };
});
vi.mock("@multica/core/auth", () => {
  const state = { user: { id: "owner" } };
  return { useAuthStore: Object.assign(
    (select: (value: typeof state) => unknown) => select(state),
    { getState: () => state },
  ) };
});
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws" }));
vi.mock("@multica/ui/lib/clipboard", () => ({ copyText: vi.fn() }));
vi.mock("@multica/core/paths", async original => {
  const { paths } = await original<typeof import("@multica/core/paths")>();
  return {
    useCurrentWorkspace: () => ({ id: "ws" }),
    useWorkspacePaths: () => paths.workspace("ws"),
  };
});
vi.mock("@multica/core/workspace/hooks", () => ({ useActorName: () => ({ getActorName: () => "Owner" }) }));
vi.mock("../navigation", () => ({
  useNavigation: () => ({
    push: vi.fn(),
    getShareableUrl: (path: string) => `https://example.test${path}`,
  }),
  AppLink: () => null,
}));
vi.mock("../cortex", () => ({ DocumentNavigator: () => null }));
vi.mock("./document-breadcrumb", () => ({ DocumentBreadcrumb: () => null }));
vi.mock("./document-export", () => ({ DocumentExport: () => null }));
vi.mock("./document-rail", () => ({ DocumentRail: () => null }));
vi.mock("../issues/components/issue-detail", () => ({
  IssueDetailSkeleton: () => null,
  IssueDetail: ({ documentSource }: { documentSource?: DocumentViewSource }) => (
    <article aria-label={documentSource?.readOnly ? "Read only" : "Editable"}>{documentSource?.body}</article>
  ),
}));

it.each([
  { failure: new TypeError("Network unavailable"), role: "owner" },
  { failure: new ApiError("document not found", 404, "Not Found"), role: "reader" },
])("hides stale sharing after a conflict and a failed access refresh, then recovers as $role", async ({ failure, role }) => {
  const initial = {
    owner_id: "owner", scope: "private", scope_role: "view", project_id: null,
    revision: 3, can_edit: true, can_manage: true, collaborators: [],
  };
  const latest = role === "owner"
    ? { ...initial, revision: 4, collaborators: [{ user_id: "reader", role: "edit" }] }
    : { ...initial, revision: 4, owner_id: "other", can_edit: false, can_manage: false };
  api.getDocumentAccess.mockReset()
    .mockResolvedValueOnce(initial)
    .mockRejectedValueOnce(failure)
    .mockResolvedValue(latest);
  api.updateDocumentAccess.mockReset().mockRejectedValueOnce(
    new ApiError("sharing settings changed; reload before saving", 409, "Conflict", { code: "document_sharing_conflict" }),
  );
  const client = createQueryClient();
  const { queryKey } = documentAccessOptions("ws", "doc");
  const view = renderWithI18n(
    <QueryClientProvider client={client}><DocumentsPage documentId="doc" /></QueryClientProvider>,
  );
  try {
    const share = { name: "Share", expanded: false };
    const save = { name: "Save sharing" };
    fireEvent.click(await screen.findByRole("button", share));
    fireEvent.click(await screen.findByRole("button", { name: /reader@test.local/ }));
    expect(screen.getByRole("combobox", { name: "Permission" })).toHaveTextContent("Can read");
    fireEvent.click(screen.getByRole("button", save));

    await waitFor(() => expect(client.getQueryState(queryKey)?.error).toBe(failure));
    expect(client.getQueryData(queryKey)).toEqual(initial);
    await waitFor(() => expect(screen.queryByRole("dialog", { hidden: true })).toBeNull());
    expect(screen.getByRole("alert")).toHaveTextContent(/document is unavailable/i);
    expect(screen.queryByRole("button", share)).toBeNull();
    expect(screen.queryByText("Private body")).toBeNull();
    expect(api.getDocumentAccess).toHaveBeenCalledTimes(2);
    expect(api.updateDocumentAccess).toHaveBeenCalledWith("doc", expect.objectContaining({
      expected_revision: 3, collaborators: [{ user_id: "reader", role: "view" }],
    }), "ws");

    // A fresh grant alone must not unlock the previous actor's document.
    const identity = Promise.withResolvers<{ id: string }>();
    api.getMe.mockClear().mockReturnValueOnce(identity.promise);
    await act(async () => {
      await client.refetchQueries({ queryKey, exact: true, type: "active" });
    });
    await waitFor(() => expect(api.getMe).toHaveBeenCalled());
    expect(client.getQueryData(queryKey)).toEqual(latest);
    expect(screen.queryByRole("article", { hidden: true })).toBeNull();
    expect(screen.queryByText("Private body")).toBeNull();
    expect(screen.queryByRole("button", { name: "Share", hidden: true })).toBeNull();
    expect(screen.queryByRole("dialog", { hidden: true })).toBeNull();
    expect(api.updateDocumentAccess).toHaveBeenCalledTimes(1);

    await act(async () => { identity.resolve({ id: "owner" }); });
    const surface = await screen.findByRole("article", { name: role === "owner" ? "Editable" : "Read only" });
    expect(surface).toHaveTextContent("Private body");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(api.getDocumentAccess).toHaveBeenCalledTimes(3);
    expect(api.updateDocumentAccess).toHaveBeenCalledTimes(1);
    if (role === "reader") {
      expect(screen.queryByRole("button", share)).toBeNull();
      return;
    }
    fireEvent.click(screen.getByRole("button", share));
    expect(await screen.findByRole("combobox", { name: "Permission" })).toHaveTextContent("Can edit");
    expect(api.updateDocumentAccess).toHaveBeenCalledTimes(1);
    const saved = { ...latest, revision: 5 };
    api.getDocumentAccess.mockResolvedValue(saved);
    api.updateDocumentAccess.mockResolvedValueOnce(saved);
    fireEvent.click(screen.getByRole("button", save));
    await waitFor(() => expect(api.updateDocumentAccess).toHaveBeenCalledTimes(2));
    expect(api.updateDocumentAccess).toHaveBeenLastCalledWith("doc", expect.objectContaining({
      expected_revision: 4, collaborators: latest.collaborators,
    }), "ws");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(client.getQueryData(queryKey)).toEqual(saved);
  } finally {
    view.unmount();
    client.clear();
  }
});

it.each(["owner", "reader"])("distinguishes the document link action from sharing for the %s", async (role) => {
  const owner = role === "owner";
  api.getDocumentAccess.mockReset().mockResolvedValue({
    owner_id: owner ? "owner" : "other", scope: "workspace", scope_role: "view", project_id: null,
    revision: 3, can_edit: owner, can_manage: owner, collaborators: [],
  });
  api.updateDocumentAccess.mockReset();
  vi.mocked(copyText).mockReset().mockResolvedValue(true);
  const client = createQueryClient();
  const view = renderWithI18n(
    <QueryClientProvider client={client}><DocumentsPage documentId="doc" /></QueryClientProvider>,
  );
  try {
    await screen.findByRole("article", { name: owner ? "Editable" : "Read only" });
    const copy = screen.getByRole("button", { name: "Copy link" });
    expect(copy).toHaveTextContent("Copy link");
    fireEvent.click(copy);
    expect(copyText).toHaveBeenCalledWith("https://example.test/ws/documents/doc");
    expect(screen.queryByRole("dialog")).toBeNull();
    if (owner) {
      const share = screen.getByRole("button", { name: "Share" });
      expect(share).toHaveTextContent("Share");
      fireEvent.click(share);
      expect(await screen.findByRole("dialog", { name: "Share document" })).toBeVisible();
    } else {
      expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
    }
    expect(copyText).toHaveBeenCalledTimes(1);
    expect(api.getDocumentAccess).toHaveBeenCalledTimes(1);
    expect(api.updateDocumentAccess).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    client.clear();
  }
});

it("disables copying until document details arrive and requires a fresh click", async () => {
  const doc = { id: "doc", kind: "doc", description: "Private body" };
  const details = Promise.withResolvers<typeof doc>();
  api.getIssue.mockClear().mockReturnValueOnce(details.promise);
  api.getDocumentAccess.mockReset().mockResolvedValue({
    owner_id: "owner", scope: "private", scope_role: "view", project_id: null,
    revision: 3, can_edit: true, can_manage: true, collaborators: [],
  });
  api.updateDocumentAccess.mockReset();
  vi.mocked(copyText).mockReset().mockResolvedValue(true);
  const client = createQueryClient();
  const view = renderWithI18n(
    <QueryClientProvider client={client}><DocumentsPage documentId="doc" /></QueryClientProvider>,
  );
  try {
    await screen.findByRole("button", { name: "Share" });
    expect(api.getIssue).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("article")).toBeNull();
    const copy = screen.getByRole("button", { name: "Copy link" });
    expect(copy).toBeDisabled();
    fireEvent.click(copy);
    expect(copyText).not.toHaveBeenCalled();

    details.resolve(doc);
    expect(await screen.findByRole("article")).toHaveTextContent(doc.description);
    const ready = screen.getByRole("button", { name: "Copy link" });
    expect(ready).toBeEnabled();
    expect(copyText).not.toHaveBeenCalled();
    fireEvent.click(ready);
    expect(copyText).toHaveBeenCalledTimes(1);
    expect(copyText).toHaveBeenCalledWith("https://example.test/ws/documents/doc");
    expect(api.getDocumentAccess).toHaveBeenCalledTimes(1);
    expect(api.updateDocumentAccess).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    client.clear();
  }
});

it("reports a document link copy failure and lets the owner retry explicitly", async () => {
  api.getDocumentAccess.mockReset().mockResolvedValue({
    owner_id: "owner", scope: "private", scope_role: "view", project_id: null,
    revision: 3, can_edit: true, can_manage: true, collaborators: [],
  });
  api.updateDocumentAccess.mockReset();
  vi.mocked(copyText).mockReset().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const client = createQueryClient();
  const view = renderWithI18n(
    <QueryClientProvider client={client}><DocumentsPage documentId="doc" /></QueryClientProvider>,
  );
  const failure = vi.spyOn(toast, "error").mockReturnValue("error");
  const success = vi.spyOn(toast, "success").mockReturnValue("success");
  try {
    await screen.findByRole("article", { name: "Editable" });
    const copy = screen.getByRole("button", { name: "Copy link" });
    const url = "https://example.test/ws/documents/doc";
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => { fireEvent.click(copy); });
    expect(failure).toHaveBeenCalledExactlyOnceWith("Failed to copy link");
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(success).not.toHaveBeenCalled();
    expect(copyText).toHaveBeenCalledExactlyOnceWith(url);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(copy).toBeEnabled();

    await act(async () => { fireEvent.click(copy); });
    expect(copyText).toHaveBeenCalledTimes(2);
    expect(copyText).toHaveBeenNthCalledWith(2, url);
    expect(success).toHaveBeenCalledExactlyOnceWith("Link copied");
    expect(failure).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.getDocumentAccess).toHaveBeenCalledTimes(1);
    expect(api.updateDocumentAccess).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    failure.mockRestore();
    success.mockRestore();
    view.unmount();
    client.clear();
  }
});

it.each([
  { role: "owner", preceding: 0, position: null },
  { role: "owner", preceding: 1, position: 1023 },
  { role: "owner", preceding: 2, position: 1536 },
  { role: "editor", preceding: 1, position: null },
])("document move up for $role with $preceding preceding siblings", async ({ role, preceding, position }) => {
  const owner = role === "owner";
  const parent = preceding === 2 ? "parent" : null;
  const doc = {
    id: "doc", kind: "doc", parent_issue_id: parent, project_id: "project",
    position: 4096, description: "Document body",
  };
  const siblings = [
    { ...doc, id: "first", position: 1024 },
    { ...doc, id: "second", position: 2048 },
  ];
  api.getIssue.mockResolvedValueOnce(doc);
  api.listDocuments.mockResolvedValueOnce([
    ...siblings.slice(0, preceding),
    { ...doc, id: "other-project", project_id: "other", position: 2500 },
    { ...doc, id: "child", parent_issue_id: "other-parent", position: 3000 },
    doc,
  ]);
  api.getDocumentAccess.mockReset().mockResolvedValue({
    owner_id: owner ? "owner" : "other", scope: "workspace", scope_role: "edit",
    project_id: null, revision: 3, can_edit: true, can_manage: owner, collaborators: [],
  });
  api.moveDocument.mockReset().mockResolvedValue(doc);
  const client = createQueryClient();
  const view = renderWithI18n(
    <QueryClientProvider client={client}><DocumentsPage documentId="doc" /></QueryClientProvider>,
  );
  try {
    await screen.findByRole("article", { name: "Editable" });
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    const move = await screen.findByRole("menuitem", { name: "Move up" });
    expect(api.moveDocument).not.toHaveBeenCalled();
    if (position === null) {
      expect(move).toHaveAttribute("aria-disabled", "true");
      await act(async () => { fireEvent.click(move); });
      expect(api.moveDocument).not.toHaveBeenCalled();
    } else {
      expect(move).not.toHaveAttribute("aria-disabled", "true");
      fireEvent.click(move);
      await waitFor(() => expect(api.moveDocument).toHaveBeenCalledExactlyOnceWith(
        "doc", parent, position, preceding === 1 ? "first" : "second",
      ));
    }
  } finally {
    view.unmount();
    client.clear();
  }
});
