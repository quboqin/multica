import { useState } from "react";
import { cleanup, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it } from "vitest";
import type { DataViewRowHeight } from "@multica/core/data-source";
import { renderWithI18n } from "../test/i18n";
import { RowHeightMenu } from "./collection-view-bar";

afterEach(cleanup);
function Harness() {
  const [height, setHeight] = useState<DataViewRowHeight>("low");
  return <><output>{height}</output><RowHeightMenu value={height} onChange={setHeight} /></>;
}
it("offers four row heights and retains the selected height when reopened", async () => {
  renderWithI18n(<Harness />);
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: "Row height" }));
  expect((await screen.findAllByRole("menuitemradio")).map((item) => item.textContent)).toEqual(["Low", "Medium", "High", "Extra high"]);
  expect(screen.getByRole("menuitemradio", { name: "Low" })).toHaveAttribute("aria-checked", "true");
  await user.click(screen.getByRole("menuitemradio", { name: "High" }));
  expect(screen.getByRole("status")).toHaveTextContent("high");
  await user.click(screen.getByRole("button", { name: "Row height" }));
  expect(await screen.findByRole("menuitemradio", { name: "High" })).toHaveAttribute("aria-checked", "true");
});
