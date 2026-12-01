import { useState } from "react";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { CollectionField } from "@multica/core/collections";
import type { DataViewFilter } from "@multica/core/data-source";
import { renderWithI18n } from "../test/i18n";
import { FilterPopover, filtersToProperties } from "./collection-view-bar";

afterEach(cleanup);

it.each(["select", "multi_select", "checkbox"])("offers explicit empty values for %s equality and inequality", async (type) => {
  const user = userEvent.setup();
  const field: CollectionField = { id: "device", name: "Device", type, position: 0, config: { options: [{ id: "phone", name: "Phone", color: "#000000" }] } };
  function Harness() {
    const [filters, setFilters] = useState<DataViewFilter[]>([{ field: "device", op: "neq", value: "" }]);
    return <><FilterPopover fields={[field]} filters={filters} onChange={setFilters} open onOpenChange={() => {}} /><output aria-label="Query">{JSON.stringify(filtersToProperties(filters, [field]))}</output></>;
  }
  renderWithI18n(<Harness />);
  await user.click(screen.getByRole("combobox", { name: "Filter value" }));
  await user.click(await screen.findByRole("option", { name: "Empty" }));
  expect(screen.getByRole("combobox", { name: "Operator" })).toHaveTextContent("Does not equal");
  await waitFor(() => expect(screen.getByLabelText("Query")).toHaveTextContent('{"device":[{"op":"not_empty"}]}'));
  await user.click(screen.getByRole("combobox", { name: "Operator" }));
  await user.click(await screen.findByRole("option", { name: "is" }));
  expect(screen.getByLabelText("Query")).toHaveTextContent('{"device":[{"op":"is_empty"}]}');
});


it("offers relation and formula fields in the filter field selector", async () => {
  const fields: CollectionField[] = [
    { id: "institution", name: "Institution", type: "relation", position: 0, config: { options: [], relation: { to_type: "issue", collection_id: "" } } },
    { id: "emails", name: "Contact emails", type: "formula", position: 1, config: { options: [], formula: { expression: "1" } } },
  ];
  renderWithI18n(<FilterPopover fields={fields} filters={[]} onChange={() => {}} open onOpenChange={() => {}} />);
  expect(screen.getByRole("button", { name: "Add filter" })).toBeEnabled();
});


it("lets an existing formula condition switch to a relation condition", async () => {
  const user = userEvent.setup();
  const fields: CollectionField[] = [
    { id: "institution", name: "Institution", type: "relation", position: 0, config: { options: [], relation: { to_type: "issue", collection_id: "" } } },
    { id: "emails", name: "Contact emails", type: "formula", position: 1, config: { options: [], formula: { expression: "1" } } },
  ];
  const onChange = vi.fn();
  renderWithI18n(<FilterPopover fields={fields} filters={[{ field: "emails", op: "contains", value: "example" }]} onChange={onChange} open onOpenChange={() => {}} />);
  await user.click(screen.getByRole("combobox", { name: "Field name" }));
  expect(await screen.findByRole("option", { name: "Contact emails" })).toBeVisible();
  await user.click(screen.getByRole("option", { name: "Institution" }));
  expect(onChange).toHaveBeenCalledWith([{ field: "institution", op: "exact", value: "" }]);
});
