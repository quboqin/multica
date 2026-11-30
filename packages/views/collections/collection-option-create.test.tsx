import { useState } from "react";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { CollectionField, CollectionRecord } from "@multica/core/collections";
import { renderWithI18n } from "../test/i18n";
import { CollectionFieldEditor } from "./collection-cell";

afterEach(cleanup);
const initial = { id: "old", name: "Existing", color: "#2563eb" };
function Harness({ multi, create }: { multi: boolean; create: (name: string) => Promise<string> }) {
  const [options, setOptions] = useState([initial]);
  const [value, setValue] = useState<unknown>(multi ? [initial.id] : null);
  const [open, setOpen] = useState(true);
  const field: CollectionField = { id: "field", name: "Tags", type: multi ? "multi_select" : "select", position: 0, config: { options } };
  const record: CollectionRecord = { id: "r", workspace_id: "w", collection_id: "c", title: "Row", fields: { field: value }, links: {}, revision: 1, created_at: "" };
  return <><output data-testid="value">{JSON.stringify(value)}</output><CollectionFieldEditor record={record} field={field} open={open} onOpenChange={setOpen} onChange={setValue} onCreateOption={async (name) => {
    const id = await create(name);
    setOptions((items) => [...items, { id, name, color: "#6b7280" }]);
    return id;
  }} /></>;
}

it.each([false, true])("creates and selects a new option, preserving existing multi values (multi=%s)", async (multi) => {
  const create = vi.fn().mockResolvedValue("new");
  renderWithI18n(<Harness multi={multi} create={create} />);
  const user = userEvent.setup();
  await user.type(screen.getByPlaceholderText("Filter..."), "New option");
  await user.click(screen.getByRole("button", { name: 'Create "New option"' }));
  expect(create).toHaveBeenCalledWith("New option");
  await waitFor(() => expect(screen.getByTestId("value")).toHaveTextContent(multi ? '["old","new"]' : '"new"'));
  if (multi) expect(screen.getByPlaceholderText("Filter...")).toBeVisible();
});

it("retains search text and supports retry after option creation fails", async () => {
  const create = vi.fn().mockRejectedValueOnce(new Error("Could not create")).mockResolvedValue("new");
  renderWithI18n(<Harness multi={false} create={create} />);
  const user = userEvent.setup();
  await user.type(screen.getByPlaceholderText("Filter..."), "Retry option");
  await user.click(screen.getByRole("button", { name: 'Create "Retry option"' }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not create");
  expect(screen.getByPlaceholderText("Filter...")).toHaveValue("Retry option");
  await user.click(screen.getByRole("button", { name: 'Create "Retry option"' }));
  await waitFor(() => expect(screen.getByTestId("value")).toHaveTextContent('"new"'));
});
