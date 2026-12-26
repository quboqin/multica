import userEvent from "@testing-library/user-event";
import { ApiError } from "@multica/core/api";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createQueryClient } from "@multica/core/query-client";
import { memberListOptions } from "@multica/core/workspace/queries";
import { issueDetailOptions } from "@multica/core/issues/queries";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { renderWithI18n } from "../test/i18n";
import { DocumentSharing, ResourceSharing } from "./document-sharing";
import {
  DocumentVersionList,
  DocumentVersionPreview,
  useDocumentHistory,
} from "./document-history";
import type { Issue } from "@multica/core/types";
import { documentAccessOptions } from "@multica/core/documents";
import { DocumentDraftRepository } from "@multica/core/documents/drafts";
import { defaultStorage } from "@multica/core/platform";

const api = vi.hoisted(() => ({
  getDocumentAccess: vi.fn(),
  updateDocumentAccess: vi.fn(),
  updateCollectionAccess: vi.fn(),
  listMembers: vi.fn(),
  listProjects: vi.fn(),
  listIssueAttachments: vi.fn().mockResolvedValue([]),
  getIssue: vi.fn(),
  listDocumentVersions: vi.fn(),
  getDocumentVersion: vi.fn(),
  restoreDocumentVersion: vi.fn(),
}));
vi.mock("@multica/core/api", async original => {
  const { ApiError, errorCode } = await original<typeof import("@multica/core/api")>();
  return { api, ApiError, errorCode };
});
vi.mock("@multica/core/auth", () => {
  const state = { user: { id: "owner" } };
  return { useAuthStore: Object.assign((selector: (value: typeof state) => unknown) => selector(state), { getState: () => state }) };
});
vi.mock("@multica/core/workspace/hooks", () => ({
  useActorName: () => ({ getActorName: () => "Owner" }),
}));
vi.mock("../editor/readonly-content", () => ({
  ReadonlyContent: ({ content }: { content: string }) => <div>{content}</div>,
}));
afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  api.listMembers.mockResolvedValue([
    { user_id: "owner", name: "Owner", email: "owner@test.local" },
    { user_id: "reader", name: "Reader", email: "reader@test.local" },
  ]);
  api.listProjects.mockResolvedValue({ projects: [], total: 0 });
});
function mount(
  child: React.ReactNode,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  const wrap = (node: React.ReactNode) => (
    <QueryClientProvider client={client}>{node}</QueryClientProvider>
  );
  const result = renderWithI18n(wrap(child));
  return {
    ...result, client,
    rerender: (node: React.ReactNode) => result.rerender(wrap(node)),
  };
}
it("adds a reader and keeps the sharing dialog and choices on failure", async () => {
  api.updateDocumentAccess.mockRejectedValue(
    new Error("Sharing changed; reload"),
  );
  mount(
    <DocumentSharing
      id="doc"
      wsId="ws"
      access={{
        owner_id: "owner",
        scope: "private",
        scope_role: "view",
        project_id: null,
        revision: 3,
        can_edit: true,
        can_manage: true,
        collaborators: [],
      }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Share" }));
  fireEvent.click(
    await screen.findByRole("button", { name: /reader@test.local/ }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Save sharing" }));
  await screen.findByRole("alert");
  expect(api.updateDocumentAccess).toHaveBeenCalledWith(
    "doc",
    expect.objectContaining({
      collaborators: [{ user_id: "reader", role: "view" }],
      expected_revision: 3,
    }),
    "ws",
  );
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect(screen.getByText("Reader")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Save sharing" })).toBeEnabled();
});
it("does not adopt a background sharing revision while editing the form", async () => {
  api.updateDocumentAccess.mockRejectedValue(
    new Error("Sharing changed; reload"),
  );
  const sharing = (revision: number) => (
    <DocumentSharing
      id="doc"
      wsId="ws"
      access={{
        owner_id: "owner",
        scope: "private",
        scope_role: "view",
        project_id: null,
        revision,
        can_edit: true,
        can_manage: true,
        collaborators: [],
      }}
    />
  );
  const { rerender } = mount(sharing(3));
  fireEvent.click(screen.getByRole("button", { name: "Share" }));
  fireEvent.click(
    await screen.findByRole("button", { name: /reader@test.local/ }),
  );
  rerender(sharing(4));
  fireEvent.click(screen.getByRole("button", { name: "Save sharing" }));
  await screen.findByRole("alert");
  expect(api.updateDocumentAccess).toHaveBeenCalledWith(
    "doc",
    expect.objectContaining({
      expected_revision: 3,
      collaborators: [{ user_id: "reader", role: "view" }],
    }),
    "ws",
  );
});
function SharingWithAccess() {
  const { data: access } = useQuery(documentAccessOptions("ws", "doc"));
  return access?.can_manage ? <DocumentSharing id="doc" wsId="ws" access={access} /> : null;
}

it("explains the document collaborator limit and keeps selections through a rejected save", { timeout: 20_000 }, async () => {
  const members = Array.from({ length: 200 }, (_, index) => ({
    user_id: `01950000-0000-7000-8000-${String(index + 1).padStart(12, "0")}`,
    name: `Member ${index + 1}`,
    email: `member${index + 1}@example.test`,
  }));
  const extra = {
    user_id: "01950000-0000-7000-8000-000000000201",
    name: "Member 201",
    email: "member201@example.test",
  };
  const collaborators = members.map(({ user_id }, index) => ({
    user_id, role: index === 0 ? "edit" : "view",
  }));
  const access = {
    owner_id: "owner", scope: "private", scope_role: "view", project_id: null,
    revision: 3, can_edit: true, can_manage: true, collaborators,
  };
  api.listMembers.mockResolvedValue([
    { user_id: "owner", name: "Owner", email: "owner@example.test" }, ...members, extra,
  ]);
  api.getDocumentAccess.mockResolvedValueOnce(access).mockResolvedValue({ ...access, revision: 4 });
  const rejection = new ApiError("invalid sharing settings", 400, "Bad Request");
  api.updateDocumentAccess.mockRejectedValueOnce(rejection).mockResolvedValueOnce({ ...access, revision: 4 });
  mount(<SharingWithAccess />, createQueryClient());
  fireEvent.click(await screen.findByText("Share"));
  const candidate = await screen.findByText("member201@example.test", {}, { timeout: 5000 });
  const save = screen.getByText("Save sharing");
  const atLimit = "You’ve reached the limit of 200 collaborators.";
  const overLimit = "201 collaborators selected. Reduce the list to 200 or fewer to save.";
  expect(screen.getByText(atLimit)).toBeVisible();
  expect(save).toBeEnabled();
  fireEvent.click(candidate);
  expect(screen.getByText(overLimit)).toBeVisible();
  expect(screen.queryByText(atLimit)).toBeNull();
  expect(api.updateDocumentAccess).not.toHaveBeenCalled();

  fireEvent.click(save);
  await screen.findByText("invalid sharing settings", {}, { timeout: 5000 });
  const input = {
    scope: "private", scope_role: "view", project_id: null, expected_revision: 3, collaborators,
  };
  expect(api.updateDocumentAccess).toHaveBeenCalledTimes(1);
  const overLimitInput = {
    ...input, collaborators: [...collaborators, { user_id: extra.user_id, role: "view" }],
  };
  expect(new TextEncoder().encode(JSON.stringify(overLimitInput)).length).toBeLessThan(65_536);
  expect(api.updateDocumentAccess).toHaveBeenCalledWith("doc", overLimitInput, "ws");
  expect(screen.getByText(overLimit)).toBeVisible();
  const lastRow = screen.getByText("Member 201").parentElement!.parentElement!;
  fireEvent.click(within(lastRow).getByRole("button", { name: "Remove" }));
  expect(screen.getByText(atLimit)).toBeVisible();
  expect(screen.queryByText(overLimit)).toBeNull();
  expect(api.updateDocumentAccess).toHaveBeenCalledTimes(1);
  fireEvent.click(save);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 5000 });
  expect(api.updateDocumentAccess).toHaveBeenCalledTimes(2);
  expect(api.updateDocumentAccess).toHaveBeenLastCalledWith("doc", input, "ws");
  expect(api.updateCollectionAccess).not.toHaveBeenCalled();
});

it.each([
  { workspace: "edit", individual: "view", workspaceLabel: "Can edit", individualLabel: "Can read" },
  { workspace: "view", individual: "edit", workspaceLabel: "Can read", individualLabel: "Can edit" },
])("keeps workspace and individual permissions separate across saves ($workspace / $individual)", async ({
  workspace, individual, workspaceLabel, individualLabel,
}) => {
  const user = userEvent.setup();
  const initial = {
    owner_id: "owner", scope: "private", scope_role: "view", project_id: null,
    revision: 3, can_edit: true, can_manage: true, collaborators: [],
  };
  const collaborators = [{ user_id: "reader", role: individual }];
  const shared = { ...initial, scope: "workspace", scope_role: workspace, collaborators, revision: 4 };
  const restricted = { ...shared, scope: "private", revision: 5 };
  api.getDocumentAccess.mockResolvedValueOnce(initial).mockResolvedValueOnce(shared).mockResolvedValue(restricted);
  api.updateDocumentAccess.mockResolvedValueOnce(shared).mockResolvedValueOnce(restricted);
  mount(<SharingWithAccess />, createQueryClient());

  const open = async () => user.click(await screen.findByRole("button", { name: "Share" }));
  const scope = () => screen.getByRole("combobox", { name: "Share with" });
  const permissionIn = (element: HTMLElement) =>
    within(element.closest("section")!).getByRole("combobox", { name: "Permission" });
  const personalRole = () => permissionIn(screen.getByText("Reader"));
  const workspaceRole = () => permissionIn(scope());
  const guidance = /Permissions add up: a collaborator with edit access keeps it/;
  const checkWorkspace = () => {
    expect(scope()).toHaveTextContent("Workspace");
    expect(workspaceRole()).toHaveTextContent(workspaceLabel);
    expect(personalRole()).toHaveTextContent(individualLabel);
    expect(screen.getByText(guidance)).toBeVisible();
  };
  const save = async () => {
    await user.click(screen.getByRole("button", { name: "Save sharing" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  };

  await open();
  await user.click(await screen.findByRole("button", { name: /reader@test.local/ }));
  await user.click(scope());
  await user.click(await screen.findByRole("option", { name: "Workspace" }));
  await user.click(workspace === "edit" ? workspaceRole() : personalRole());
  await user.click(await screen.findByRole("option", { name: "Can edit" }));
  checkWorkspace();
  expect(api.updateDocumentAccess).not.toHaveBeenCalled();
  await save();
  expect(api.updateDocumentAccess).toHaveBeenCalledWith("doc", {
    scope: "workspace", scope_role: workspace, project_id: null, collaborators, expected_revision: 3,
  }, "ws");

  await open();
  checkWorkspace();
  await user.click(scope());
  await user.click(await screen.findByRole("option", { name: "Collaborators only" }));
  expect(screen.queryByText(guidance)).toBeNull();
  expect(personalRole()).toHaveTextContent(individualLabel);
  expect(api.updateDocumentAccess).toHaveBeenCalledTimes(1);
  await save();
  expect(api.updateDocumentAccess).toHaveBeenLastCalledWith("doc", {
    scope: "private", scope_role: workspace, project_id: null, collaborators, expected_revision: 4,
  }, "ws");

  await open();
  expect(scope()).toHaveTextContent("Collaborators only");
  expect(screen.getAllByRole("combobox", { name: "Permission" })).toHaveLength(1);
  expect(personalRole()).toHaveTextContent(individualLabel);
  expect(screen.queryByText(guidance)).toBeNull();
  expect(api.getDocumentAccess).toHaveBeenCalledTimes(3);
  expect(api.updateDocumentAccess).toHaveBeenCalledTimes(2);
  expect(api.updateCollectionAccess).not.toHaveBeenCalled();
});

it.each(["edit", "remove"])("distinguishes same-name collaborators after reopening to %s one", async (action) => {
  const user = userEvent.setup();
  const first = { user_id: "first", role: "view" };
  const second = { user_id: "second", role: "view" };
  const initial = {
    owner_id: "owner", scope: "private", scope_role: "view", project_id: null,
    revision: 3, can_edit: true, can_manage: true, collaborators: [],
  };
  const saved = { ...initial, revision: 4, collaborators: [first, second] };
  api.listMembers.mockResolvedValue([
    { user_id: "owner", name: "Owner", email: "owner@example.test" },
    { user_id: "first", name: "Alex Lee", email: "alex.one@example.test" },
    { user_id: "second", name: "Alex Lee", email: "alex.two@example.test" },
  ]);
  api.getDocumentAccess.mockResolvedValueOnce(initial).mockResolvedValue(saved);
  api.updateDocumentAccess.mockResolvedValueOnce(saved).mockRejectedValue(new Error("Test rejection"));
  mount(<SharingWithAccess />, createQueryClient());

  const open = async () => user.click(await screen.findByRole("button", { name: "Share" }));
  const save = () => user.click(screen.getByRole("button", { name: "Save sharing" }));
  await open();
  await user.click(await screen.findByRole("button", { name: /^Alex Lee.*alex\.one@example\.test$/ }));
  await user.click(screen.getByRole("button", { name: /^Alex Lee.*alex\.two@example\.test$/ }));
  expect(screen.getByText("alex.one@example.test")).toBeVisible();
  expect(screen.getByText("alex.two@example.test")).toBeVisible();
  expect(api.updateDocumentAccess).not.toHaveBeenCalled();
  await save();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(api.updateDocumentAccess).toHaveBeenCalledWith(
    "doc", expect.objectContaining({ collaborators: [first, second], expected_revision: 3 }), "ws",
  );

  await open();
  expect(await screen.findAllByText("Alex Lee")).toHaveLength(2);
  for (const email of ["alex.one@example.test", "alex.two@example.test"]) {
    expect(screen.getByText(email)).toBeVisible();
    expect(screen.getByRole("combobox", { name: `Permission · Alex Lee (${email})` })).toHaveTextContent("Can read");
    expect(screen.getByRole("button", { name: `Remove · Alex Lee (${email})` })).toBeEnabled();
  }
  if (action === "edit") {
    await user.click(screen.getByRole("combobox", { name: /alex\.two@/ }));
    await user.click(await screen.findByRole("option", { name: "Can edit" }));
    await waitFor(() => expect(screen.getByRole("combobox", { name: /alex\.two@/ })).toHaveTextContent("Can edit"));
  } else {
    await user.click(screen.getByRole("button", { name: /Remove.*alex\.two@/ }));
    expect(screen.getByRole("button", { name: /^Alex Lee.*alex\.two@example\.test$/ })).toBeVisible();
  }
  expect(screen.getByRole("combobox", { name: /alex\.one@/ })).toHaveTextContent("Can read");
  expect(api.updateDocumentAccess).toHaveBeenCalledTimes(1);
  await save();
  await screen.findByText("Test rejection");
  expect(api.updateDocumentAccess).toHaveBeenCalledTimes(2);
  expect(api.updateDocumentAccess).toHaveBeenLastCalledWith(
    "doc", {
      scope: "private", scope_role: "view", project_id: null, expected_revision: 4,
      collaborators: action === "edit" ? [first, { ...second, role: "edit" }] : [first],
    }, "ws",
  );
  expect(api.listMembers).toHaveBeenCalledTimes(1);
  expect(api.getDocumentAccess).toHaveBeenCalledTimes(2);
  expect(api.updateCollectionAccess).not.toHaveBeenCalled();
});

it.each(["keep", "switch"])("identifies same-title projects when choosing to %s the document audience", async (action) => {
  const user = userEvent.setup();
  const original = "01950000-0000-7000-8000-000000000031";
  const other = "01950000-0000-7000-8000-000000000032";
  const projects = [other, original].map((id) => ({
    id, workspace_id: "ws", title: "Design", visibility: "workspace",
    description: null, icon: null, status: "planned", priority: "none",
    lead_type: null, lead_id: null,
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
  }));
  api.listProjects.mockResolvedValue({ projects, total: projects.length });
  api.getDocumentAccess.mockResolvedValue({
    owner_id: "owner", scope: "project", scope_role: "edit", project_id: original,
    revision: 3, can_manage: true, can_edit: true, collaborators: [],
  });
  api.updateDocumentAccess.mockRejectedValueOnce(new Error("Test rejection"));
  mount(<SharingWithAccess />, createQueryClient());
  await user.click(await screen.findByRole("button", { name: "Share" }));
  const project = screen.getByRole("combobox", { name: "Select project" });
  await waitFor(() => expect(project).toHaveTextContent("Design"));
  expect.soft(project).toHaveTextContent(original);
  await user.click(project);
  const options = await screen.findAllByRole("option");
  expect(options).toHaveLength(2);
  expect(options[0]).toHaveAccessibleName(new RegExp(`Design.*${other}`));
  expect(options[1]).toHaveAccessibleName(new RegExp(`Design.*${original}`));
  expect(options[1]).toHaveAttribute("aria-selected", "true");
  const chosen = action === "switch" ? other : original;
  await user.click(await screen.findByRole("option", { name: new RegExp(chosen) }));
  expect(project).toHaveTextContent(chosen);
  expect(screen.getByRole("combobox", { name: "Permission" })).toHaveTextContent("Can edit");
  expect(api.updateDocumentAccess).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Save sharing" }));
  await screen.findByText("Test rejection");
  expect(api.updateDocumentAccess).toHaveBeenCalledTimes(1);
  expect(api.updateDocumentAccess).toHaveBeenCalledWith("doc", {
    scope: "project", project_id: chosen, scope_role: "edit", expected_revision: 3, collaborators: [],
  }, "ws");
  expect(project).toHaveTextContent(chosen);
  expect(api.listProjects).toHaveBeenCalledTimes(1);
  expect(api.getDocumentAccess).toHaveBeenCalledTimes(1);
  expect(api.updateCollectionAccess).not.toHaveBeenCalled();
});

it.each(["unchanged", "replacement", "private"])("handles an unlisted sharing project with %s selection", async (mode) => {
  const user = userEvent.setup();
  const original = "01950000-0000-7000-8000-000000000011";
  const alternative = "01950000-0000-7000-8000-000000000012";
  api.getDocumentAccess.mockResolvedValue({
    owner_id: "owner", scope: "project", scope_role: "edit", project_id: original,
    revision: 3, can_edit: true, can_manage: true, collaborators: [],
  });
  api.listProjects.mockResolvedValue({
    projects: [{ id: alternative, title: "Design" }], total: 1, has_more: false,
  });
  const { client } = mount(<SharingWithAccess />, createQueryClient());
  await user.click(await screen.findByRole("button", { name: "Share" }));
  const scope = screen.getByRole("combobox", { name: "Share with" });
  const project = screen.getByRole("combobox", { name: "Select project" });
  await waitFor(() => expect(project).toBeEnabled());
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(scope).toHaveTextContent("Project");
  expect(screen.getByRole("combobox", { name: "Permission" })).toHaveTextContent("Can edit");
  expect(project).toHaveTextContent("Selected project not listed");
  expect(screen.getByTitle(original)).toHaveTextContent("Selected project not listed");
  if (mode === "replacement") {
    await user.click(project);
    await user.click(await screen.findByRole("option", { name: "Design" }));
    expect(project).toHaveTextContent("Design");
    expect(screen.queryByTitle(original)).toBeNull();
  } else if (mode === "private") {
    await user.click(scope);
    await user.click(await screen.findByRole("option", { name: "Collaborators only" }));
    expect(scope).toHaveTextContent("Collaborators only");
    expect(screen.queryByRole("combobox", { name: "Select project" })).toBeNull();
  }
  expect(api.listProjects).toHaveBeenCalledTimes(1);
  expect(api.getDocumentAccess).toHaveBeenCalledTimes(1);
  expect(api.updateDocumentAccess).not.toHaveBeenCalled();
  api.updateDocumentAccess.mockRejectedValueOnce(new Error("Test rejection"));
  await user.click(screen.getByRole("button", { name: "Save sharing" }));
  await screen.findByText("Test rejection");
  expect(api.updateDocumentAccess).toHaveBeenCalledTimes(1);
  expect(api.updateDocumentAccess).toHaveBeenCalledWith("doc", {
    scope: mode === "private" ? "private" : "project",
    project_id: { private: null, replacement: alternative, unchanged: original }[mode],
    scope_role: "edit", expected_revision: 3, collaborators: [],
  }, "ws");
  expect(api.updateCollectionAccess).not.toHaveBeenCalled();
});

it.each(["existing", "new"])("recovers a failed document project lookup with %s project scope", async (mode) => {
  const user = userEvent.setup();
  const existing = mode === "existing";
  const projectId = "01950000-0000-7000-8000-000000000012";
  const access = {
    owner_id: "owner", scope: existing ? "project" : "private", scope_role: "view",
    project_id: existing ? projectId : null, revision: 3, can_edit: true, can_manage: true,
    collaborators: [],
  };
  const result = { projects: [{ id: projectId, title: "Design" }], total: 1 };
  const first = Promise.withResolvers<never>();
  api.getDocumentAccess.mockResolvedValue(access);
  api.listProjects.mockReturnValueOnce(first.promise)
    .mockRejectedValueOnce(new Error("Unavailable"))
    .mockResolvedValue(result);
  const { client } = mount(<SharingWithAccess />, createQueryClient());
  await user.click(await screen.findByRole("button", { name: "Share" }));
  const scope = screen.getByRole("combobox", { name: "Share with" });
  if (!existing) {
    await user.click(scope);
    await user.click(await screen.findByRole("option", { name: "Project" }));
  }
  const save = screen.getByRole("button", { name: "Save sharing" });
  const project = () => screen.getByRole("combobox", { name: "Select project" });
  expect(api.listProjects).toHaveBeenCalledTimes(1);
  expect.soft(screen.queryByRole("status")).toHaveTextContent("Loading…");
  first.reject(new Error("Offline"));
  await waitFor(() => expect(client.isFetching()).toBe(0), { timeout: 3000 });
  expect(api.listProjects).toHaveBeenCalledTimes(2);
  expect(api.listProjects).toHaveBeenCalledWith({ include_archived: true });
  expect(screen.queryByRole("status")).toBeNull();
  expect.soft(project()).toBeDisabled();
  if (existing) expect(save).toBeEnabled();
  else expect(save).toBeDisabled();
  expect(screen.getByRole("alert")).toHaveTextContent("Could not load projects.");
  await user.click(screen.getByRole("combobox", { name: "Permission" }));
  await user.click(await screen.findByRole("option", { name: "Can edit" }));
  await user.click(screen.getByRole("button", { name: "Retry loading projects" }));
  await waitFor(() => expect(project()).toBeEnabled());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(scope).toHaveTextContent("Project");
  expect(screen.getByRole("combobox", { name: "Permission" })).toHaveTextContent("Can edit");
  if (!existing) {
    expect(save).toBeDisabled();
    await user.click(project());
    await user.click(await screen.findByRole("option", { name: "Design" }));
  }
  expect(project()).toHaveTextContent("Design");
  expect(api.listProjects).toHaveBeenCalledTimes(3);
  expect(api.getDocumentAccess).toHaveBeenCalledTimes(1);
  expect(api.updateDocumentAccess).not.toHaveBeenCalled();
  api.updateDocumentAccess.mockRejectedValueOnce(new Error("Test rejection"));
  await user.click(save);
  await screen.findByText("Test rejection");
  expect(api.updateDocumentAccess).toHaveBeenCalledTimes(1);
  expect(api.updateDocumentAccess).toHaveBeenCalledWith("doc", {
    scope: "project", project_id: projectId, scope_role: "edit", expected_revision: 3, collaborators: [],
  }, "ws");
  expect(api.updateCollectionAccess).not.toHaveBeenCalled();
});

it("reports an empty document project lookup without offering a network retry", async () => {
  const user = userEvent.setup();
  api.listProjects.mockResolvedValue({ projects: [], total: 0 });
  api.getDocumentAccess.mockResolvedValue({
    owner_id: "owner", scope: "private", scope_role: "view", project_id: null,
    revision: 3, can_edit: true, can_manage: true, collaborators: [],
  });
  mount(<SharingWithAccess />, createQueryClient());
  await user.click(await screen.findByRole("button", { name: "Share" }));
  await user.click(screen.getByRole("combobox", { name: "Share with" }));
  await user.click(await screen.findByRole("option", { name: "Project" }));
  expect(screen.getByRole("status")).toHaveTextContent("No projects available.");
  expect(screen.queryByRole("button", { name: "Retry loading projects" })).toBeNull();
  expect(screen.getByRole("button", { name: "Save sharing" })).toBeDisabled();
  expect(api.listProjects).toHaveBeenCalledTimes(1);
  expect(api.updateDocumentAccess).not.toHaveBeenCalled();
});

it.each(["cancel", "remove"])("identifies an unlisted collaborator after a member refresh before %s", async (action) => {
  const user = userEvent.setup();
  const editor = { user_id: "01950000-0000-7000-8000-000000000022", role: "edit" };
  const selected = { user_id: "01950000-0000-7000-8000-000000000023", role: "view" };
  const members = [
    { user_id: "owner", name: "Owner", email: "owner@example.test" },
    { user_id: editor.user_id, name: "Editor", email: "editor@example.test" },
  ];
  api.listMembers.mockResolvedValueOnce([
    ...members, { user_id: selected.user_id, name: "New reader", email: "new@example.test" },
  ]).mockResolvedValue(members);
  const access = {
    owner_id: "owner", scope: "private", scope_role: "view", project_id: null,
    revision: 3, can_edit: true, can_manage: true, collaborators: [editor],
  };
  const rejection = "collaborator must belong to this workspace";
  api.getDocumentAccess.mockResolvedValueOnce(access).mockResolvedValue({ ...access, revision: 4 });
  api.updateDocumentAccess.mockRejectedValueOnce(new ApiError(rejection, 400, "Bad Request"))
    .mockResolvedValue({ ...access, revision: 4 });
  const { client } = mount(<SharingWithAccess />, createQueryClient());
  await user.click(await screen.findByRole("button", { name: "Share" }));
  await user.click(await screen.findByRole("button", { name: /new@example\.test/ }));
  expect(screen.getByText("New reader")).toBeVisible();

  await act(async () => {
    await client.invalidateQueries({ queryKey: memberListOptions("ws").queryKey, exact: true });
  });
  expect(await screen.findByText(selected.user_id)).toBeVisible();
  const notice = "Not in the workspace member list";
  expect(screen.getByText(notice)).toBeVisible();
  expect(screen.queryByText("New reader")).toBeNull();
  expect(screen.queryByText("new@example.test")).toBeNull();
  expect(api.getDocumentAccess).toHaveBeenCalledTimes(1);
  expect(api.updateDocumentAccess).not.toHaveBeenCalled();
  const save = () => user.click(screen.getByRole("button", { name: "Save sharing" }));
  await save();
  expect(await screen.findByRole("alert")).toHaveTextContent(rejection);
  const settings = { scope: "private", scope_role: "view", project_id: null, expected_revision: 3 };
  expect(api.updateDocumentAccess).toHaveBeenCalledWith(
    "doc", { ...settings, collaborators: [editor, selected] }, "ws",
  );
  expect(screen.getByText(notice)).toBeVisible();
  expect(screen.getByRole("combobox", { name: "Permission" })).toHaveTextContent("Can edit");
  expect(screen.getByRole("combobox", { name: `Permission · ${notice} (${selected.user_id})` })).toHaveTextContent("Can read");
  expect(api.getDocumentAccess).toHaveBeenCalledTimes(1);
  expect(api.updateDocumentAccess).toHaveBeenCalledTimes(1);

  if (action === "cancel") {
    await user.click(screen.getByRole("button", { name: "Cancel" }));
  } else {
    await user.click(screen.getByRole("button", { name: `Remove · ${notice} (${selected.user_id})` }));
    expect(screen.queryByText(selected.user_id)).toBeNull();
    expect(screen.getByText("Editor")).toBeVisible();
    expect(api.updateDocumentAccess).toHaveBeenCalledTimes(1);
    await save();
    await waitFor(() => expect(api.updateDocumentAccess).toHaveBeenLastCalledWith(
      "doc", { ...settings, collaborators: [editor] }, "ws",
    ));
  }
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(api.listMembers).toHaveBeenCalledTimes(2);
  expect(api.updateDocumentAccess).toHaveBeenCalledTimes(action === "cancel" ? 1 : 2);
  expect(api.updateCollectionAccess).not.toHaveBeenCalled();
});

it("keeps document member lookup distinct from an empty search and retries in place", async () => {
  const user = userEvent.setup();
  api.getDocumentAccess.mockResolvedValue({
    owner_id: "owner", scope: "private", scope_role: "view", project_id: null,
    revision: 3, can_edit: true, can_manage: true,
    collaborators: [{ user_id: "known-id", role: "edit" }],
  });
  const first = Promise.withResolvers<never>();
  const members = [
    { user_id: "owner", name: "Owner", email: "owner@test.local" },
    { user_id: "known-id", name: "Known", email: "known@test.local" },
    { user_id: "reader", name: "Reader", email: "reader@test.local" },
  ];
  const recovery = Promise.withResolvers<typeof members>();
  api.listMembers.mockReturnValueOnce(first.promise)
    .mockRejectedValueOnce(new Error("Unavailable"))
    .mockReturnValueOnce(recovery.promise);
  const { client } = mount(<SharingWithAccess />, createQueryClient());
  await user.click(await screen.findByRole("button", { name: "Share" }));
  const search = screen.getByRole("textbox", { name: "Find a workspace member" });
  await user.type(search, "read");
  expect(api.listMembers).toHaveBeenCalledTimes(1);
  expect.soft(screen.queryByText("No matching members")).toBeNull();
  expect.soft(screen.queryByRole("status")).toHaveTextContent("Loading…");
  first.reject(new Error("Offline"));
  await waitFor(() => expect(client.isFetching()).toBe(0), { timeout: 3000 });
  expect(api.listMembers).toHaveBeenCalledTimes(2);
  expect(screen.getByText("known-id")).toBeVisible();
  const role = screen.getByRole("combobox", { name: "Permission" });
  expect(role).toHaveTextContent("Can edit");
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByText("No matching members")).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent("Could not load workspace members.");
  await user.click(role);
  await user.click(await screen.findByRole("option", { name: "Can read" }));
  await user.click(screen.getByRole("button", { name: "Retry member lookup" }));
  expect(screen.getByRole("status")).toHaveTextContent("Loading…");
  expect(screen.queryByRole("alert")).toBeNull();
  recovery.resolve(members);
  expect(await screen.findByText("Known")).toBeVisible();
  expect(screen.getByRole("combobox", { name: "Permission" })).toHaveTextContent("Can read");
  expect(search).toHaveValue("read");
  expect(screen.getByRole("button", { name: /reader@test.local/ })).toBeVisible();
  await user.type(search, "zzz");
  expect(screen.getByText("No matching members")).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(api.listMembers).toHaveBeenCalledTimes(3);
  expect(api.getDocumentAccess).toHaveBeenCalledTimes(1);
  expect(api.updateDocumentAccess).not.toHaveBeenCalled();
  expect(api.updateCollectionAccess).not.toHaveBeenCalled();
});

it.each(["success", "failure"])(
  "keeps document sharing choices aligned with the pending save until %s",
  async (outcome) => {
    const initial = {
      owner_id: "owner", scope: "project", scope_role: "view", project_id: "project",
      revision: 3, can_edit: true, can_manage: true, collaborators: [],
    };
    const collaborators = [{ user_id: "reader", role: "view" }];
    const saved = { ...initial, revision: 4, collaborators };
    const pending = Promise.withResolvers<typeof saved>();
    api.listProjects.mockResolvedValue({ projects: [{ id: "project", title: "Design" }] });
    api.listMembers.mockResolvedValue([
      { user_id: "owner", name: "Owner", email: "owner@test.local" },
      { user_id: "reader", name: "Reader", email: "reader@test.local" },
      { user_id: "writer", name: "Writer", email: "writer@test.local" },
    ]);
    api.getDocumentAccess.mockResolvedValueOnce(initial).mockResolvedValue(saved);
    api.updateDocumentAccess.mockReturnValueOnce(pending.promise);
    mount(<SharingWithAccess />, createQueryClient());
    const open = async () => {
      fireEvent.click(await screen.findByRole("button", { name: "Share" }));
    };
    await open();
    fireEvent.click(await screen.findByRole("button", { name: /reader@test.local/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save sharing" }));
    await waitFor(() => expect(api.updateDocumentAccess).toHaveBeenCalledWith("doc", {
      expected_revision: 3, scope: "project", scope_role: "view", project_id: "project", collaborators,
    }, "ws"));

    const remove = screen.getByRole("button", { name: "Remove" });
    const add = screen.getByRole("button", { name: /writer@test.local/ });
    const selectors = screen.getAllByRole("combobox");
    expect(selectors).toHaveLength(4);
    expect(screen.getByRole("combobox", { name: "Share with" })).toHaveTextContent("Project");
    expect(screen.getByRole("combobox", { name: "Select project" })).toHaveTextContent("Design");
    for (const role of screen.getAllByRole("combobox", { name: "Permission" })) {
      expect(role).toHaveTextContent("Can read");
    }
    for (const select of selectors) expect(select).toBeDisabled();
    expect(screen.getByRole("textbox")).toBeDisabled();
    expect(remove).toBeDisabled();
    expect(add).toBeDisabled();
    fireEvent.click(remove);
    fireEvent.click(add);
    expect(screen.queryByRole("button", { name: /reader@test.local/ })).toBeNull();
    expect(screen.getByRole("button", { name: /writer@test.local/ })).toBeVisible();
    expect(api.updateDocumentAccess).toHaveBeenCalledTimes(1);

    if (outcome === "success") {
      pending.resolve(saved);
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await open();
      expect(await screen.findByText("Reader")).toBeVisible();
      expect(screen.getByRole("combobox", { name: "Share with" })).toHaveTextContent("Project");
      expect(screen.getAllByRole("combobox", { name: "Permission" })[0]).toHaveTextContent("Can read");
      expect(screen.getByRole("button", { name: /writer@test.local/ })).toBeEnabled();
      expect(api.updateDocumentAccess).toHaveBeenCalledTimes(1);
    } else {
      pending.reject(new Error("Could not save"));
      expect(await screen.findByRole("alert")).toHaveTextContent("Could not save");
      expect(api.updateDocumentAccess).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Reader")).toBeVisible();
      expect(screen.getByRole("textbox")).toBeEnabled();
      for (const select of selectors) expect(select).toBeEnabled();
      fireEvent.click(remove);
      fireEvent.click(add);
      const revised = { ...saved, collaborators: [{ user_id: "writer", role: "view" }] };
      api.getDocumentAccess.mockResolvedValue(revised);
      api.updateDocumentAccess.mockResolvedValueOnce(revised);
      fireEvent.click(screen.getByRole("button", { name: "Save sharing" }));
      await waitFor(() => expect(api.updateDocumentAccess).toHaveBeenCalledTimes(2));
      expect(api.updateDocumentAccess).toHaveBeenLastCalledWith("doc", expect.objectContaining({
        expected_revision: 3, collaborators: revised.collaborators,
      }), "ws");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    }
    expect(api.updateCollectionAccess).not.toHaveBeenCalled();
  },
);

it.each([
  ["Escape", "success"],
  ["Close", "success"],
  ["Escape", "failure"],
  ["Close", "failure"],
])("keeps a reopened sharing form after %s and a late %s", async (dismiss, result) => {
  const user = userEvent.setup();
  const initial = {
    owner_id: "owner", scope: "private", scope_role: "view", project_id: null,
    revision: 3, can_edit: true, can_manage: true, collaborators: [],
  };
  const collaborators = [{ user_id: "reader", role: "view" }];
  const saved = { ...initial, revision: 4, collaborators };
  const pending = Promise.withResolvers<typeof saved>();
  api.listMembers.mockResolvedValue([
    { user_id: "reader", name: "Reader", email: "reader@test.local" },
    { user_id: "writer", name: "Writer", email: "writer@test.local" },
  ]);
  api.getDocumentAccess.mockResolvedValueOnce(initial).mockResolvedValue(saved);
  api.updateDocumentAccess.mockReturnValueOnce(pending.promise);
  const { client } = mount(<SharingWithAccess />, createQueryClient());
  const open = async () => user.click(await screen.findByRole("button", { name: "Share" }));
  await open();
  await user.click(await screen.findByRole("button", { name: /reader@test.local/ }));
  await user.click(screen.getByRole("button", { name: "Save sharing" }));
  await waitFor(() => expect(api.updateDocumentAccess).toHaveBeenCalledWith(
    "doc", expect.objectContaining({ expected_revision: 3, collaborators }), "ws",
  ));

  if (dismiss === "Escape") await user.keyboard("{Escape}");
  else await user.click(screen.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await open();
  await user.click(await screen.findByRole("button", { name: /writer@test.local/ }));
  expect(screen.getByRole("button", { name: "Remove" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: /writer@test.local/ })).toBeNull();

  await act(async () => {
    if (result === "success") pending.resolve(saved);
    else pending.reject(new Error("Previous request failed"));
  });
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(client.getQueryData(documentAccessOptions("ws", "doc").queryKey))
    .toEqual(result === "success" ? saved : initial);
  expect(screen.getByRole("dialog")).toBeVisible();
  expect(screen.getByRole("button", { name: /reader@test.local/ })).toBeEnabled();
  expect(screen.getByRole("button", { name: "Remove" })).toBeEnabled();
  expect(screen.queryByRole("button", { name: /writer@test.local/ })).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(api.updateDocumentAccess).toHaveBeenCalledTimes(1);

  if (result === "success") {
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await open();
    expect(await screen.findByRole("button", { name: /writer@test.local/ })).toBeEnabled();
    expect(screen.queryByRole("button", { name: /reader@test.local/ })).toBeNull();
    expect(api.updateDocumentAccess).toHaveBeenCalledTimes(1);
  } else {
    const revised = { ...saved, collaborators: [{ user_id: "writer", role: "view" }] };
    api.getDocumentAccess.mockResolvedValue(revised);
    api.updateDocumentAccess.mockResolvedValueOnce(revised);
    await user.click(screen.getByRole("button", { name: "Save sharing" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.updateDocumentAccess).toHaveBeenCalledTimes(2);
    expect(api.updateDocumentAccess).toHaveBeenLastCalledWith("doc", expect.objectContaining({
      expected_revision: 3, collaborators: revised.collaborators,
    }), "ws");
  }
});

it.each(["applied", "not delivered"])(
  "rechecks document access after an uncertain sharing response (%s)",
  async (outcome) => {
    const user = userEvent.setup();
    const initial = {
      owner_id: "owner", scope: "private", scope_role: "view", project_id: null,
      revision: 3, can_edit: true, can_manage: true, collaborators: [],
    };
    const applied = outcome === "applied";
    const current = applied
      ? { ...initial, scope: "workspace", scope_role: "edit", revision: 4 }
      : initial;
    api.getDocumentAccess.mockResolvedValueOnce(initial).mockResolvedValue(current);
    api.updateDocumentAccess.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const { client } = mount(<SharingWithAccess />, createQueryClient());
    const open = async () => user.click(await screen.findByRole("button", { name: "Share" }));
    const scope = () => screen.getByRole("combobox", { name: "Share with" });
    const permission = () => screen.getByRole("combobox", { name: "Permission" });
    const save = () => screen.getByRole("button", { name: "Save sharing" });

    await open();
    await user.click(scope());
    await user.click(await screen.findByRole("option", { name: "Workspace" }));
    await user.click(permission());
    await user.click(await screen.findByRole("option", { name: "Can edit" }));
    await user.click(save());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not confirm the save. Cancel and reopen Share");
    expect(scope()).toHaveTextContent("Workspace");
    expect(permission()).toHaveTextContent("Can edit");
    expect(save()).toBeEnabled();
    expect(api.updateDocumentAccess).toHaveBeenCalledWith("doc", {
      scope: "workspace", scope_role: "edit", project_id: null, collaborators: [], expected_revision: 3,
    }, "ws");
    expect(api.getDocumentAccess).toHaveBeenCalledTimes(2);
    expect(client.getQueryData(documentAccessOptions("ws", "doc").queryKey)).toEqual(current);

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await open();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(scope()).toHaveTextContent(applied ? "Workspace" : "Collaborators only");
    if (applied) expect(permission()).toHaveTextContent("Can edit");
    else expect(screen.queryByRole("combobox", { name: "Permission" })).toBeNull();
    expect(api.updateDocumentAccess).toHaveBeenCalledTimes(1);
    api.updateDocumentAccess.mockRejectedValueOnce(new ApiError("Access denied", 403, "Forbidden"));
    await user.click(save());
    expect(await screen.findByRole("alert")).toHaveTextContent("Access denied");
    expect(api.updateDocumentAccess).toHaveBeenCalledTimes(2);
    expect(api.updateDocumentAccess).toHaveBeenLastCalledWith("doc", {
      scope: current.scope, scope_role: current.scope_role, project_id: null,
      collaborators: [], expected_revision: current.revision,
    }, "ws");
    expect(api.getDocumentAccess).toHaveBeenCalledTimes(2);
    expect(api.updateCollectionAccess).not.toHaveBeenCalled();
  },
);

it.each(["Escape", "Close"])(
  "marks a document sharing form reopened during access refresh as stale after a revision change (%s)",
  async (dismiss) => {
    const user = userEvent.setup();
    const initial = {
      owner_id: "owner", scope: "private", scope_role: "view", project_id: null,
      revision: 3, can_edit: true, can_manage: true, collaborators: [],
    };
    const current = { ...initial, scope: "workspace", scope_role: "edit", revision: 4 };
    const refresh = Promise.withResolvers<typeof current>();
    api.getDocumentAccess.mockResolvedValueOnce(initial).mockReturnValueOnce(refresh.promise);
    api.updateDocumentAccess.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const { client } = mount(<SharingWithAccess />, createQueryClient());
    const open = async () => user.click(await screen.findByRole("button", { name: "Share" }));
    const scope = () => screen.getByRole("combobox", { name: "Share with" });
    const permission = () => screen.getByRole("combobox", { name: "Permission" });
    const save = () => screen.getByRole("button", { name: "Save sharing" });
    const { queryKey } = documentAccessOptions("ws", "doc");

    await open();
    await user.click(scope());
    await user.click(await screen.findByRole("option", { name: "Workspace" }));
    await user.click(permission());
    await user.click(await screen.findByRole("option", { name: "Can edit" }));
    await user.click(save());
    await waitFor(() => expect(api.getDocumentAccess).toHaveBeenCalledTimes(2));
    expect(api.updateDocumentAccess).toHaveBeenCalledWith("doc", {
      expected_revision: 3, scope: "workspace", scope_role: "edit", project_id: null, collaborators: [],
    }, "ws");
    expect(client.isFetching({ queryKey })).toBe(1);
    if (dismiss === "Escape") await user.keyboard("{Escape}");
    else await user.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await open();
    expect(scope()).toHaveTextContent("Collaborators only");
    await user.click(await screen.findByRole("button", { name: /reader@test.local/ }));
    expect(screen.queryByRole("status")).toBeNull();

    await act(async () => refresh.resolve(current));
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(client.getQueryData(queryKey)).toEqual(current);
    expect(scope()).toHaveTextContent("Collaborators only");
    expect(permission()).toHaveTextContent("Can read");
    expect(screen.getByRole("button", { name: "Remove" })).toBeEnabled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Sharing settings changed. Cancel and reopen Share",
    );
    expect(api.updateDocumentAccess).toHaveBeenCalledTimes(1);

    api.updateDocumentAccess.mockRejectedValueOnce(
      new ApiError("Stale permissions", 409, "Conflict", { code: "document_sharing_conflict" }),
    );
    await user.click(save());
    expect(await screen.findByRole("alert")).toHaveTextContent("Sharing settings changed");
    expect(screen.queryByRole("status")).toBeNull();
    expect(api.updateDocumentAccess).toHaveBeenLastCalledWith("doc", {
      expected_revision: 3, scope: "private", scope_role: "view", project_id: null,
      collaborators: [{ user_id: "reader", role: "view" }],
    }, "ws");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await open();
    expect(scope()).toHaveTextContent("Workspace");
    expect(permission()).toHaveTextContent("Can edit");
    expect(screen.queryByRole("status")).toBeNull();
    expect(api.getDocumentAccess).toHaveBeenCalledTimes(2);
    expect(api.updateDocumentAccess).toHaveBeenCalledTimes(2);
    expect(api.updateCollectionAccess).not.toHaveBeenCalled();
  },
);

it.each(["background update", "missed update"])(
  "keeps a stale sharing form from resubmitting and reopens with current permissions (%s)",
  async (mode) => {
    const initial = {
      owner_id: "owner", scope: "private", scope_role: "view", project_id: null,
      revision: 3, can_edit: true, can_manage: true, collaborators: [],
    };
    const latest = { ...initial, revision: 4, collaborators: [{ user_id: "reader", role: "edit" }] };
    api.getDocumentAccess.mockResolvedValueOnce(initial).mockResolvedValue(latest);
    api.updateDocumentAccess.mockRejectedValue(
      new ApiError("sharing settings changed; reload before saving", 409, "Conflict", { code: "document_sharing_conflict" }),
    );
    const { client } = mount(<SharingWithAccess />, createQueryClient());
    fireEvent.click(await screen.findByRole("button", { name: "Share" }));
    fireEvent.click(await screen.findByRole("button", { name: /reader@test.local/ }));
    const permission = () => screen.getByRole("combobox", { name: "Permission" });
    expect(permission()).toHaveTextContent("Can read");
    if (mode === "background update") {
      await act(async () => {
        await client.invalidateQueries({ queryKey: documentAccessOptions("ws", "doc").queryKey });
      });
    }
    const save = screen.getByRole("button", { name: "Save sharing" });
    fireEvent.click(save);
    await screen.findByRole("alert");
    expect(api.updateDocumentAccess).toHaveBeenCalledWith("doc", expect.objectContaining({
      expected_revision: 3, collaborators: [{ user_id: "reader", role: "view" }],
    }), "ws");
    expect(permission()).toHaveTextContent("Can read");
    expect(screen.getByRole("alert")).toHaveTextContent("Sharing settings changed. Cancel and reopen");
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(api.getDocumentAccess).toHaveBeenCalledTimes(2);
    expect(api.updateDocumentAccess).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Share" }));
    await screen.findByRole("dialog");
    expect(permission()).toHaveTextContent("Can edit");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(api.updateDocumentAccess).toHaveBeenCalledTimes(1);

    api.updateDocumentAccess.mockResolvedValueOnce({ ...latest, revision: 5 });
    fireEvent.click(screen.getByRole("button", { name: "Save sharing" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.updateDocumentAccess).toHaveBeenCalledTimes(2);
    expect(api.updateDocumentAccess).toHaveBeenLastCalledWith("doc", expect.objectContaining({
      expected_revision: 4, collaborators: latest.collaborators,
    }), "ws");
  },
);

function storedVersion(version: number) {
  return {
    version,
    title: `Title ${version}`,
    body: `Stored ${version}`,
    actor_type: "member",
    actor_id: "owner",
    action: "edit",
    restored_from: null,
    created_at: "2026-09-22T10:00:00Z",
  };
}

function HistoryPage({
  memoryDraft = false,
  issue,
  enabled = true,
}: {
  issue: Issue;
  enabled?: boolean;
  memoryDraft?: boolean;
}) {
  const history = useDocumentHistory(issue, enabled, memoryDraft);
  return (
    <>
      <DocumentVersionPreview
        issue={issue}
        history={history}
        onClose={() => {}}
      />
      <DocumentVersionList history={history} />
    </>
  );
}
it("protects download-only edits when focus reconciles an empty draft repository", async () => {
  const snapshot = { version: 1, title: "Old title", body: "Old body", actor_type: "member", actor_id: "owner", action: "create", restored_from: null, created_at: "2026-09-22T10:00:00Z" };
  api.listDocumentVersions.mockResolvedValue({ versions: [{ ...snapshot, version: 2 }, snapshot], next_cursor: null });
  api.getDocumentVersion.mockResolvedValue(snapshot);
  mount(<HistoryPage memoryDraft issue={{ id: "memory", workspace_id: "ws", title: "Current", description: "Current body", revision: 4 } as Issue} />);
  fireEvent.click(await screen.findByRole("button", { name: /v1/ }));
  fireEvent.focus(window);
  await waitFor(() => expect(api.getDocumentVersion).toHaveBeenCalledWith("memory", 1, "ws"));
  const restore = await screen.findByRole("button", { name: "Restore this version" });
  expect(restore).toBeDisabled();
  expect(api.restoreDocumentVersion).not.toHaveBeenCalled();
});

it("protects an unmounted editor's local draft from history restore", async () => {
  const scope = { actorId: "owner", workspaceId: "draft-workspace", documentId: "draft-document" };
  const repository = new DocumentDraftRepository(defaultStorage);
  const draftId = crypto.randomUUID();
  repository.save({ scope, id: draftId, generation: 1, body: "Local work", base: { body: "Old body", version: 1, documentRevision: 1 }, attachmentIds: [], operation: null, updatedAt: Date.now() });
  const snapshot = { version: 1, title: "Old title", body: "Old body", actor_type: "member", actor_id: "owner", action: "create", restored_from: null, created_at: "2026-09-22T10:00:00Z" };
  api.listDocumentVersions.mockResolvedValue({ versions: [{ ...snapshot, version: 2 }, snapshot], next_cursor: null });
  api.getDocumentVersion.mockResolvedValue(snapshot);
  try {
    mount(<HistoryPage issue={{ id: scope.documentId, workspace_id: scope.workspaceId, title: "Current", description: "Current body", revision: 4 } as Issue} />);
    fireEvent.click(await screen.findByRole("button", { name: /v1/ }));
    const restore = await screen.findByRole("button", { name: "Restore this version" });
    expect(restore).toBeDisabled();
    const guidance = screen.getByText(/Saving a recovered copy keeps the original/);
    expect(guidance).toBeVisible();
    expect(screen.queryByText("Save the draft first")).toBeNull();
    repository.remove(scope, draftId);
    await waitFor(() => expect(restore).toBeEnabled());
    expect(guidance).not.toBeInTheDocument();
    expect(api.restoreDocumentVersion).not.toHaveBeenCalled();
  } finally { repository.remove(scope, draftId); }
});
it("blocks an open restore confirmation when another tab saves a local draft", async () => {
  const issue = { id: "peer-document", workspace_id: "ws", revision: 3, description: "Stored 2" } as Issue;
  const scope = { actorId: "owner", workspaceId: issue.workspace_id, documentId: issue.id };
  const id = crypto.randomUUID();
  const key = "document-draft:1:" + JSON.stringify([scope.actorId, scope.workspaceId, scope.documentId]) + ":" + id;
  const newValue = JSON.stringify({
    id, scope, generation: 1, body: "Pending changes",
    base: { body: issue.description, version: 2, documentRevision: 2 },
    attachmentIds: [], operation: null, updatedAt: Date.now(),
  });
  api.listDocumentVersions.mockResolvedValue({ versions: [storedVersion(2), storedVersion(1)], next_cursor: null });
  api.getDocumentVersion.mockImplementation(async (_id, version) => storedVersion(version));
  mount(<HistoryPage issue={issue} />);
  fireEvent.click(await screen.findByRole("button", { name: /v1/ }));
  await screen.findByText("Stored 1");
  const restore = screen.getByRole("button", { name: "Restore this version" });
  fireEvent.click(restore);
  const confirm = screen.getByRole("button", { name: "Confirm restore" });
  expect(confirm).toBeEnabled();

  // A write in another tab updates storage without touching this tab's draft index.
  try {
    localStorage.setItem(key, newValue);
    fireEvent(window, new StorageEvent("storage", { key, newValue, storageArea: localStorage }));
    expect(confirm).toBeDisabled();
    expect(screen.getByText(/Local drafts prevent version restores/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(confirm).not.toBeInTheDocument();
    expect(restore).toBeDisabled();
    expect(localStorage.getItem(key)).toBe(newValue);
  } finally {
    localStorage.removeItem(key);
    fireEvent(window, new StorageEvent("storage", { key, oldValue: newValue, storageArea: localStorage }));
  }
  expect(restore).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Confirm restore" })).toBeNull();
  expect(api.restoreDocumentVersion).not.toHaveBeenCalled();
});
it("requires a fresh confirmation after a restore conflicts with a newer revision", async () => {
  const snapshot = {
    version: 1,
    title: "Old title",
    body: "Old body",
    actor_type: "member",
    actor_id: "owner",
    action: "create",
    restored_from: null,
    created_at: "2026-09-22T10:00:00Z",
  };
  api.listDocumentVersions.mockResolvedValue({
    versions: [{ ...snapshot, version: 2 }, { ...snapshot }],
    next_cursor: null,
  });
  api.getDocumentVersion.mockImplementation(async (_id, version) => ({ ...snapshot, version, body: version === 1 ? "Old body" : "Saved second body" }));
  api.restoreDocumentVersion.mockRejectedValueOnce(
    new ApiError("Stale revision", 409, "Conflict", { code: "document_conflict" }),
  ).mockResolvedValueOnce({ revision: 10 });
  const history = (revision: number) => (
    <HistoryPage
      issue={
        {
          id: "doc",
          workspace_id: "ws",
          title: "Current title",
          description: "Current body",
          revision,
        } as Issue
      }
    />
  );
  const { rerender } = mount(history(8));
  fireEvent.click(await screen.findByRole("button", { name: /v1/ }));
  await screen.findByText("Old body");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText("Current body")).toBeNull();
  fireEvent.click(screen.getByRole("switch", { name: "Compare saved versions" }));
  await screen.findByText("Saved second body");
  expect(screen.queryByText("Current body")).toBeNull();
  fireEvent.click(screen.getByRole("switch", { name: "Compare saved versions" }));
  expect(screen.queryByText("Current body")).toBeNull();
  await waitFor(() =>
    expect(
      screen
        .getByRole("button", { name: "Restore this version" })
        .hasAttribute("disabled"),
    ).toBe(false),
  );
  fireEvent.click(screen.getByRole("button", { name: "Restore this version" }));
  expect(api.restoreDocumentVersion).not.toHaveBeenCalled();
  rerender(history(9));
  fireEvent.click(screen.getByRole("button", { name: "Confirm restore" }));
  await screen.findByRole("alert");
  expect(api.restoreDocumentVersion).toHaveBeenCalledWith("doc", 1, 8, 1);
  expect(screen.getByText("Old body")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Confirm restore" })).toBeNull();
  expect(screen.getByRole("alert")).toHaveTextContent("Compare with the latest version");
  await waitFor(() => expect(api.listDocumentVersions).toHaveBeenCalledTimes(2));
  fireEvent.click(screen.getByRole("button", { name: "Restore this version" }));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(api.restoreDocumentVersion).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Confirm restore" }));
  await waitFor(() => expect(api.restoreDocumentVersion).toHaveBeenLastCalledWith("doc", 1, 9, 1));
});

function HistoryWithDetail() {
  const { data } = useQuery(issueDetailOptions("ws", "doc"));
  return data ? <HistoryPage issue={data} /> : null;
}

it.each(["confirm", "repeat", "cancel and reopen"])(
  "uses the revision from the open restore confirmation after a collaborator saves (%s)",
  async (action) => {
    const issue = { id: "doc", workspace_id: "ws", description: "Stored 2", revision: 8, document_revision: 2 };
    const updated = { ...issue, description: "Stored 3", revision: 9, document_revision: 3 };
    const versions = [storedVersion(2), storedVersion(1)];
    api.getIssue.mockResolvedValueOnce(issue).mockResolvedValue(updated);
    api.listDocumentVersions
      .mockResolvedValueOnce({ versions, next_cursor: null })
      .mockResolvedValue({ versions: [{ ...storedVersion(3), actor_id: "peer" }, ...versions], next_cursor: null });
    api.getDocumentVersion.mockImplementation(async (_id, version) => storedVersion(version));
    api.restoreDocumentVersion.mockResolvedValue({ ...updated, revision: 10 });

    const { client } = mount(<HistoryWithDetail />);
    fireEvent.click(await screen.findByRole("button", { name: /v1/ }));
    await screen.findByText("Stored 1");
    const start = screen.getByRole("button", { name: "Restore this version" });
    fireEvent.click(start);
    const confirm = screen.getByRole("button", { name: "Confirm restore" });
    await act(async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: issueDetailOptions("ws", "doc").queryKey }),
        client.invalidateQueries({ queryKey: ["documents", "ws", "versions", "doc"] }),
      ]);
    });
    await screen.findByRole("button", { name: /v3/ });
    expect(client.getQueryData(issueDetailOptions("ws", "doc").queryKey)).toEqual(updated);
    expect(confirm).toBeEnabled();
    expect(start).toBeDisabled();
    if (action === "cancel and reopen") {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(confirm).not.toBeInTheDocument();
      expect(start).toBeEnabled();
      fireEvent.click(start);
    } else if (action === "repeat") {
      fireEvent.click(start);
    }
    expect(api.restoreDocumentVersion).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Confirm restore" }));
    await waitFor(() => expect(api.restoreDocumentVersion).toHaveBeenCalledTimes(1));
    expect(api.restoreDocumentVersion).toHaveBeenCalledWith("doc", 1, action === "cancel and reopen" ? 9 : 8, 1);
  },
);

it("checks the document and history without repeating a restore when its response is lost", async () => {
  const issue = { id: "doc", workspace_id: "ws", revision: 8, document_revision: 2 };
  const restored = { ...storedVersion(1), version: 3, action: "restore", restored_from: 1 };
  const versions = [storedVersion(2), storedVersion(1)];
  api.getIssue.mockResolvedValueOnce(issue).mockResolvedValue({ ...issue, revision: 9, document_revision: 3 });
  api.listDocumentVersions
    .mockResolvedValueOnce({ versions, next_cursor: null })
    .mockResolvedValue({ versions: [restored, ...versions], next_cursor: null });
  api.getDocumentVersion.mockImplementation(async (_id, version) => version === 3 ? restored : storedVersion(version));
  api.restoreDocumentVersion.mockRejectedValueOnce(new TypeError("Failed to fetch"));

  const { client } = mount(<HistoryWithDetail />);
  fireEvent.click(await screen.findByRole("button", { name: /v1/ }));
  await screen.findByText("Stored 1");
  fireEvent.click(screen.getByRole("button", { name: "Restore this version" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm restore" }));

  expect(await screen.findByRole("alert")).toHaveTextContent(/check the latest version/i);
  expect(screen.queryByRole("button", { name: "Confirm restore" })).toBeNull();
  expect(client.getQueryData(issueDetailOptions("ws", "doc").queryKey)).toMatchObject({ revision: 9 });
  fireEvent.click(await screen.findByRole("button", { name: /v3.*Restored from v1/ }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Restore this version" })).toBeDisabled());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(api.restoreDocumentVersion).toHaveBeenCalledTimes(1);
  expect(api.restoreDocumentVersion).toHaveBeenCalledWith("doc", 1, 8, 1);
});

it.each([
  "immediate",
  "manual list refresh",
  "detail retry",
])("refetches history and the live issue revision after a restore conflict without push (%s)", async (refresh) => {
  const issue = { id: "doc", workspace_id: "ws", title: "Document", revision: 8, document_revision: 2 };
  const versions = [3, 2, 1].map(storedVersion);
  const updated = { ...issue, revision: 9, document_revision: 3 };
  const client = createQueryClient();
  client.setQueryDefaults(issueDetailOptions("ws", "doc").queryKey, { retryDelay: 0 });
  api.getIssue.mockResolvedValueOnce(issue);
  const retry = Promise.withResolvers<typeof updated>();
  if (refresh === "detail retry") {
    api.getIssue
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockReturnValueOnce(retry.promise);
  }
  api.getIssue.mockResolvedValue(updated);
  api.listDocumentVersions.mockResolvedValueOnce({ versions: versions.slice(1), next_cursor: null });
  if (refresh === "manual list refresh") api.listDocumentVersions.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  api.listDocumentVersions.mockResolvedValue({ versions, next_cursor: null });
  api.getDocumentVersion.mockImplementation(async (_id, version) => storedVersion(version));
  api.restoreDocumentVersion
    .mockRejectedValueOnce(new ApiError("Stale revision", 409, "Conflict", { code: "document_conflict" }))
    .mockResolvedValueOnce({ ...issue, revision: 10, document_revision: 4 });

  mount(<HistoryWithDetail />, client);
  fireEvent.click(await screen.findByRole("button", { name: /v1/ }));
  await screen.findByText("Stored 1");
  expect(screen.queryByRole("button", { name: /v3/ })).toBeNull();
  const start = screen.getByRole("button", { name: "Restore this version" });
  fireEvent.click(start);
  fireEvent.click(screen.getByRole("button", { name: "Confirm restore" }));

  if (refresh === "manual list refresh") {
    const refreshButton = await screen.findByRole("button", { name: "Refresh versions" });
    expect(screen.getByText(/version list may be out of date/i)).toBeVisible();
    expect(screen.queryByRole("button", { name: /v3/ })).toBeNull();
    expect(start).toBeDisabled();
    expect(screen.getByText("Stored 1")).toBeVisible();
    expect(api.listDocumentVersions).toHaveBeenCalledTimes(2);
    fireEvent.click(refreshButton);
  }
  if (refresh === "detail retry") {
    expect(await screen.findByRole("button", { name: /v3/ })).toBeVisible();
    await waitFor(() => expect(api.getIssue).toHaveBeenCalledTimes(3));
    expect(start).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Confirm restore" })).toBeNull();
    expect(api.restoreDocumentVersion).toHaveBeenCalledTimes(1);
    retry.resolve(updated);
  }
  await screen.findByText(/Compare with the latest version/);
  expect(api.restoreDocumentVersion).toHaveBeenCalledWith("doc", 1, 8, 1);
  expect(await screen.findByRole("button", { name: /v3/ })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Refresh versions" })).toBeNull();
  expect(start).toBeEnabled();
  fireEvent.click(screen.getByRole("switch", { name: "Compare saved versions" }));
  await screen.findByText("Stored 3");
  expect(screen.getByText("Stored 1")).toBeVisible();
  fireEvent.click(start);
  expect(api.restoreDocumentVersion).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Confirm restore" }));
  await waitFor(() => expect(api.restoreDocumentVersion).toHaveBeenLastCalledWith("doc", 1, 9, 1));
});

it("does not fetch history when the Versions tab is inactive or access is read-only", () => {
  mount(
    <HistoryPage
      enabled={false}
      issue={
        {
          id: "doc",
          workspace_id: "ws",
          title: "Title",
          description: "Body",
          revision: 1,
        } as Issue
      }
    />,
  );
  expect(api.listDocumentVersions).not.toHaveBeenCalled();
  expect(api.getDocumentVersion).not.toHaveBeenCalled();
});

it("selects two arbitrary stored versions and never renders the live body or local draft", async () => {
  api.listDocumentVersions.mockResolvedValue({ versions: [storedVersion(3), storedVersion(2), storedVersion(1)], next_cursor: null });
  api.getDocumentVersion.mockImplementation(async (_id, n) => storedVersion(n));
  mount(<HistoryPage issue={{ id: "doc", workspace_id: "ws", title: "Live", description: "Unsaved live projection", revision: 4 } as Issue} />);
  await screen.findByText("Stored 3");
  fireEvent.click(screen.getByRole("switch", { name: "Compare saved versions" }));
  fireEvent.change(screen.getByLabelText("Left version"), { target: { value: "1" } });
  fireEvent.change(screen.getByLabelText("Right version"), { target: { value: "2" } });
  await screen.findByText("Stored 1");
  await screen.findByText("Stored 2");
  expect(screen.queryByText("Stored 3")).toBeNull();
  expect(screen.queryByText("Unsaved live projection")).toBeNull();
  expect(screen.getAllByText("Not present in this version")).toHaveLength(2);
});

it("uses the collection endpoint for named collaborators and a shared edit audience", async () => {
 api.updateCollectionAccess.mockResolvedValue({});
 mount(<ResourceSharing kind="collection" id="table" wsId="ws" access={{owner_id:"owner",scope:"workspace",scope_role:"edit",project_id:null,revision:4,can_edit:true,can_manage:true,collaborators:[]}}/>);
 fireEvent.click(screen.getByRole("button",{name:"Share"}));
 expect(await screen.findByRole("dialog",{name:"Share table"})).toBeTruthy();
 fireEvent.click(await screen.findByRole("button",{name:/reader@test.local/}));
 fireEvent.click(screen.getByRole("button",{name:"Save sharing"}));
 await waitFor(()=>expect(api.updateCollectionAccess).toHaveBeenCalledWith("table",{scope:"workspace",scope_role:"edit",project_id:null,collaborators:[{user_id:"reader",role:"view"}],expected_revision:4},"ws"));
 expect(api.updateDocumentAccess).not.toHaveBeenCalled();
 await waitFor(()=>expect(screen.queryByRole("dialog")).toBeNull());
});

it("stops loading and lets readers refresh an initially unavailable version list", async () => {
  api.listDocumentVersions
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValue({ versions: [storedVersion(3), storedVersion(2)], next_cursor: null });
  api.getDocumentVersion.mockResolvedValue(storedVersion(3));
  mount(<HistoryPage issue={{ id: "doc", workspace_id: "ws", revision: 4 } as Issue} />);

  const alert = await screen.findByRole("alert");
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByText("No saved versions")).toBeNull();
  expect(alert).toHaveTextContent("Could not load the version list.");
  const compare = screen.getByRole("switch", { name: "Compare saved versions" });
  const restore = screen.getByRole("button", { name: "Restore this version" });
  expect(compare).toHaveAttribute("aria-disabled", "true");
  expect(restore).toBeDisabled();
  expect(api.listDocumentVersions).toHaveBeenCalledTimes(1);
  expect(api.getDocumentVersion).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Refresh versions" }));
  expect(await screen.findByText("Stored 3")).toBeVisible();
  expect(screen.getByRole("button", { name: /v3/ })).toHaveAttribute("aria-pressed", "true");
  expect(compare).not.toHaveAttribute("aria-disabled", "true");
  expect(restore).toBeDisabled();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(api.listDocumentVersions).toHaveBeenCalledTimes(2);
  expect(api.getDocumentVersion.mock.calls).toEqual([["doc", 3, "ws"]]);
  expect(api.restoreDocumentVersion).not.toHaveBeenCalled();
});

it.each(["latest", "explicit"])("refreshes paged history with the %s right version", async (mode) => {
  const page = (ids: number[], next_cursor: number | null) => ({
    versions: ids.map(storedVersion),
    next_cursor,
  });
  api.listDocumentVersions
    .mockResolvedValueOnce(page([4, 3, 2], 2))
    .mockResolvedValueOnce(page([1], null))
    .mockResolvedValueOnce(page([5, 4, 3], 3))
    .mockResolvedValueOnce(page([2, 1], null));
  api.getDocumentVersion.mockImplementation(async (_id, version) => storedVersion(version));
  const { client } = mount(<HistoryPage issue={{ id: "doc", workspace_id: "ws" } as Issue} />);
  await screen.findByText("Stored 4");
  fireEvent.click(screen.getByRole("button", { name: "Older versions" }));
  fireEvent.click(await screen.findByRole("button", { name: /^v1/ }));
  await screen.findByText("Stored 1");
  fireEvent.click(screen.getByRole("switch", { name: "Compare saved versions" }));
  const left = screen.getByLabelText("Left version");
  const right = screen.getByLabelText("Right version");
  await screen.findByText("Stored 4");
  if (mode === "explicit") {
    fireEvent.change(right, { target: { value: "3" } });
    await screen.findByText("Stored 3");
  }

  await act(async () => {
    await client.invalidateQueries({ queryKey: ["documents", "ws"] });
  });

  await screen.findByRole("button", { name: /^v5/ });
  expect(api.listDocumentVersions.mock.calls.map(([, , cursor]) => cursor)).toEqual([
    undefined, 2, undefined, 3,
  ]);
  expect(Array.from(left.querySelectorAll("option"), (option) => option.value)).toEqual([
    "5", "4", "3", "2", "1",
  ]);
  expect(left).toHaveValue("1");
  const expected = mode === "explicit" ? "3" : "5";
  expect(right).toHaveValue(expected);
  expect(await screen.findByText(`Stored ${expected}`)).toBeVisible();
  expect(screen.getByText("Stored 1")).toBeVisible();
  expect(screen.queryByText("Stored 4")).toBeNull();
  expect(api.restoreDocumentVersion).not.toHaveBeenCalled();
});

it.each(["left", "right"])("keeps the %s selection when a new version pushes it off the first page", async (side) => {
  api.listDocumentVersions.mockReset()
    .mockResolvedValueOnce({ versions: [storedVersion(2), storedVersion(1)], next_cursor: 1 })
    .mockResolvedValueOnce({ versions: [storedVersion(3), storedVersion(2)], next_cursor: 2 })
    .mockResolvedValueOnce({ versions: [storedVersion(1)], next_cursor: null });
  api.getDocumentVersion.mockImplementation(async (_id, version) => storedVersion(version));
  const { client } = mount(<HistoryPage issue={{ id: "doc", workspace_id: "ws" } as Issue} />);
  await screen.findByText("Stored 2");
  fireEvent.click(screen.getByRole("switch", { name: "Compare saved versions" }));
  const left = screen.getByLabelText("Left version");
  const right = screen.getByLabelText("Right version");
  const selected = side === "left" ? left : right;
  fireEvent.change(selected, { target: { value: "1" } });
  await screen.findByText("Stored 1");

  await act(async () => {
    await client.invalidateQueries({ queryKey: ["documents", "ws"] });
  });
  await screen.findByText("Stored 3");
  expect(screen.getByText("Stored 1")).toBeVisible();
  expect(screen.queryByRole("button", { name: /^v1/ })).toBeNull();
  expect(selected).toHaveValue("1");
  expect(side === "left" ? right : left).toHaveValue("3");
  expect(api.listDocumentVersions).toHaveBeenCalledTimes(2);

  fireEvent.click(screen.getByRole("button", { name: "Older versions" }));
  await screen.findByRole("button", { name: /^v1/ });
  expect(selected).toHaveValue("1");
  expect(selected.querySelectorAll('option[value="1"]')).toHaveLength(1);
  expect(api.restoreDocumentVersion).not.toHaveBeenCalled();
});

it("keeps the selected preview and retries the same cursor after older versions fail to load", async () => {
  api.listDocumentVersions
    .mockResolvedValueOnce({ versions: [storedVersion(3), storedVersion(2)], next_cursor: 2 })
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValue({ versions: [storedVersion(1)], next_cursor: null });
  api.getDocumentVersion.mockImplementation(async (_id, version) => storedVersion(version));
  mount(<HistoryPage issue={{ id: "doc", workspace_id: "ws", revision: 4 } as Issue} />);
  await screen.findByText("Stored 3");
  const selected = screen.getByRole("button", { name: /v2/ });
  fireEvent.click(selected);
  await screen.findByText("Stored 2");
  const older = screen.getByRole("button", { name: "Older versions" });
  fireEvent.click(older);

  const alert = await screen.findByRole("alert");
  expect(screen.getByText("Stored 2")).toBeVisible();
  expect(selected).toHaveAttribute("aria-pressed", "true");
  expect(older).toBeEnabled();
  expect(api.listDocumentVersions).toHaveBeenCalledTimes(2);
  expect(alert).toHaveTextContent("Could not load older versions.");
  expect(older).toHaveAccessibleDescription("Could not load older versions.");

  fireEvent.click(older);
  await screen.findByRole("button", { name: /v1/ });
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("button", { name: "Older versions" })).toBeNull();
  expect(selected).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByText("Stored 2")).toBeVisible();
  expect(api.listDocumentVersions.mock.calls).toEqual([
    ["doc", "ws", undefined],
    ["doc", "ws", 2],
    ["doc", "ws", 2],
  ]);
  expect(api.restoreDocumentVersion).not.toHaveBeenCalled();
});

it("retries the default version in place after its first preview request fails", async () => {
  const versions = [3, 2, 1].map(storedVersion);
  api.listDocumentVersions.mockResolvedValue({ versions, next_cursor: null });
  api.getDocumentVersion
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockImplementation(async (_id, version) => storedVersion(version));
  mount(<HistoryPage issue={{ id: "doc", workspace_id: "ws", revision: 4 } as Issue} />);

  const alert = await screen.findByRole("alert");
  const current = screen.getByRole("button", { name: /v3/ });
  const compare = screen.getByRole("switch", { name: "Compare saved versions" });
  const restore = screen.getByRole("button", { name: "Restore this version" });
  expect(current).toHaveAttribute("aria-pressed", "true");
  expect(compare).toHaveAttribute("aria-disabled", "true");
  expect(restore).toBeDisabled();
  expect(screen.queryByRole("status")).toBeNull();
  expect(api.getDocumentVersion).toHaveBeenCalledTimes(1);
  expect(alert).toHaveTextContent("Could not load this version.");

  fireEvent.click(screen.getByRole("button", { name: "Retry preview" }));
  expect(await screen.findByText("Stored 3")).toBeVisible();
  expect(current).toHaveAttribute("aria-pressed", "true");
  expect(compare).not.toHaveAttribute("aria-disabled", "true");
  expect(restore).toBeDisabled();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(api.getDocumentVersion.mock.calls).toEqual([["doc", 3, "ws"], ["doc", 3, "ws"]]);
  expect(api.listDocumentVersions).toHaveBeenCalledTimes(1);
  expect(api.restoreDocumentVersion).not.toHaveBeenCalled();
});

it("retries only the missing right snapshot and keeps both version selections", async () => {
  const versions = [3, 2, 1].map(storedVersion);
  api.listDocumentVersions.mockResolvedValue({ versions, next_cursor: null });
  let attempts = 0;
  api.getDocumentVersion.mockImplementation(async (_id, version) => {
    if (version === 2 && ++attempts === 1) throw new TypeError("Failed to fetch");
    return storedVersion(version);
  });
  mount(<HistoryPage issue={{ id: "doc", workspace_id: "ws", revision: 4 } as Issue} />);
  await screen.findByText("Stored 3");
  fireEvent.click(screen.getByRole("switch", { name: "Compare saved versions" }));
  const left = screen.getByLabelText("Left version");
  const right = screen.getByLabelText("Right version");
  fireEvent.change(left, { target: { value: "1" } });
  await screen.findByText("Stored 1");
  fireEvent.change(right, { target: { value: "2" } });

  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load the right version.");
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByRole("region", { name: "Version comparison" })).toBeNull();
  expect(attempts).toBe(1);
  api.getDocumentVersion.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "Retry right version" }));
  await screen.findByText("Stored 2");
  expect(screen.getByText("Stored 1")).toBeVisible();
  expect(screen.queryByRole("alert")).toBeNull();
  expect(left).toHaveValue("1");
  expect(right).toHaveValue("2");
  expect(api.getDocumentVersion).toHaveBeenCalledTimes(1);
  expect(api.getDocumentVersion).toHaveBeenCalledWith("doc", 2, "ws");
  expect(api.restoreDocumentVersion).not.toHaveBeenCalled();
});

it.each(["preview", "comparison", "list"])("withdraws retained history after a denied %s refetch", async (mode) => {
  const version = (n: number) => ({ version: n, title: "History", body: `Stored ${n}`, actor_type: "member", actor_id: "owner",
    action: "edit", restored_from: null, created_at: "2026-09-22T10:00:00Z" });
  api.listDocumentVersions.mockResolvedValue({ versions: [version(2), version(1)], next_cursor: null });
  api.getDocumentVersion.mockImplementation(async (_id, n) => version(n));
  const { client } = mount(<HistoryPage issue={{ id: "doc", workspace_id: "ws", title: "Live", revision: 4 } as Issue} />);
  fireEvent.click(await screen.findByRole("button", { name: /v1/ }));
  await screen.findByText("Stored 1");
  if (mode === "comparison") {
    fireEvent.click(screen.getByRole("switch", { name: "Compare saved versions" }));
    await screen.findByText("Stored 2");
  }
  fireEvent.click(screen.getByRole("button", { name: "Restore this version" }));
  expect(screen.getByRole("button", { name: "Confirm restore" })).toBeVisible();
  const list = mode === "list";
  const queryKey = ["documents", "ws", list ? "versions" : "version", "doc", ...(list ? [] : [mode === "comparison" ? 2 : 1])];
  (list ? api.listDocumentVersions : api.getDocumentVersion).mockRejectedValueOnce(new ApiError("Access lost", 403, "Forbidden"));
  await act(async () => { await client.refetchQueries({ queryKey, exact: true }); });
  expect(client.getQueryState(queryKey)?.status).toBe("error");
  expect(client.getQueryData(queryKey)).toBeDefined();
  await waitFor(() => expect(screen.queryByText("Stored 1")).toBeNull());
  expect(screen.queryByText("Stored 2")).toBeNull();
  expect(screen.queryByRole("button", { name: "Confirm restore" })).toBeNull();
  expect(api.restoreDocumentVersion).not.toHaveBeenCalled();
  await act(async () => { await client.refetchQueries({ queryKey, exact: true }); });
  await screen.findByText("Stored 1");
  expect(screen.queryByRole("button", { name: "Confirm restore" })).toBeNull();
});

it("holds restore confirmation only for active PlantUML previews of this document", async () => {
  const version = (n: number) => ({
    version: n, title: "Diagram", body: "Previous drawing", actor_type: "member", actor_id: "owner",
    action: "update", restored_from: null, created_at: "2026-09-22T10:00:00Z",
  });
  api.listDocumentVersions.mockResolvedValue({ versions: [version(2), version(1)], next_cursor: null });
  api.getDocumentVersion.mockImplementation(async (_id, n) => version(n));
  const { client } = mount(<HistoryPage issue={{ id: "doc", workspace_id: "ws", title: "Diagram", description: "", revision: 8 } as Issue} />);
  fireEvent.click(await screen.findByRole("button", { name: /v1/ }));
  const restore = screen.getByRole("button", { name: "Restore this version" });
  await waitFor(() => expect(restore).toBeEnabled());
  fireEvent.click(restore);
  const confirm = screen.getByRole("button", { name: "Confirm restore" });
  let finish!: () => void;
  const active = new Promise<void>(resolve => { finish = resolve; });
  const preview = (id: string, source: string) => client.fetchQuery({
    queryKey: ["document-plantuml", "owner", "ws", id, source],
    queryFn: async () => { await active; return "png"; },
  });
  const other = preview("another", "B");
  const same = preview("doc", "A").catch(() => undefined);
  try {
    await waitFor(() => expect(confirm).toBeDisabled());
    fireEvent.click(confirm);
    expect(api.restoreDocumentVersion).not.toHaveBeenCalled();
    await client.cancelQueries({ queryKey: ["document-plantuml", "owner", "ws", "doc"] });
    await waitFor(() => expect(confirm).toBeEnabled());
  } finally {
    finish();
    await Promise.allSettled([same, other]);
  }
});
