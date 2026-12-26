import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { CollectionField } from "@multica/core/collections";
import {
  DropdownMenu,
  DropdownMenuContent,
} from "@multica/ui/components/ui/dropdown-menu";
import { renderWithI18n } from "../test/i18n";
import { CollectionFieldMenu, CollectionTitleMenu } from "./collection-field-menu";
import { CollectionTable, type CollectionTableActions } from "./collection-table";
import type { CollectionCommands } from "./use-collection-commands";

const api = vi.hoisted(() => ({ listCollectionRecords: vi.fn() }));
vi.mock("@multica/core/api", () => ({ api }));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws-1" }));
// jsdom has no layout, so the real row virtualizer would render no rows.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (options: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: options.count }, (_, index) => ({
        index,
        key: index,
        start: index * 41,
        end: (index + 1) * 41,
        size: 41,
        lane: 0,
      })),
    getTotalSize: () => options.count * 41,
    measureElement: () => {},
  }),
}));

const stage: CollectionField = {
  id: "stage",
  name: "Stage",
  type: "select",
  position: 0,
  config: {
    options: [
      { id: "11111111-1111-4111-8111-111111111111", name: "Todo", color: "#dc2626" },
      { id: "22222222-2222-4222-8222-222222222222", name: "Done", color: "#2563eb" },
    ],
  },
};

const commands = {
  createRecord: { mutateAsync: vi.fn(), isPending: false },
  deleteRecord: { mutate: vi.fn() },
  moveRecord: { mutate: vi.fn(), isPending: false },
  setField: vi.fn(),
  setTitle: vi.fn(),
} as unknown as CollectionCommands;

function withQuery(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderWithI18n(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
  vi.clearAllMocks();
  api.listCollectionRecords.mockResolvedValue({
    records: [],
    total: 0,
    groups: [],
    next_cursor: null,
  });
});
afterEach(cleanup);

