import { useState } from "react";
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import type { CollectionField } from "@multica/core/collections";
import { renderWithI18n } from "../test/i18n";
import { GroupPopover } from "./collection-view-bar";

afterEach(cleanup);
function Harness({ type = "multi_select" }: { type?: string }) {
  const [groupMode, setGroupMode] = useState<"values" | "options">("values");
  const field: CollectionField = { id: "tags", name: "Tags", type, position: 0, config: { options: [] } };
  return <GroupPopover fields={[field]} groupBy="tags" onChange={() => undefined} groupMode={groupMode} onModeChange={setGroupMode} />;
}
it("offers option grouping as an opt-in setting and explains overlapping totals", async () => {
  renderWithI18n(<Harness />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /Group\s*Tags/ }));
  const toggle = screen.getByRole("checkbox", { name: "Group by individual options" });
  expect(toggle).not.toBeChecked();
  await user.click(toggle);
  expect(toggle).toBeChecked();
  expect(screen.getByText(/overall totals count each record once/)).toBeVisible();
  await user.click(toggle);
  expect(toggle).not.toBeChecked();
});
it("keeps the option grouping setting out of single-select groups", async () => {
  renderWithI18n(<Harness type="select" />);
  await userEvent.setup().click(screen.getByRole("button", { name: /Group\s*Tags/ }));
  expect(screen.queryByRole("checkbox", { name: "Group by individual options" })).not.toBeInTheDocument();
});

it("updates the setting when switching grouping fields and preserves the selected mode", async () => {
  function SwitchingFields() {
    const [groupBy, setGroupBy] = useState("");
    const [groupMode, setGroupMode] = useState<"values" | "options">("values");
    const fields: CollectionField[] = [
      { id: "tags", name: "Tags", type: "multi_select", position: 0, config: { options: [] } },
      { id: "status", name: "Status", type: "select", position: 1, config: { options: [] } },
    ];
    return <GroupPopover fields={fields} groupBy={groupBy} onChange={setGroupBy} groupMode={groupMode} onModeChange={setGroupMode} />;
  }
  renderWithI18n(<SwitchingFields />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Group", exact: true }));
  expect(screen.queryByRole("checkbox", { name: "Group by individual options" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("menuitemradio", { name: "Tags", exact: true }));
  const toggle = screen.getByRole("checkbox", { name: "Group by individual options" });
  expect(toggle).not.toBeChecked();
  await user.click(toggle);
  expect(toggle).toBeChecked();
  await user.click(screen.getByRole("menuitemradio", { name: "Status", exact: true }));
  expect(screen.queryByRole("checkbox", { name: "Group by individual options" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("menuitemradio", { name: "Tags", exact: true }));
  expect(screen.getByRole("checkbox", { name: "Group by individual options" })).toBeChecked();
});
