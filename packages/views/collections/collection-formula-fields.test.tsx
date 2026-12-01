import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { CollectionField } from "@multica/core/collections";
import { renderWithI18n } from "../test/i18n";
import { CollectionFormulaFields } from "./collection-formula-fields";

const api = vi.hoisted(() => ({ getCollection: vi.fn() }));
vi.mock("@multica/core/api", () => ({ api }));
vi.mock("@multica/core/hooks", () => ({ useWorkspaceId: () => "ws" }));
afterEach(() => { cleanup(); vi.resetAllMocks(); });

const relation: CollectionField = { id: "relation", name: "Institution", type: "relation", position: 0, config: { options: [], relation: { to_type: "record", collection_id: "directory" } } };
const email: CollectionField = { id: "email", name: "Email", type: "email", position: 0, config: { options: [] } };

function mount(onInsert: (reference: string) => void) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = renderWithI18n(<QueryClientProvider client={client}><CollectionFormulaFields fields={[relation, email]} onInsert={onInsert} /></QueryClientProvider>);
  return { ...view, client };
}

it("inserts local Email and related fields through workspace-scoped queries", async () => {
  const user = userEvent.setup();
  api.getCollection.mockResolvedValue({ collection: { title_name: "Institution name" }, fields: [email, { ...relation, id: "nested" }] });
  const insert = vi.fn();
  mount(insert);
  await user.click(screen.getByRole("button", { name: "Email" }));
  expect(insert).toHaveBeenLastCalledWith("{Email}");
  expect(api.getCollection).not.toHaveBeenCalled();
  await user.click(screen.getByRole("combobox", { name: "Related table fields" }));
  await user.click(await screen.findByRole("option", { name: "Institution" }));
  await user.click(await screen.findByRole("button", { name: "Institution.Email" }));
  expect(insert).toHaveBeenLastCalledWith("{Institution}.{Email}");
  expect(api.getCollection).toHaveBeenCalledWith("directory", expect.objectContaining({ workspaceId: "ws" }));
  await user.click(screen.getByRole("button", { name: "Institution.Institution name" }));
  expect(insert).toHaveBeenLastCalledWith("{Institution}.{title}");
  expect(screen.queryByRole("button", { name: "Institution.Institution" })).not.toBeInTheDocument();
});

it("retries an unavailable related table", async () => {
  const user = userEvent.setup();
  api.getCollection.mockRejectedValueOnce(new Error("not found")).mockResolvedValueOnce({ collection: { title_name: "" }, fields: [email] });
  mount(vi.fn());
  await user.click(screen.getByRole("combobox", { name: "Related table fields" }));
  await user.click(await screen.findByRole("option", { name: "Institution" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Related table is unavailable.");
  expect(screen.queryByRole("button", { name: "Institution.Email" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: /retry/i }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Institution.Email" })).toBeVisible());
});


it("hides cached field choices when a target becomes unavailable", async () => {
  const user = userEvent.setup();
  api.getCollection.mockResolvedValueOnce({ collection: { title_name: "" }, fields: [email] }).mockRejectedValue(new Error("not found"));
  const { client } = mount(vi.fn());
  await user.click(screen.getByRole("combobox", { name: "Related table fields" }));
  await user.click(await screen.findByRole("option", { name: "Institution" }));
  expect(await screen.findByRole("button", { name: "Institution.Email" })).toBeVisible();
  await act(async () => { await client.invalidateQueries(); });
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Institution.Email" })).not.toBeInTheDocument();
});