describe("field entry points", () => {
  const actions = (overrides: Partial<CollectionTableActions> = {}): CollectionTableActions => ({
    canManage: true,
    fieldCount: 0,
    sortBy: "",
    sortDir: "asc",
    onSort: vi.fn(),
    onGroup: vi.fn(),
    onFilter: vi.fn(),
    onHide: vi.fn(),
    onEditField: vi.fn(),
    onEditTitle: vi.fn(),
    onArchiveField: vi.fn(),
    onAddField: vi.fn(),
    onReorderField: vi.fn(),
    onOpenRecord: vi.fn(),
    ...overrides,
  });

  it("preserves a dirty cell and its baseline when live rows and column callbacks refresh", async () => {
    const field: CollectionField = { id: "value", name: "Value", type: "text", position: 0, config: { options: [] } };
    let record = { id: "live-row", title: "Row", fields: { value: "Before" }, links: {}, revision: 1, created_at: "" };
    api.listCollectionRecords.mockImplementation(async () => ({ records: [record], total: 1, groups: [], next_cursor: null }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const tree = () => (
      <QueryClientProvider client={client}>
        <CollectionTable collectionId="c-live" titleName="Name" fields={[field]} query={{}}
          commands={{ ...commands }} actions={actions()} selectedRecordId={null} />
      </QueryClientProvider>
    );
    const view = renderWithI18n(tree());
    fireEvent.click(await screen.findByRole("button", { name: "Value: Row" }));
    fireEvent.change(await screen.findByRole("textbox", { name: "Value" }), { target: { value: "Local draft" } });
    record = { ...record, title: "Moved row", fields: { value: "Remote value" }, revision: 2 };
    await act(async () => { await client.invalidateQueries(); });
    view.rerender(tree());
    const input = screen.getByRole("textbox", { name: "Value" });
    expect(input).toHaveValue("Local draft");
    fireEvent.submit(input.closest("form")!);
    expect(commands.setField).toHaveBeenCalledWith(expect.objectContaining({ id: "live-row" }), "value", "Local draft", "Before");
  });

  it("uses full server summaries in an aligned numeric footer", async () => {
    api.listCollectionRecords.mockImplementation(async (_id, query) => ({ records: [], total: 105, groups: [], next_cursor: null, ...(query.aggregate ? { sums: { amount: "12.915" } } : {}) }));
    const field: CollectionField = { id: "amount", name: "Amount", type: "number", position: 0, config: { options: [], number_format: { style: "currency", currency: "USD", decimal_places: 2 } } };
    withQuery(<CollectionTable collectionId="c-1" titleName="Name" fields={[field]} query={{ search: "Match" }} commands={commands} actions={actions()} selectedRecordId={null} />);
    await waitFor(() => expect(screen.getByText("Sum $12.92")).toBeVisible());
    expect(api.listCollectionRecords).toHaveBeenCalledWith("c-1", { search: "Match", parent_id: undefined, aggregate: true }, null, expect.anything(), "ws-1");
  });

  it("keeps pagination and group creation before totals in the same table", async () => {
    const user = userEvent.setup();
    api.listCollectionRecords.mockImplementation(async (_id, query) => ({
      records: [], total: 105, groups: [], next_cursor: query.aggregate ? null : "next",
      ...(query.aggregate ? { sums: { amount: "12" } } : {}),
    }));
    vi.mocked(commands.createRecord.mutateAsync).mockResolvedValue({} as never);
    const field: CollectionField = { id: "amount", name: "Amount", type: "number", position: 0, config: { options: [] } };
    withQuery(<CollectionTable collectionId="c-1" titleName="Name" fields={[field]} query={{ group_by: stage.id, group_key: stage.config.options[0]!.id }} newRecordFields={{ [stage.id]: stage.config.options[0]!.id }} commands={commands} actions={actions()} selectedRecordId={null} />);
    await screen.findByText("Sum 12");
    const table = screen.getByRole("table");
    const more = within(table).getByRole("button", { name: /Load more/ });
    const create = within(table).getByRole("button", { name: "New row" });
    const total = within(table).getByText("Sum 12");
    expect(more.compareDocumentPosition(create) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(create.compareDocumentPosition(total) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.click(create);
    await user.type(within(table).getByRole("textbox", { name: "New row title" }), "In this group{Enter}");
    expect(commands.createRecord.mutateAsync).toHaveBeenCalledWith({ title: "In this group", fields: { [stage.id]: stage.config.options[0]!.id } });
  });

  it("does not show an empty totals row for text-only formulas", async () => {
    api.listCollectionRecords.mockResolvedValue({ records: [{ id: "r", workspace_id: "ws-1", collection_id: "c-1", title: "Example", fields: { label: "Text" }, links: {}, revision: 1, created_at: "" }], total: 1, groups: [], sums: {}, next_cursor: null });
    const field: CollectionField = { id: "label", name: "Label", type: "formula", position: 0, config: { options: [], formula: { expression: '"Text"' } } };
    withQuery(<CollectionTable collectionId="c-1" titleName="Name" fields={[field]} query={{ search: "Text" }} commands={commands} actions={actions()} selectedRecordId={null} />);
    await screen.findByText("Text");
    expect(screen.queryByText(/^Sum /)).not.toBeInTheDocument();
    expect(screen.getByRole("table").querySelectorAll("tfoot > tr")).toHaveLength(1);
  });

  it.each(["read-only", "computed-group"])("omits group creation for %s tables", async (mode) => {
    withQuery(<CollectionTable collectionId="c-1" titleName="Name" fields={[]} query={{ group_by: "stage" }} commands={commands} actions={actions({ readOnly: mode === "read-only" })} canCreate={mode !== "computed-group"} selectedRecordId={null} />);
    await screen.findByText("No records");
    expect(screen.queryByRole("button", { name: "New row" })).not.toBeInTheDocument();
    expect(screen.getByRole("table").querySelector("tfoot")).toBeNull();
  });

  it("opens every descendant and page by default and still allows collapsing a branch", async () => {
    const record = (id: string, title: string, child_count = 0) => ({ id, title, child_count, workspace_id: "ws-1", collection_id: "c-1", fields: {}, links: {}, revision: 1, created_at: "" });
    api.listCollectionRecords.mockImplementation(async (_id, query, cursor) => ({
      records: query.parent_id === "parent"
        ? cursor ? [record("sibling", "Sibling")] : [record("child", "Child", 1)]
        : query.parent_id === "child" ? [record("grandchild", "Grandchild")]
          : [record("parent", "Parent", 2)],
      total: 2, groups: [], next_cursor: query.parent_id === "parent" && !cursor ? "page-2" : null,
    }));
    withQuery(<CollectionTable collectionId="c-1" titleName="Name" fields={[]} query={{}} commands={commands} actions={actions()} selectedRecordId={null} />);
    await screen.findByRole("button", { name: "Rename Parent" });
    await screen.findByRole("button", { name: "Rename Child" });
    await screen.findByRole("button", { name: "Rename Sibling" });
    await screen.findByRole("button", { name: "Rename Grandchild" });
    fireEvent.click(screen.getByRole("button", { name: "Collapse children of Parent" }));
    expect(screen.queryByRole("button", { name: "Rename Child" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Rename Grandchild" })).not.toBeInTheDocument();
    expect(api.listCollectionRecords).toHaveBeenCalledWith("c-1", { parent_id: "parent" }, "page-2", expect.anything(), "ws-1");
  });

  it("expands every descendant and child page in one click", async () => {
    const record = (id: string, child_count = 0) => ({ id, title: id, child_count, fields: {}, links: {}, revision: 1, created_at: "" });
    api.listCollectionRecords.mockImplementation(async (_id, query, cursor) => ({
      records: query.parent_id === "parent" ? cursor ? [record("sibling")] : [record("child", 1)] : query.parent_id === "child" ? [record("grandchild")] : [record("parent", 2)],
      total: 2, groups: [], next_cursor: query.parent_id === "parent" && !cursor ? "next" : null,
    }));
    withQuery(<CollectionTable collectionId="c-1" titleName="Name" fields={[]} query={{}} commands={commands} actions={actions()} selectedRecordId={null} />);
    await screen.findByRole("button", { name: "Rename grandchild" });
    fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
    fireEvent.click(screen.getByRole("button", { name: "Expand all" }));
    await screen.findByRole("button", { name: "Rename grandchild" });
    await screen.findByRole("button", { name: "Rename sibling" });
    fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
    expect(screen.queryByRole("button", { name: "Rename grandchild" })).not.toBeInTheDocument();
  });

  it("moves siblings with drag and keyboard, and disables movement under field sorting", async () => {
    const row = (id: string) => ({ id, title: id, fields: {}, links: {}, revision: 1, created_at: "" });
    api.listCollectionRecords.mockResolvedValue({ records: [row("A"), row("B")], total: 2, groups: [], next_cursor: null });
    withQuery(<CollectionTable collectionId="c-1" titleName="Name" fields={[]} query={{}} commands={commands} actions={actions()} selectedRecordId={null} />);
    const a = await screen.findByRole("button", { name: "Move A" });
    fireEvent.keyDown(a, { altKey: true, key: "ArrowDown" });
    expect(commands.moveRecord.mutate).toHaveBeenLastCalledWith({ recordId: "A", targetId: "B", placement: "after" });
    fireEvent.dragStart(a, { dataTransfer: { setData: vi.fn() } });
    const target = screen.getByRole("button", { name: "Move B" }).closest("tr")!;
    fireEvent.dragOver(target, { dataTransfer: {} });
    fireEvent.drop(target, { clientY: 0 });
    expect(commands.moveRecord.mutate).toHaveBeenCalledTimes(2);
    cleanup();
    withQuery(<CollectionTable collectionId="c-1" titleName="Name" fields={[]} query={{ sort_by: "title" }} commands={commands} actions={actions({ sortBy: "title" })} selectedRecordId={null} />);
    expect(await screen.findByRole("button", { name: "Move A" })).toBeDisabled();
  });

  it("finds expandable parents on unloaded root pages", async () => {
    const record = (id: string, child_count = 0) => ({ id, title: id, child_count, fields: {}, links: {}, revision: 1, created_at: "" });
    api.listCollectionRecords.mockImplementation(async (_id, query, cursor) => ({
      records: query.parent_id === "root" ? cursor ? [record("parent", 1)] : [record("flat-root")] : [record("nested")],
      total: 2, groups: [], next_cursor: query.parent_id === "root" && !cursor ? "next-root" : null,
    }));
    withQuery(<CollectionTable collectionId="c-1" titleName="Name" fields={[]} query={{}} commands={commands} actions={actions()} selectedRecordId={null} />);
    await screen.findByRole("button", { name: "Rename nested" });
    expect(api.listCollectionRecords).toHaveBeenCalledWith("c-1", { parent_id: "root" }, "next-root", expect.anything(), "ws-1");
  });

  it("preserves a new child's title on failure and expands its parent after success", async () => {
    const user = userEvent.setup();
    api.listCollectionRecords.mockResolvedValue({ records: [{ id: "parent", title: "Parent", fields: {}, links: {}, revision: 1, created_at: "" }], total: 1, groups: [], next_cursor: null });
    vi.mocked(commands.createRecord.mutateAsync).mockRejectedValueOnce(new Error("Could not save")).mockResolvedValueOnce({} as never);
    withQuery(<CollectionTable collectionId="c-1" titleName="Name" fields={[]} query={{}} commands={commands} actions={actions()} selectedRecordId={null} />);
    await user.click(await screen.findByRole("button", { name: "Add child row to Parent" }));
    await user.type(screen.getByLabelText("Record title"), "New child");
    await user.click(screen.getByRole("button", { name: "Add child row" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not save");
    expect(screen.getByLabelText("Record title")).toHaveValue("New child");
    await user.click(screen.getByRole("button", { name: "Add child row" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(commands.createRecord.mutateAsync).toHaveBeenLastCalledWith({ title: "New child", fields: undefined, parentId: "parent" });
    await waitFor(() => expect(api.listCollectionRecords).toHaveBeenCalledWith("c-1", { parent_id: "parent" }, null, expect.anything(), "ws-1"));
  });

  it("pins selection before the title in both the header and record rows", async () => {
    const record = {
      id: "r-1", workspace_id: "ws-1", collection_id: "c-1",
      title: "Oracle", fields: {}, links: {}, revision: 1, created_at: "",
    };
    api.listCollectionRecords.mockResolvedValue({
      records: [record], total: 1, groups: [], next_cursor: null,
    });
    const toggle = vi.fn();
    withQuery(
      <CollectionTable
        collectionId="c-1" titleName="Name" fields={[stage]} query={{}}
        commands={commands} actions={actions({ selection: { rows: [], toggle } })}
        selectedRecordId={null}
      />,
    );
    const checkbox = await screen.findByRole("checkbox", { name: "Select Oracle" });
    const row = checkbox.closest("tr")!;
    const header = screen.getAllByRole("columnheader");
    expect(header.map((cell) => cell.dataset.columnId)).toEqual([
      "__select", "title", "stage", "__add",
    ]);
    expect(within(row).getAllByRole("cell").map((cell) => cell.dataset.columnId))
      .toEqual(["__select", "title", "stage", "__add"]);
    expect(header[0]).toHaveStyle({ position: "sticky", left: "0px" });
    expect(header[1]).toHaveStyle({ position: "sticky", left: "44px" });
    fireEvent.click(checkbox);
    expect(toggle).toHaveBeenCalledWith(record, true);
  });

  it("spells out New field on a table with no fields and hands over its header cell", async () => {
    const tableActions = actions();
    withQuery(
      <CollectionTable
        collectionId="c-1"
        titleName="Name"
        fields={[]}
        query={{}}
        commands={commands}
        actions={tableActions}
        selectedRecordId={null}
      />,
    );
    const add = await screen.findByRole("button", { name: "New field" });
    expect(add).toHaveTextContent("New field");
    fireEvent.click(add);
    expect(tableActions.onAddField).toHaveBeenCalledTimes(1);
    const anchor = vi.mocked(tableActions.onAddField).mock.calls[0]![0];
    expect(anchor).toBe(add.closest("th"));
  });

  it("shrinks to a plus once the table has fields, and hides it from non-managers", async () => {
    const { unmount } = withQuery(
      <CollectionTable
        collectionId="c-1"
        titleName="Name"
        fields={[stage]}
        query={{}}
        commands={commands}
        actions={actions({ fieldCount: 1 })}
        selectedRecordId={null}
      />,
    );
    expect(await screen.findByRole("button", { name: "New field" })).toHaveTextContent(/^$/);
    unmount();
    withQuery(
      <CollectionTable
        collectionId="c-1"
        titleName="Name"
        fields={[stage]}
        query={{}}
        commands={commands}
        actions={actions({ fieldCount: 1, canManage: false })}
        selectedRecordId={null}
      />,
    );
    await screen.findByRole("button", { name: "Stage" });
    expect(screen.queryByRole("button", { name: "New field" })).not.toBeInTheDocument();
  });

  it("renames the title column from its own header menu", async () => {
    const user = userEvent.setup();
    const tableActions = actions();
    withQuery(
      <CollectionTable
        collectionId="c-1"
        titleName="Customer"
        fields={[stage]}
        query={{}}
        commands={commands}
        actions={tableActions}
        selectedRecordId={null}
      />,
    );
    const header = await screen.findByRole("button", { name: "Customer" });
    await user.click(header);
    await user.click(await screen.findByRole("menuitem", { name: /Edit field/ }));
    expect(tableActions.onEditTitle).toHaveBeenCalledWith(header.closest("th"));
  });

  it("keeps the title column to renaming and sorting", () => {
    const onSort = vi.fn();
    const { unmount } = renderWithI18n(
      <DropdownMenu open>
        <DropdownMenuContent>
          <CollectionTitleMenu name="Customer" canManage onEdit={vi.fn()} onSort={onSort} />
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    expect(screen.getByRole("menuitem", { name: /Edit field/ })).toHaveTextContent("Text");
    expect(screen.queryByRole("menuitem", { name: /Archive|Hide|Filter|Group/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Descending" }));
    expect(onSort).toHaveBeenCalledWith("desc");
    unmount();
    renderWithI18n(
      <DropdownMenu open>
        <DropdownMenuContent>
          <CollectionTitleMenu name="Customer" canManage={false} onEdit={vi.fn()} onSort={vi.fn()} />
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    expect(screen.queryByRole("menuitem", { name: /Edit field/ })).not.toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "Ascending" })).toBeInTheDocument();
  });

  it.each(["relation", "formula"])("allows grouping and filtering %s fields while keeping sorting hidden", async (type) => {
    const user = userEvent.setup();
    const relation: CollectionField = {
      id: "tasks",
      name: "Implementation",
      type,
      position: 1,
      config: type === "relation" ? { options: [], relation: { to_type: "issue", collection_id: "" } } : { options: [], formula: { expression: "1" } },
    };
    const tableActions = actions({ fieldCount: 1 });
    withQuery(
      <CollectionTable
        collectionId="c-1"
        titleName="Name"
        fields={[relation]}
        query={{}}
        commands={commands}
        actions={tableActions}
        selectedRecordId={null}
      />,
    );
    await user.click(await screen.findByRole("button", { name: "Implementation" }));
    expect(await screen.findByRole("menuitem", { name: /Group by this field/ })).toBeVisible();
    expect(await screen.findByRole("menuitem", { name: /Edit field/ })).toHaveTextContent(type === "relation" ? "Relation" : "Formula");
    expect(screen.queryByRole("menuitem", { name: /Ascending|Descending/ })).not.toBeInTheDocument();
    const filterAction = screen.getByRole("menuitem", { name: "Filter by this field" });
    await user.click(filterAction);
    expect(tableActions.onFilter).toHaveBeenCalledWith("tasks");
    await waitFor(() => expect(filterAction).not.toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "Implementation" }));
    await user.click(await screen.findByRole("menuitem", { name: "Hide in this view" }));
    expect(tableActions.onHide).toHaveBeenCalledWith("tasks");
  });

  it("opens one Edit field entry from the column menu", () => {
    const onEdit = vi.fn();
    renderWithI18n(
      <DropdownMenu open>
        <DropdownMenuContent>
          <CollectionFieldMenu
            field={stage}
            fieldCount={1}
            canManage
            onEdit={onEdit}
            onSort={vi.fn()}
            onFilter={vi.fn()}
            onHide={vi.fn()}
            onArchive={vi.fn()}
          />
        </DropdownMenuContent>
      </DropdownMenu>,
    );
    const item = screen.getByRole("menuitem", { name: /Edit field/ });
    expect(item).toHaveTextContent("Select · 2 options");
    fireEvent.click(item);
    expect(onEdit).toHaveBeenCalledTimes(1);
  });
});
