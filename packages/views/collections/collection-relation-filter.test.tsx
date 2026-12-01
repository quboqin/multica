import { act, cleanup, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { CollectionField } from "@multica/core/collections";
import { renderWithI18n } from "../test/i18n";
import { RelationFilterValue } from "./collection-relation-filter";

const api = vi.hoisted(() => ({ listCollectionRecords: vi.fn(), searchIssues: vi.fn(), getIssue: vi.fn() }));
vi.mock("@multica/core/api", () => ({ api }));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws" }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });
const field: CollectionField = { id: "relation", name: "Institution", type: "relation", position: 0, config: { options: [], relation: { to_type: "record", collection_id: "directory" } } };
function mount(value: unknown = "", inputField = field) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onChange = vi.fn();
  renderWithI18n(<QueryClientProvider client={client}><RelationFilterValue field={inputField} value={value} onChange={onChange} /></QueryClientProvider>);
  return { client, onChange };
}

it("chooses a record target by label and can select Empty without writing links", async () => {
  const user = userEvent.setup();
  api.listCollectionRecords.mockResolvedValue({ records: [{ id: "north", title: "Example North" }] });
  const { onChange } = mount();
  await user.click(screen.getByRole("button", { name: "Filter value" }));
  await user.click(await screen.findByRole("button", { name: "Example North" }));
  expect(onChange).toHaveBeenLastCalledWith("north");
  await user.click(screen.getByRole("button", { name: "Filter value" }));
  await user.click(screen.getByRole("button", { name: "Empty" }));
  expect(onChange).toHaveBeenLastCalledWith(null);
  expect(api.listCollectionRecords).toHaveBeenCalledWith("directory", {}, null, expect.any(AbortSignal), "ws");
});

it("restores a saved target label and hides it after access is lost", async () => {
  api.listCollectionRecords.mockResolvedValueOnce({ records: [{ id: "saved", title: "Example saved" }] }).mockRejectedValue(new Error("not found"));
  const { client } = mount("saved");
  expect(await screen.findByText("Example saved")).toBeVisible();
  await act(async () => { await client.invalidateQueries(); });
  await waitFor(() => expect(screen.getByRole("button", { name: "Filter value" })).toHaveTextContent("Unavailable value"));
  expect(screen.queryByText("Example saved")).not.toBeInTheDocument();
});

it("searches task targets after typing and selects the task identity", async () => {
  const user = userEvent.setup();
  api.searchIssues.mockResolvedValue({ issues: [{ id: "task", identifier: "EX-1", title: "Example task" }] });
  const { onChange } = mount("", { ...field, config: { options: [], relation: { to_type: "issue", collection_id: "" } } });
  await user.click(screen.getByRole("button", { name: "Filter value" }));
  expect(screen.getByText("Type to search issues")).toBeVisible();
  expect(api.searchIssues).not.toHaveBeenCalled();
  await user.type(screen.getByPlaceholderText("Search Issues…"), "Example");
  await user.click(await screen.findByRole("button", { name: /EX-1 Example task/ }));
  expect(onChange).toHaveBeenCalledWith("task");
  expect(api.searchIssues).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: "ws", include_closed: true, kind: "task" }));
});

it("retries a failed target search without stale options", async () => {
  const user = userEvent.setup();
  api.listCollectionRecords.mockRejectedValueOnce(new Error("not found")).mockResolvedValue({ records: [{ id: "north", title: "Example North" }] });
  mount();
  await user.click(screen.getByRole("button", { name: "Filter value" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Deleted or unavailable");
  await user.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("button", { name: "Example North" })).toBeVisible();
});
