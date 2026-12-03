import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { CollectionField, CollectionRecord } from "@multica/core/collections";
import { renderWithI18n } from "../test/i18n";
import { CollectionFieldEditor } from "./collection-cell";

afterEach(cleanup);
const option = { id: "old", name: "Existing", color: "#2563eb" };
const record: CollectionRecord = { id: "r", workspace_id: "w", collection_id: "c", title: "Row", fields: {}, links: {}, revision: 1, created_at: "" };
function Editor({ multi, remove, readOnly = false }: { multi: boolean; remove: (id: string) => Promise<unknown>; readOnly?: boolean }) {
  const field: CollectionField = { id: "field", name: "Tags", type: multi ? "multi_select" : "select", position: 0, config: { options: [option] } };
  return <CollectionFieldEditor field={field} record={record} open onOpenChange={vi.fn()} onChange={vi.fn()} onDeleteOption={remove} readOnly={readOnly} />;
}
it.each([false, true])("confirms option deletion and retains the dialog for retry after failure (multi=%s)", async (multi) => {
  const remove = vi.fn().mockRejectedValueOnce(new Error("Could not delete")).mockResolvedValue(undefined);
  renderWithI18n(<Editor multi={multi} remove={remove} />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Remove Existing" }));
  expect(remove).not.toHaveBeenCalled();
  expect(screen.getByRole("alertdialog")).toHaveTextContent("every record");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(remove).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Remove Existing" }));
  await user.click(screen.getByRole("button", { name: "Delete option" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not delete");
  expect(screen.getByRole("alertdialog")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Delete option" }));
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  expect(remove).toHaveBeenLastCalledWith("old");
});
it("hides catalog deletion for a read-only cell", () => {
  renderWithI18n(<Editor multi={false} remove={vi.fn()} readOnly />);
  expect(screen.queryByRole("button", { name: "Remove Existing" })).not.toBeInTheDocument();
});
