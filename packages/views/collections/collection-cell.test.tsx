import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { renderWithI18n } from "../test/i18n";
import { CollectionFieldEditor, RecordValue } from "./collection-cell";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it.each([ ["email", "person@example.com", "email"], ["url", "https://example.com/path", "text"] ])("edits a %s field with the shared property editor", (type, value, inputType) => {
  const onChange = vi.fn();
  const onOpenChange = vi.fn();
  renderWithI18n(<CollectionFieldEditor
    record={{ id: "r", workspace_id: "w", collection_id: "c", title: "Row", fields: {}, links: {}, revision: 1, created_at: "" }}
    field={{ id: "contact", name: "Contact", type, config: { options: [] }, position: 0 }}
    open onOpenChange={onOpenChange} onChange={onChange}
  />);
  const input = screen.getByLabelText("Contact");
  expect(input).toHaveAttribute("type", inputType);
  fireEvent.change(input, { target: { value } });
  fireEvent.submit(input.closest("form")!);
  expect(onChange).toHaveBeenCalledWith(value, null);
  expect(onOpenChange).toHaveBeenCalledWith(false);
});


it("renders related numeric and boolean formula results without dropping zero or false", () => {
  renderWithI18n(<RecordValue
    record={{ id: "r", workspace_id: "w", collection_id: "c", title: "Row", fields: { computed: [0, false, null, "Contact"] }, links: {}, revision: 1, created_at: "" }}
    field={{ id: "computed", name: "Computed", type: "formula", config: { options: [] }, position: 0 }}
  />);
  expect(screen.getByText("0, false, Contact")).toHaveAttribute("title", "0, false, Contact");
});

it.each(["number", "formula"])("renders %s with its configured numeric format", (type) => {
  renderWithI18n(<RecordValue
    record={{ id: "r", workspace_id: "w", collection_id: "c", title: "Row", fields: { amount: 1234.56789 }, links: {}, revision: 1, created_at: "" }}
    field={{ id: "amount", name: "Amount", type, config: { options: [], number_format: { style: "decimal", decimal_places: 3 } }, position: 0 }}
  />);
  expect(screen.getByText("1234.568")).toBeInTheDocument();
});
