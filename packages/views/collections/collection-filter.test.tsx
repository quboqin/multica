import { useState } from "react";
import { cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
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
