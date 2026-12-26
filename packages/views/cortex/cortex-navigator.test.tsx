import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useDocumentPreferences } from "@multica/core/documents";
import type { Issue } from "@multica/core/types";
import { SidebarProvider } from "@multica/ui/components/ui/sidebar";
import { NavigationProvider } from "../navigation/context";
import type { NavigationAdapter } from "../navigation";
import { renderWithI18n } from "../test/i18n";
import { CollectionNavigator, DocumentNavigator, NewTablePopover } from "./cortex-navigator";
import { rememberDocumentResult } from "./document-reconciliation";

const api = vi.hoisted(() => ({
  listDocuments: vi.fn(),
  listChildIssues: vi.fn(),
  getMe: vi.fn(),
  getIssue: vi.fn(),
  getDocumentAccess: vi.fn(),
  listCollections: vi.fn(),
  listProjects: vi.fn(),
  listMembers: vi.fn(),
  createCollection: vi.fn(),
  updateCollection: vi.fn(),
  createIssue: vi.fn(),
  deleteIssue: vi.fn(),
  moveDocument: vi.fn(),
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("@multica/core/api", () => ({ api }));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));
vi.mock("sonner", () => ({ toast }));
vi.mock("@multica/core/auth", () => {
  const state = () => ({ user: { id: "user-1" }, status: "authenticated" });
  return {
    useAuthStore: Object.assign(
      (selector?: (s: ReturnType<typeof state>) => unknown) =>
        selector ? selector(state()) : state(),
      { getState: state },
    ),
  };
});
// Partial: deleting a document runs the shared issue mutation, which reads the
// real project keys to invalidate.
vi.mock("@multica/core/projects/queries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/projects/queries")>()),
  projectListOptions: () => ({
    queryKey: ["projects"],
    queryFn: async () => [{id: "p1", title: "Alpha"}],
  }),
}));
vi.mock("@multica/core/paths", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@multica/core/paths")>()),
  useCurrentWorkspace: () => ({ id: "ws-1", slug: "acme" }),
  useWorkspacePaths: () => ({
    documents: () => "/acme/documents",
    documentDetail: (id: string) => `/acme/documents/${id}`,
    collections: () => "/acme/collections",
    collectionDetail: (id: string) => `/acme/collections/${id}`,
  }),
}));

const doc = (id: string, title: string, parent: string | null = null) =>
  ({
    id,
    title,
    description: "",
    document_owner_id: "user-1",
    parent_issue_id: parent,
    project_id: null,
    position: 0,
  }) as Issue;

let push: ReturnType<typeof vi.fn<(path: string) => void>>;
beforeEach(() => {
  vi.clearAllMocks();
  api.getMe.mockResolvedValue({ id: "user-1" });
  api.getDocumentAccess.mockReset().mockResolvedValue({ owner_id: "user-1", can_manage: true, revision: 1 });
  useDocumentPreferences.setState({ navigator: {}, favorites: {}, recent: {} });
  api.listDocuments.mockResolvedValue([
    doc("root", "Product"),
    doc("child", "Spec", "root"),
  ]);
  api.listCollections.mockResolvedValue([
    { id: "c1", workspace_id: "ws-1", name: "Backlog", created_by: "user-1", project_id: null, revision: 1, record_count: 96 },
    { id: "c2", workspace_id: "ws-1", name: "Assets", created_by: "someone-else", project_id: null, revision: 1 },
  ]);
  api.listMembers.mockResolvedValue([{ user_id: "user-1", role: "member" }]);
  api.updateCollection.mockResolvedValue({});
  api.deleteIssue.mockResolvedValue(undefined);
  api.createCollection.mockResolvedValue({
    id: "c3", workspace_id: "ws-1", name: "Leads", created_by: "", project_id: null, revision: 1,
  });
});
afterEach(cleanup);

function mount(ui: ReactNode, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  push = vi.fn<(path: string) => void>();
  const adapter: NavigationAdapter = {
    push,
    replace: vi.fn(),
    back: vi.fn(),
    pathname: "/",
    searchParams: new URLSearchParams(),
    hash: "",
    getShareableUrl: (path) => path,
  };
  return renderWithI18n(
    <NavigationProvider value={adapter}>
      <QueryClientProvider client={client}>
        {ui}
      </QueryClientProvider>
    </NavigationProvider>,
  );
}

