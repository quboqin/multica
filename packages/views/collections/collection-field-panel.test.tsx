import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CollectionField } from "@multica/core/collections";
import { renderWithI18n } from "../test/i18n";
import { CollectionFieldPanel } from "./collection-field-panel";
import type { CollectionCommands } from "./use-collection-commands";

const TODO = "11111111-1111-4111-8111-111111111111";
const DONE = "22222222-2222-4222-8222-222222222222";
const stage: CollectionField = {
  id: "stage",
  name: "Stage",
  type: "select",
  position: 0,
  config: {
    options: [
      { id: TODO, name: "Todo", color: "#dc2626" },
      { id: DONE, name: "Done", color: "#2563eb" },
    ],
  },
};

function commandsWith(
  overrides: Partial<
    Record<"createField" | "updateField" | "renameTitleColumn", unknown>
  > = {},
) {
  return {
    createField: { mutateAsync: vi.fn().mockResolvedValue({}), isPending: false },
    updateField: { mutateAsync: vi.fn().mockResolvedValue({}), isPending: false },
    renameTitleColumn: { mutateAsync: vi.fn().mockResolvedValue({}), isPending: false },
    ...overrides,
  } as unknown as CollectionCommands;
}

afterEach(cleanup);

describe("field panel", () => {
  it.each([ ["email", "Email"], ["url", "URL"] ])("creates a %s field from the type selector", async (type, label) => {
    const user = userEvent.setup();
    const commands = commandsWith();
    renderWithI18n(<CollectionFieldPanel open anchor={null} target={{ kind: "new" }} fieldCount={0} commands={commands} onOpenChange={vi.fn()} />);
    await user.type(screen.getByLabelText("Name"), "Contact");
    await user.click(screen.getByRole("combobox", { name: "Field type" }));
    await user.click(await screen.findByRole("option", { name: label }));
    await user.click(screen.getByRole("button", { name: "Create field" }));
    expect(commands.createField.mutateAsync).toHaveBeenCalledWith({ name: "Contact", type });
  });
  it("creates a formula with field references and preserves the draft on validation errors", async () => {
    const user = userEvent.setup();
    const commands = commandsWith();
    vi.mocked(commands.createField.mutateAsync).mockRejectedValueOnce(
      new Error("unknown or archived field"),
    );
    const onOpenChange = vi.fn();
    const quantity: CollectionField = {
      id: "quantity",
      name: "Quantity",
      type: "number",
      position: 0,
      config: { options: [] },
    };
    renderWithI18n(
      <CollectionFieldPanel
        open
        anchor={null}
        target={{ kind: "new", type: "formula" }}
        fields={[quantity]}
        fieldCount={1}
        commands={commands}
        onOpenChange={onOpenChange}
      />,
    );
    await user.type(screen.getByLabelText("Name"), "Total");
    expect(screen.getByRole("button", { name: "Create field" })).toBeDisabled();
    await user.click(
      screen.getByRole("button", { name: "Quantity" }),
    );
    expect(screen.getByLabelText("Expression")).toHaveValue("{Quantity}");
    fireEvent.change(screen.getByLabelText("Expression"), {
      target: { value: "{Quantity} * 10" },
    });
    await user.click(screen.getByRole("button", { name: "Create field" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "unknown or archived field",
    );
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Expression")).toHaveValue("{Quantity} * 10");
    await user.click(screen.getByRole("button", { name: "Create field" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(commands.createField.mutateAsync).toHaveBeenLastCalledWith({
      name: "Total",
      type: "formula",
      config: { formula: { expression: "{Quantity} * 10" } },
    });
  });

  it("preserves stable related-field bindings when editing a formula", async () => {
    const commands = commandsWith();
    const formula = { expression: "{Institution}.{Email}", lookups: { "{Institution}.{Email}": { relation_id: "relation-id", field_id: "email-id" } } };
    const field: CollectionField = { id: "formula-id", name: "Contact", type: "formula", position: 0, config: { options: [], formula } };
    renderWithI18n(<CollectionFieldPanel open anchor={null} target={{ kind: "field", field }} fields={[field]} fieldCount={1} commands={commands} onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(commands.updateField.mutateAsync).toHaveBeenCalledWith({ fieldId: field.id, patch: { config: { formula } } }));
  });

  it("creates a select field with its options from one panel", async () => {
    const user = userEvent.setup();
    const commands = commandsWith();
    const onOpenChange = vi.fn();
    renderWithI18n(
      <CollectionFieldPanel open anchor={null} target={{ kind: "new" }} fieldCount={0} commands={commands} onOpenChange={onOpenChange} />,
    );
    expect(screen.getByRole("dialog", { name: "New field" })).toBeInTheDocument();
    await user.type(screen.getByLabelText("Name"), " Stage ");
    await user.click(screen.getByRole("combobox", { name: "Field type" }));
    await user.click(await screen.findByRole("option", { name: "Select" }));
    await user.type(await screen.findByLabelText("Option 1"), "Todo");
    await user.click(screen.getByRole("button", { name: "Create field" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(commands.createField.mutateAsync).toHaveBeenCalledWith({
      name: "Stage",
      type: "select",
      config: { options: [{ name: "Todo", color: expect.any(String) }] },
    });
  });

  it("offers an existing field only the conversions that keep its values", async () => {
    renderWithI18n(
      <CollectionFieldPanel open anchor={null} target={{ kind: "field", field: stage }} fieldCount={1} commands={commandsWith()} onOpenChange={vi.fn()} />,
    );
    expect(screen.getByRole("dialog", { name: "Edit field" })).toBeInTheDocument();
    expect(screen.getByLabelText("Name")).toHaveValue("Stage");
    await userEvent.setup().click(screen.getByRole("combobox", { name: "Field type" }));
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["Select", "Multi-select"]);
  });

  it("stops at the table's field quota before asking the server", () => {
    const commands = commandsWith();
    renderWithI18n(
      <CollectionFieldPanel open anchor={null} target={{ kind: "new" }} fieldCount={50} commands={commands} onOpenChange={vi.fn()} />,
    );
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "One more" } });
    expect(screen.getByRole("button", { name: "Create field" })).toBeDisabled();
    expect(screen.getByText("50 / 50 fields")).toBeInTheDocument();
  });

  it("renames, removes and adds select options in one save", async () => {
    const commands = commandsWith();
    const onOpenChange = vi.fn();
    renderWithI18n(
      <CollectionFieldPanel open anchor={null} target={{ kind: "field", field: stage }} fieldCount={1} commands={commands} onOpenChange={onOpenChange} />,
    );
    fireEvent.change(screen.getByLabelText("Option 1"), { target: { value: "Backlog" } });
    fireEvent.click(screen.getByRole("button", { name: "Remove Done" }));
    expect(screen.getByText(/Saving clears Done/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add option" }));
    fireEvent.change(screen.getByLabelText("Option 2"), { target: { value: "Shipped" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(commands.updateField.mutateAsync).toHaveBeenCalledWith({
      fieldId: "stage",
      patch: {
        config: {
          options: [
            { id: TODO, name: "Backlog", color: "#dc2626" },
            { name: "Shipped", color: expect.any(String) },
          ],
        },
      },
    });
  });

  it("starts from the field type the caller is missing", async () => {
    const commands = commandsWith();
    renderWithI18n(
      <CollectionFieldPanel open anchor={null} target={{ kind: "new", type: "select" }} fieldCount={0} commands={commands} onOpenChange={vi.fn()} />,
    );
    expect(screen.getByRole("combobox", { name: "Field type" })).toHaveTextContent("Select");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Stage" } });
    fireEvent.change(screen.getByLabelText("Option 1"), { target: { value: "Todo" } });
    fireEvent.click(screen.getByRole("button", { name: "Create field" }));
    await waitFor(() =>
      expect(commands.createField.mutateAsync).toHaveBeenCalledWith({
        name: "Stage",
        type: "select",
        config: { options: [{ name: "Todo", color: expect.any(String) }] },
      }),
    );
  });

  it("renames the title column without offering another type", async () => {
    const commands = commandsWith();
    const onOpenChange = vi.fn();
    renderWithI18n(
      <CollectionFieldPanel open anchor={null} target={{ kind: "title", name: "", defaultName: "Name" }} fieldCount={3} commands={commands} onOpenChange={onOpenChange} />,
    );
    expect(screen.getByRole("dialog", { name: "Edit field" })).toBeInTheDocument();
    const name = screen.getByLabelText("Name");
    // An unnamed title column shows its localized default, ready to edit.
    expect(name).toHaveValue("Name");
    expect(screen.getByRole("combobox", { name: "Field type" })).toBeDisabled();
    expect(screen.getByText(/each record's title/)).toBeInTheDocument();
    // The title column is outside the field quota.
    expect(screen.queryByText("3 / 50 fields")).not.toBeInTheDocument();
    fireEvent.change(name, { target: { value: " Customer " } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(commands.renameTitleColumn.mutateAsync).toHaveBeenCalledWith("Customer");
    expect(commands.updateField.mutateAsync).not.toHaveBeenCalled();
  });

  it("returns the title column to its default when the label is cleared or typed back", async () => {
    for (const value of ["", "Name"]) {
      const commands = commandsWith();
      const { unmount } = renderWithI18n(
        <CollectionFieldPanel open anchor={null} target={{ kind: "title", name: "Customer", defaultName: "Name" }} fieldCount={0} commands={commands} onOpenChange={vi.fn()} />,
      );
      expect(screen.getByLabelText("Name")).toHaveAttribute("placeholder", "Name");
      fireEvent.change(screen.getByLabelText("Name"), { target: { value } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      // The default is never stored, so it keeps following the language.
      await waitFor(() =>
        expect(commands.renameTitleColumn.mutateAsync).toHaveBeenCalledWith(""),
      );
      unmount();
    }
  });

  it("saves nothing when the title column label did not change", async () => {
    const commands = commandsWith();
    const onOpenChange = vi.fn();
    renderWithI18n(
      <CollectionFieldPanel open anchor={null} target={{ kind: "title", name: "", defaultName: "Name" }} fieldCount={0} commands={commands} onOpenChange={onOpenChange} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(commands.renameTitleColumn.mutateAsync).not.toHaveBeenCalled();
  });

  it("creates a relation to issues, or to one of the tables", async () => {
    const user = userEvent.setup();
    const tables = [
      { id: "c-1", name: "Requirements" },
      { id: "c-2", name: "Customers" },
    ];
    for (const [choice, relation] of [
      [null, { to_type: "issue" }],
      ["Customers", { to_type: "record", collection_id: "c-2" }],
    ] as const) {
      const commands = commandsWith();
      const { unmount } = renderWithI18n(
        <CollectionFieldPanel open anchor={null} target={{ kind: "new" }} fieldCount={0} tables={tables} commands={commands} onOpenChange={vi.fn()} />,
      );
      await user.type(screen.getByLabelText("Name"), "Linked");
      // Only a relation asks what it links to.
      expect(screen.queryByRole("combobox", { name: "Link to" })).not.toBeInTheDocument();
      await user.click(screen.getByRole("combobox", { name: "Field type" }));
      await user.click(await screen.findByRole("option", { name: "Relation" }));
      const linkTo = await screen.findByRole("combobox", { name: "Link to" });
      expect(linkTo).toHaveTextContent("Issues");
      if (choice) {
        await user.click(linkTo);
        await user.click(await screen.findByRole("option", { name: choice }));
      }
      await user.click(screen.getByRole("button", { name: "Create field" }));
      await waitFor(() =>
        expect(commands.createField.mutateAsync).toHaveBeenCalledWith({
          name: "Linked",
          type: "relation",
          config: { relation },
          ...(choice ? { reverse_relation: { name: "Related records" } } : {}),
        }),
      );
      unmount();
    }
  });

  it("renames a relation but never moves its target", async () => {
    const commands = commandsWith();
    const relation: CollectionField = {
      id: "customer",
      name: "Customer",
      type: "relation",
      position: 0,
      config: { options: [], relation: { to_type: "record", collection_id: "c-2" } },
    };
    renderWithI18n(
      <CollectionFieldPanel open anchor={null} target={{ kind: "field", field: relation }} fieldCount={1} tables={[{ id: "c-2", name: "Customers" }]} commands={commands} onOpenChange={vi.fn()} />,
    );
    expect(screen.getByRole("combobox", { name: "Field type" })).toBeDisabled();
    const linkTo = screen.getByRole("combobox", { name: "Link to" });
    expect(linkTo).toBeDisabled();
    expect(linkTo).toHaveTextContent("Customers");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Client" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    // No config goes out: the server refuses any on a relation.
    await waitFor(() =>
      expect(commands.updateField.mutateAsync).toHaveBeenCalledWith({
        fieldId: "customer",
        patch: { name: "Client" },
      }),
    );
  });

  it("keeps the panel open with the server error when saving fails", async () => {
    const commands = commandsWith({
      createField: {
        mutateAsync: vi.fn().mockRejectedValue(new Error("a field with that name already exists")),
        isPending: false,
      },
    });
    const onOpenChange = vi.fn();
    renderWithI18n(
      <CollectionFieldPanel open anchor={null} target={{ kind: "new" }} fieldCount={0} commands={commands} onOpenChange={onOpenChange} />,
    );
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Status" } });
    fireEvent.click(screen.getByRole("button", { name: "Create field" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("already exists");
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});


describe("reverse relation creation", () => {
  it.each([true, false])("creates a customized reverse field when enabled=%s", async (enabled) => {
    const user = userEvent.setup();
    const commands = commandsWith();
    renderWithI18n(<CollectionFieldPanel open anchor={null} target={{ kind: "new", type: "relation" }} fieldCount={0} collectionName="Orders" tables={[{ id: "customers", name: "Customers" }]} commands={commands} onOpenChange={vi.fn()} />);
    await user.type(screen.getByLabelText("Name", { exact: true }), "Customer");
    expect(screen.queryByRole("checkbox", { name: "Create reverse relation" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("combobox", { name: "Link to" }));
    await user.click(await screen.findByRole("option", { name: /^Customers$/ }));
    const checkbox = screen.getByRole("checkbox", { name: "Create reverse relation" });
    expect(checkbox).toBeChecked();
    const reverse = screen.getByLabelText("Reverse field name");
    expect(reverse).toHaveValue("Orders");
    await user.clear(reverse);
    expect(screen.getByRole("button", { name: "Create field" })).toBeDisabled();
    await user.type(reverse, "Customer orders");
    if (!enabled) await user.click(checkbox);
    await user.click(screen.getByRole("button", { name: "Create field" }));
    expect(commands.createField.mutateAsync).toHaveBeenCalledWith({
      name: "Customer", type: "relation", config: { relation: { to_type: "record", collection_id: "customers" } },
      ...(enabled ? { reverse_relation: { name: "Customer orders" } } : {}),
    });
  });
});


describe("numeric presentation settings", () => {
  it("creates currency as a numeric field with a fixed two-place format", async () => {
    const user = userEvent.setup(); const commands = commandsWith();
    renderWithI18n(<CollectionFieldPanel open anchor={null} target={{ kind: "new" }} fieldCount={0} commands={commands} onOpenChange={vi.fn()} />);
    await user.type(screen.getByLabelText("Name", { exact: true }), "Amount");
    await user.click(screen.getByRole("combobox", { name: "Field type" }));
    await user.click(await screen.findByRole("option", { name: "Currency" }));
    expect(screen.getByRole("combobox", { name: "Decimal places" })).toBeDisabled();
    await user.click(screen.getByRole("combobox", { name: "Currency" }));
    await user.click(await screen.findByRole("option", { name: "USD" }));
    await user.click(screen.getByRole("button", { name: "Create field" }));
    expect(commands.createField.mutateAsync).toHaveBeenCalledWith({ name: "Amount", type: "number", config: { number_format: { style: "currency", currency: "USD", decimal_places: 2 } } });
  });
  it("saves formula precision with its expression and bindings", async () => {
    const user = userEvent.setup(); const commands = commandsWith();
    renderWithI18n(<CollectionFieldPanel open anchor={null} target={{ kind: "new", type: "formula" }} fieldCount={0} commands={commands} onOpenChange={vi.fn()} />);
    await user.type(screen.getByLabelText("Name", { exact: true }), "Ratio");
    await user.type(screen.getByLabelText("Expression"), "1/3");
    await user.click(screen.getByRole("combobox", { name: "Decimal places" }));
    await user.click(await screen.findByRole("option", { name: /^4$/ }));
    await user.click(screen.getByRole("button", { name: "Create field" }));
    expect(commands.createField.mutateAsync).toHaveBeenCalledWith({ name: "Ratio", type: "formula", config: { formula: { expression: "1/3" }, number_format: { style: "decimal", decimal_places: 4 } } });
  });
  it("clears numeric formatting without changing the field type", async () => {
    const user = userEvent.setup(); const commands = commandsWith();
    const field: CollectionField = { id: "n", name: "Amount", type: "number", position: 0, config: { options: [], number_format: { style: "currency", currency: "USD", decimal_places: 2 } } };
    renderWithI18n(<CollectionFieldPanel open anchor={null} target={{ kind: "field", field }} fieldCount={1} commands={commands} onOpenChange={vi.fn()} />);
    await user.click(screen.getByRole("combobox", { name: "Field type" }));
    await user.click(await screen.findByRole("option", { name: "Number" }));
    await user.click(screen.getByRole("combobox", { name: "Decimal places" }));
    await user.click(await screen.findByRole("option", { name: "Automatic" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(commands.updateField.mutateAsync).toHaveBeenCalledWith({ fieldId: "n", patch: { config: { number_format: null } } });
  });
});

it("saves and disables a date-column reminder for all current readers", async () => {
  const commands = commandsWith();
  const field: CollectionField = { id: "due", name: "Renewal", type: "date", position: 0, config: { options: [], date_reminder: { days_before: 2, time: "09:30", timezone: "Asia/Kuala_Lumpur" } } };
  renderWithI18n(<CollectionFieldPanel open anchor={null} target={{ kind: "field", field }} fieldCount={1} commands={commands} onOpenChange={vi.fn()} />);
  expect(screen.getByRole("checkbox", { name: "Date reminders" })).toBeChecked();
  expect(screen.getByText(/all current table members/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("Days before (0 = same day)"), { target: { value: "3" } });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(commands.updateField.mutateAsync).toHaveBeenLastCalledWith({ fieldId: "due", patch: { config: { date_reminder: { days_before: 3, time: "09:30", timezone: "Asia/Kuala_Lumpur" } } } }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Date reminders" }));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(commands.updateField.mutateAsync).toHaveBeenLastCalledWith({ fieldId: "due", patch: { config: { date_reminder: null } } }));
});