it("opens documents in a column of their own, without the tables", async () => {
  mount(<DocumentNavigator activeDocumentId="child" />);
  const column = screen.getByRole("complementary", { name: "Documents" });
  expect(await screen.findByRole("link", { name: "Spec" })).toHaveAttribute("aria-current", "page");
  expect(column).toContainElement(screen.getByRole("tree", { name: "Documents" }));
  expect(api.listCollections).not.toHaveBeenCalled();
  expect(screen.queryByRole("heading", { name: "Tables" })).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Collapse" }));
  expect(screen.queryByRole("link", { name: "Spec" })).not.toBeInTheDocument();
  expect(useDocumentPreferences.getState().navigator["ws-1"]?.collapsed).toEqual(["root"]);
});

it("opens tables in a column of their own, without the document tree", async () => {
  mount(<CollectionNavigator activeCollectionId="c1" />);
  const column = screen.getByRole("complementary", { name: "Tables" });
  const backlog = await screen.findByRole("link", { name: /Backlog/ });
  expect(column).toContainElement(backlog);
  expect(backlog).toHaveTextContent("96");
  expect(backlog).toHaveAttribute("aria-current", "page");
  // Record count is optional in the schema: no number when it is missing.
  expect(screen.getByRole("link", { name: "Assets" })).toHaveTextContent(/^Assets$/);
  expect(api.listDocuments).not.toHaveBeenCalled();
  expect(screen.queryByRole("tree")).not.toBeInTheDocument();
});

it("narrows the tables by name", async () => {
  mount(<CollectionNavigator />);
  await screen.findByRole("link", { name: /Backlog/ });
  fireEvent.change(screen.getByRole("textbox", { name: "Search" }), {
    target: { value: "  asse" },
  });
  expect(screen.getByRole("link", { name: "Assets" })).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: /Backlog/ })).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole("textbox", { name: "Search" }), {
    target: { value: "nothing" },
  });
  expect(screen.getByText("No tables")).toBeInTheDocument();
});

it("keeps its panel toggle at the top of the column", async () => {
  mount(
    <SidebarProvider>
      <CollectionNavigator activeCollectionId="c1" />
    </SidebarProvider>,
  );
  const column = screen.getByRole("complementary", { name: "Tables" });
  await screen.findByRole("link", { name: /Backlog/ });
  expect(within(column).getByRole("button", { name: "Collapse panel" })).toBeVisible();
});

it("filters to favorites through the filter menu state", async () => {
  useDocumentPreferences.setState({
    favorites: { "ws-1": ["child"] },
    navigator: { "ws-1": { filter: "favorites", projectId: "", collapsed: [] } },
  });
  mount(<DocumentNavigator />);
  expect(await screen.findByRole("link", { name: "Spec" })).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "Product" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Clear filter Favorites" }));
  expect(await screen.findByRole("link", { name: "Product" })).toBeInTheDocument();
});

it("creates a table from the popover and opens it after the server confirms", async () => {
  mount(<CollectionNavigator />);
  fireEvent.click(await screen.findByRole("button", { name: "New table" }));
  fireEvent.change(await screen.findByRole("textbox", { name: "Table name" }), {
    target: { value: "Leads" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  await waitFor(() => expect(push).toHaveBeenCalledWith("/acme/collections/c3"));
  expect(api.createCollection).toHaveBeenCalledWith("Leads", undefined, {icon: "", description: ""});
});

it("deletes a document from its row after confirming, and says where its child pages go", async () => {
  const user = userEvent.setup();
  mount(<DocumentNavigator activeDocumentId="root" />);
  await screen.findByRole("link", { name: "Product" });
  await user.click(screen.getByRole("button", { name: "Actions for Product" }));
  await user.click(await screen.findByRole("menuitem", { name: "Delete document" }));

  const dialog = await screen.findByRole("alertdialog", { name: "Delete “Product”?" });
  expect(dialog).toHaveTextContent("Its 1 child page moves to the top level.");
  expect(api.deleteIssue).not.toHaveBeenCalled();

  api.listDocuments.mockResolvedValue([doc("child", "Spec")]);
  await user.click(within(dialog).getByRole("button", { name: "Delete" }));
  // Leaves the deleted document only once the server has confirmed.
  await waitFor(() => expect(push).toHaveBeenCalledWith("/acme/documents"));
  expect(api.deleteIssue).toHaveBeenCalledWith("root");
  await waitFor(() =>
    expect(screen.queryByRole("link", { name: "Product" })).not.toBeInTheDocument(),
  );
  expect(screen.getByRole("link", { name: "Spec" })).toBeInTheDocument();
});

it("keeps the document and the dialog when the server refuses the delete", async () => {
  const user = userEvent.setup();
  api.deleteIssue.mockRejectedValue(new Error("forbidden"));
  mount(<DocumentNavigator />);
  await screen.findByRole("link", { name: "Spec" });
  await user.click(screen.getByRole("button", { name: "Actions for Spec" }));
  await user.click(await screen.findByRole("menuitem", { name: "Delete document" }));
  const dialog = await screen.findByRole("alertdialog", { name: "Delete “Spec”?" });
  expect(dialog).not.toHaveTextContent("top level");
  await user.click(within(dialog).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("forbidden"));
  expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  expect(push).not.toHaveBeenCalled();
});

it("reconciles only missing revisions in the signed-in workspace after rechecking the target", async () => {
  const client = new QueryClient();
  const receipt = { actor: "user-1", workspace: "ws-1", id: "late", revision: 3 };
  const target = { ...doc("late", "Late child"), workspace_id: "ws-1", revision: 3 };
  api.getIssue.mockResolvedValueOnce(target);
  rememberDocumentResult(client, { ...receipt, actor: "other" });
  rememberDocumentResult(client, { ...receipt, workspace: "other" });
  rememberDocumentResult(client, receipt);
  mount(<DocumentNavigator activeDocumentId="root" />, client);
  expect(await screen.findByRole("link", { name: "Late child" })).toBeVisible();
  rememberDocumentResult(client, { ...receipt });
  expect(api.getMe).toHaveBeenCalledTimes(1);
  expect(api.getDocumentAccess).toHaveBeenCalledTimes(1);
  expect(api.getDocumentAccess).toHaveBeenCalledWith("late", expect.objectContaining({ workspaceId: "ws-1" }));
  expect(api.getIssue).toHaveBeenCalledTimes(1);
  expect(push).not.toHaveBeenCalled();
});

it("withdraws a row confirmation after the target loses access", async () => {
  const user = userEvent.setup();
  mount(<DocumentNavigator activeDocumentId="root" />);
  await user.click(await screen.findByRole("button", { name: "Actions for Spec" }));
  await user.click(await screen.findByRole("menuitem", { name: "Delete document" }));
  expect(await screen.findByRole("alertdialog")).toBeVisible();
  fireEvent(window, new CustomEvent("multica:document-access", { detail: "child" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(api.deleteIssue).not.toHaveBeenCalled();
});

it.each(["actor", "access", "business"])("requires a new confirmation after a direct %s denial", async stage => {
  const user = userEvent.setup();
  const denied = Object.assign(new Error("denied"), { status: 403 });
  if (stage === "actor") api.getMe.mockResolvedValueOnce({ id: "other" });
  if (stage === "access") api.getDocumentAccess.mockRejectedValueOnce(denied);
  if (stage === "business") api.deleteIssue.mockRejectedValueOnce(denied);
  mount(<DocumentNavigator activeDocumentId="root" />);
  const submit = async () => {
    await user.click(await screen.findByRole("button", { name: "Actions for Spec" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete document" }));
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
  };
  await submit();
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  const sent = stage === "business" ? 1 : 0;
  expect(api.deleteIssue).toHaveBeenCalledTimes(sent);
  await submit();
  await waitFor(() => expect(api.deleteIssue).toHaveBeenCalledTimes(sent + 1));
});

it("checks the row owner instead of borrowing the active document's permission", async () => {
  const user = userEvent.setup();
  api.getDocumentAccess.mockResolvedValueOnce({ owner_id: "another", can_manage: false, revision: 2 });
  mount(<DocumentNavigator activeDocumentId="root" />);
  await user.click(await screen.findByRole("button", { name: "Actions for Spec" }));
  await user.click(await screen.findByRole("menuitem", { name: "Delete document" }));
  await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(api.getDocumentAccess).toHaveBeenCalledWith("child", { workspaceId: "ws-1" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  expect(api.deleteIssue).not.toHaveBeenCalled();
});

it("lets the table owner delete it from its row", async () => {
  const user = userEvent.setup();
  mount(<CollectionNavigator activeCollectionId="c1" />);
  await screen.findByRole("link", { name: /Backlog/ });
  // Assets belongs to someone else, so its archive action is unavailable.
  expect(screen.queryByRole("button", { name: "Actions for Assets" })).not.toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "Actions for Backlog" }));
  await user.click(await screen.findByRole("menuitem", { name: "Delete table" }));
  const dialog = await screen.findByRole("alertdialog", { name: "Delete “Backlog”?" });
  expect(dialog).toHaveTextContent("This cannot be undone.");

  api.listCollections.mockResolvedValue([
    { id: "c2", workspace_id: "ws-1", name: "Assets", created_by: "someone-else", project_id: null, revision: 1 },
  ]);
  await user.click(within(dialog).getByRole("button", { name: "Delete" }));
  await waitFor(() => expect(push).toHaveBeenCalledWith("/acme/collections"));
  expect(api.updateCollection).toHaveBeenCalledWith("c1", { archived: true });
  await waitFor(() =>
    expect(screen.queryByRole("link", { name: /Backlog/ })).not.toBeInTheDocument(),
  );
});

it("does not let workspace admins archive tables they do not own", async () => {
  api.listMembers.mockResolvedValue([{ user_id: "user-1", role: "admin" }]);
  mount(<CollectionNavigator />);
  await screen.findByRole("link", { name: "Assets" });
  expect(screen.queryByRole("button", { name: "Actions for Assets" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Actions for Backlog" })).toBeInTheDocument();
  expect(api.updateCollection).not.toHaveBeenCalled();
});

it("creates a table in the supplied project with icon and description", async () => {
  mount(<NewTablePopover projectId="p1" trigger={<button>New project table</button>}/>);
  fireEvent.click(screen.getByRole("button",{name:"New project table"}));
  fireEvent.change(await screen.findByRole("textbox",{name:"Table name"}),{target:{value:"Project table"}});
  expect(screen.getByRole("combobox",{name:"Project"})).toHaveValue("p1");
  fireEvent.change(screen.getByRole("textbox",{name:"Icon (emoji)"}),{target:{value:"📋"}});
  fireEvent.change(screen.getByRole("textbox",{name:"Description"}),{target:{value:"Working materials"}});
  fireEvent.click(screen.getByRole("button",{name:"Create"}));
  await waitFor(()=>expect(api.createCollection).toHaveBeenCalledWith("Project table","p1",{icon:"📋",description:"Working materials"}));
});

it("collapses document and table lists independently and restores the saved state", async () => {
  const view = mount(<><DocumentNavigator activeDocumentId="child" /><CollectionNavigator activeCollectionId="c1" /></>);
  await screen.findByText("Product");
  const buttons = screen.getAllByRole("button", { name: "Collapse panel" });
  fireEvent.click(buttons[0]!);
  expect(useDocumentPreferences.getState().navigator["ws-1"]?.documentsHidden).toBe(true);
  expect(useDocumentPreferences.getState().navigator["ws-1"]?.collectionsHidden).not.toBe(true);
  expect(screen.getByRole("button", { name: "Expand panel" })).toHaveAttribute("aria-expanded", "false");
  view.unmount();
  mount(<DocumentNavigator activeDocumentId="child" />);
  fireEvent.click(screen.getByRole("button", { name: "Expand panel" }));
  expect(useDocumentPreferences.getState().navigator["ws-1"]?.documentsHidden).toBe(false);
});

it("keeps search state while collapsed and removes hidden panel controls from navigation", async () => {
  mount(<DocumentNavigator activeDocumentId="child" />);
  const search = screen.getByRole("textbox", { name: "Search" });
  fireEvent.change(search, { target: { value: "Spec" } });
  await screen.findByRole("link", { name: "Spec" });
  const button = screen.getByRole("button", { name: "Collapse panel" });
  expect(button.parentElement).toContainElement(screen.getByRole("heading", { name: "Documents" }));
  fireEvent.click(button);
  const content = document.getElementById(button.getAttribute("aria-controls")!)!;
  expect(content).toHaveAttribute("inert");
  expect(content).toHaveAttribute("aria-hidden", "true");
  expect(search).toBeInTheDocument();
  expect(screen.queryByRole("textbox", { name: "Search" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Expand panel" }));
  expect(screen.getByRole("textbox", { name: "Search" })).toHaveValue("Spec");
  expect(content).not.toHaveAttribute("inert");
});

it.each([403, 404])("discards an older tree after a target read returns %i", async status => {
  const client = new QueryClient();
  const tree = ["documents", "ws-1", null];
  mount(<DocumentNavigator activeDocumentId="root" />, client);
  await screen.findByRole("link", { name: "Spec" });
  const old = client.getQueryData<Issue[]>(tree)!;
  let deny!: (error: unknown) => void;
  api.getDocumentAccess.mockImplementationOnce(() => new Promise((_, reject) => { deny = reject; }));
  rememberDocumentResult(client, { actor: "user-1", workspace: "ws-1", id: "child", revision: 3 });
  await waitFor(() => expect(deny).toBeDefined());
  let release!: () => void;
  const request = client.fetchQuery({
    queryKey: tree, queryFn: () => new Promise<Issue[]>(resolve => { release = () => resolve(old); }),
  }).catch(() => undefined);
  deny({ status });
  await waitFor(() => expect(screen.queryByRole("link", { name: "Spec" })).toBeNull());
  release();
  await request;
  expect(client.getQueryData(tree)).toEqual(old.filter(row => row.id !== "child"));
  expect(client.getQueryState(tree)?.fetchStatus).toBe("idle");
});

it("uses the latest tree when target verification starts after the identity check", async () => {
  const client = new QueryClient();
  const tree = ["documents", "ws-1", null];
  const target = { ...doc("new", "Created"), workspace_id: "ws-1", revision: 1 };
  api.getIssue.mockReset().mockResolvedValue(target);
  mount(<DocumentNavigator activeDocumentId="root" />, client);
  await screen.findByRole("link", { name: "Spec" });
  let resume!: () => void;
  api.getMe.mockImplementationOnce(() => new Promise(resolve => { resume = () => resolve({ id: "user-1" }); }));
  rememberDocumentResult(client, { actor: "user-1", workspace: "ws-1", id: "new", revision: 1 });
  await waitFor(() => expect(resume).toBeDefined());
  client.setQueryData<Issue[]>(tree, rows => rows?.slice());
  expect(api.getDocumentAccess).not.toHaveBeenCalled();
  resume();
  await screen.findByRole("link", { name: "Created" });
  expect(api.getDocumentAccess).toHaveBeenCalledTimes(1);
  expect(api.getIssue).toHaveBeenCalledTimes(1);
});

it.each([true, false])("waits for a list started during identity verification, contains target: %s", async published => {
  const client = new QueryClient();
  const tree = ["documents", "ws-1", null];
  const target = { ...doc("new", "Created"), workspace_id: "ws-1", revision: 1 };
  api.getIssue.mockReset().mockResolvedValue(target);
  mount(<DocumentNavigator activeDocumentId="root" />, client);
  await screen.findByRole("link", { name: "Spec" });
  const initial = client.getQueryData<Issue[]>(tree)!;
  let release!: () => void;
  rememberDocumentResult(client, { actor: "user-1", workspace: "ws-1", id: "new", revision: 1 });
  const request = client.fetchQuery({
    queryKey: tree,
    queryFn: () => new Promise<Issue[]>(resolve => {
      release = () => resolve(published ? [...initial, target] : initial.slice());
    }),
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(api.getDocumentAccess).not.toHaveBeenCalled();
  release();
  await request;
  await screen.findByRole("link", { name: "Created" });
  expect(api.getMe).toHaveBeenCalledTimes(1);
  expect(api.getDocumentAccess).toHaveBeenCalledTimes(published ? 0 : 1);
  expect(api.getIssue).toHaveBeenCalledTimes(published ? 0 : 1);
  expect(client.getQueryData(tree)).toEqual([...initial, target]);
});

it.each([true, false])("bounds immediate rechecks across missing lists, refreshed row: %s", async published => {
  const client = new QueryClient();
  const tree = ["documents", "ws-1", null];
  const target = { ...doc("new", "Created"), workspace_id: "ws-1", revision: 1 };
  const releases: Array<() => void> = [];
  api.getIssue.mockReset().mockImplementation(() => new Promise(resolve => {
    releases.push(() => resolve(target));
  }));
  mount(<DocumentNavigator activeDocumentId="root" />, client);
  await screen.findByRole("link", { name: "Spec" });
  const initial = client.getQueryData<Issue[]>(tree)!;
  rememberDocumentResult(client, { actor: "user-1", workspace: "ws-1", id: "new", revision: 1 });
  for (const i of [0, 1]) {
    await waitFor(() => expect(releases).toHaveLength(i + 1));
    client.setQueryData(tree, initial.slice());
    client.setQueryData(tree, initial.slice());
    releases[i]!();
  }
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(api.getMe).toHaveBeenCalledTimes(2);
  expect(api.getDocumentAccess).toHaveBeenCalledTimes(2);
  expect(api.getIssue).toHaveBeenCalledTimes(2);
  expect(client.getQueryData(tree)).toEqual(initial);
  expect(client.getQueryData(["issues", "ws-1", "detail", "new"])).toBeUndefined();
  client.setQueryData(tree, published ? [...initial, target] : initial.slice());
  if (!published) {
    await waitFor(() => expect(releases).toHaveLength(3));
    releases[2]!();
  }
  await screen.findByRole("link", { name: "Created" });
  expect(client.getQueryData(tree)).toEqual([...initial, target]);
  expect(api.getIssue).toHaveBeenCalledTimes(published ? 2 : 3);
  api.getIssue.mockReset();
});

it.each(["fresh", "missing", "denied", "moved", "older", "newer tree", "deleted", "switched", "new grant"])(
  "settles a twice superseded child creation from one parent list: %s",
  async scenario => {
    const client = new QueryClient();
    const tree = ["documents", "ws-1", null];
    const detail = ["issues", "ws-1", "detail", "new"];
    const receipt = { actor: "user-1", workspace: "ws-1", id: "new", revision: 2, createdUnder: "root" };
    const child = { ...doc("new", "Fresh child", "root"), kind: "doc", workspace_id: "ws-1", revision: 2 };
    const view = mount(<DocumentNavigator activeDocumentId="root" />, client);
    await screen.findByRole("link", { name: "Spec" });
    const initial = client.getQueryData<Issue[]>(tree)!;
    api.getIssue.mockReset().mockImplementation(async () => {
      client.setQueryData(tree, initial.slice());
      return { ...child, title: "Discarded" };
    });
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    api.listChildIssues.mockImplementationOnce(async () => {
      await held;
      if (scenario === "denied") throw { status: 403 };
      if (scenario === "missing") return { issues: [] };
      if (scenario === "older") return { issues: [{ ...child, revision: 1 }] };
      if (scenario === "moved") return { issues: [{ ...child, parent_issue_id: "child" }] };
      return { issues: [child] };
    });
    rememberDocumentResult(client, receipt);
    await waitFor(() => expect(api.listChildIssues).toHaveBeenCalledTimes(1));
    expect(api.listChildIssues).toHaveBeenCalledWith("root", expect.objectContaining({ workspaceId: "ws-1" }));
    expect(client.getQueryData(tree)).toEqual(initial);
    if (scenario === "newer tree") client.setQueryData(tree, initial.slice());
    if (scenario === "deleted") rememberDocumentResult(client, { ...receipt, revision: null });
    if (scenario === "switched") view.unmount();
    if (scenario === "new grant") client.setQueryData(["documents", "ws-1", "access", "new"], { revision: 4 });
    release();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(client.getQueryData(tree)).toEqual(scenario === "fresh" ? [...initial, child] : initial);
    expect(client.getQueryData(detail)).toBeUndefined();
    expect(api.getDocumentAccess).toHaveBeenCalledTimes(2);
    expect(api.getIssue).toHaveBeenCalledTimes(2);
    if (scenario === "missing") {
      // A later refresh may start a new pair of reads, but the parent
      // lookup is spent even if those reads are superseded again.
      client.setQueryData(tree, initial.slice());
      await waitFor(() => expect(api.getIssue).toHaveBeenCalledTimes(4));
      expect(client.getQueryData(tree)).toEqual(initial);
    }
    expect(api.listChildIssues).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
    api.getIssue.mockReset();
  },
);

it.each([true, false])("rechecks a missing create after a newer list, still allowed: %s", async allowed => {
  const client = new QueryClient();
  const tree = ["documents", "ws-1", null];
  const target = { ...doc("new", "Created"), workspace_id: "ws-1", revision: 1 };
  let release!: () => void;
  api.getIssue.mockReset().mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(target); }));
  mount(<DocumentNavigator activeDocumentId="root" />, client);
  await screen.findByRole("link", { name: "Spec" });
  const initial = client.getQueryData<Issue[]>(tree)!;
  rememberDocumentResult(client, { actor: "user-1", workspace: "ws-1", id: "new", revision: 1 });
  await waitFor(() => expect(release).toBeDefined());
  if (allowed) api.getIssue.mockResolvedValueOnce({ ...target, revision: 2 });
  else api.getDocumentAccess.mockRejectedValueOnce({ status: 404 });
  const published: number[] = [];
  const stop = client.getQueryCache().subscribe(() => {
    const row = client.getQueryData<Issue[]>(tree)?.find(row => row.id === "new");
    if (row) published.push(row.revision!);
  });
  client.setQueryData(tree, initial.slice());
  release();
  await waitFor(() => expect(api.getDocumentAccess).toHaveBeenCalledTimes(2));
  await new Promise(resolve => setTimeout(resolve, 0));
  stop();
  expect(published).not.toContain(1);
  const expected = allowed ? [{ ...target, revision: 2 }] : [];
  expect(client.getQueryData(tree)).toEqual([...initial, ...expected]);
  expect(client.getQueryData(["issues", "ws-1", "detail", "new"])).toEqual(expected[0]);
});

it.each(["duplicate", "delete", "removed", "refreshing", "denied", "identity"] as const)(
  "guards outstanding document reconciliation against %s",
  async scenario => {
    const client = new QueryClient();
    api.getIssue.mockReset();
    const receipt = { actor: "user-1", workspace: "ws-1", id: "child", revision: 3 };
    const target = { ...doc("child", "New child"), workspace_id: "ws-1", revision: 3 };
    const tree = ["documents", "ws-1", null];
    const detail = ["issues", "ws-1", "detail", "child"];
    mount(<DocumentNavigator activeDocumentId="root" />, client);
    await screen.findByRole("link", { name: "Spec" });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const denied = { status: 404 };
    if (scenario === "identity") api.getMe.mockRejectedValueOnce(denied);
    if (scenario === "denied") api.getDocumentAccess.mockImplementationOnce(async () => { await pending; throw denied; });
    api.getIssue.mockImplementationOnce(async () => { await pending; return target; });
    rememberDocumentResult(client, receipt);
    await waitFor(() => expect(api.getMe).toHaveBeenCalledTimes(1));
    if (scenario === "identity") {
      expect(api.getDocumentAccess).not.toHaveBeenCalled();
      expect(screen.getByRole("link", { name: "Spec" })).toBeVisible();
      return;
    }
    if (scenario === "denied") {
      await waitFor(() => expect(api.getDocumentAccess).toHaveBeenCalled());
      client.setQueryData(["documents", "ws-1", "access", "child"], { revision: 7 });
      client.setQueryData(detail, target);
      client.setQueryData(tree, [target]);
    } else {
      await waitFor(() => expect(api.getIssue).toHaveBeenCalledTimes(1));
      if (scenario === "duplicate") rememberDocumentResult(client, { ...receipt });
      if (scenario === "removed") client.setQueryData(tree, []);
      if (scenario === "refreshing") {
        const stale = client.getQueryData<Issue[]>(tree)!;
        const request = client.fetchQuery({
          queryKey: tree, staleTime: 0, queryFn: async () => { await pending; return stale; },
        }).catch(() => undefined);
        expect(client.getQueryState(tree)?.fetchStatus).toBe("fetching");
        client.setQueryData(tree, []);
        finish();
        await request;
        expect(client.getQueryState(tree)?.fetchStatus).toBe("idle");
      }
      if (scenario === "delete") {
        api.getDocumentAccess.mockRejectedValueOnce(denied);
        rememberDocumentResult(client, { ...receipt, revision: null });
        rememberDocumentResult(client, { ...receipt });
        await waitFor(() => expect(screen.queryByRole("link", { name: "Spec" })).toBeNull());
      }
    }
    finish();
    await pending;
    await new Promise(resolve => setTimeout(resolve, 0));
    const absent = scenario === "delete" || scenario === "removed" || scenario === "refreshing";
    expect(client.getQueryData(detail)).toEqual(absent ? undefined : target);
    expect(client.getQueryData<Issue[]>(tree)?.find(row => row.id === "child")).toEqual(absent ? undefined : target);
    expect(api.getIssue).toHaveBeenCalledTimes(scenario === "denied" ? 0 : 1);
  },
);
