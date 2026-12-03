import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test("keeps option grouping visible while a long field list scrolls", async ({ page }, info) => {
  test.setTimeout(180000);
  await page.setViewportSize({ width: 1560, height: 708 });
  const api = await createTestApi();
  try {
    const table = await api.createCollection("Grouping menu with 15 fields");
    const root = `/api/collections/${table.id}`;
    const tags = await api.cortexRequest(`${root}/fields`, "POST", {
      name: "Type", type: "multi_select", config: { options: [{ name: "Design", color: "#2563eb" }] },
    });
    expect(tags.status).toBe(201);
    for (let index = 1; index <= 13; index++) {
      const field = await api.cortexRequest(`${root}/fields`, "POST", { name: `Field ${index}`, type: "text" });
      expect(field.status).toBe(201);
    }
    const record = await api.cortexRequest(`${root}/records`, "POST", {
      title: "Grouping visibility example", fields: { [tags.body.id]: [tags.body.config.options[0].id] },
    });
    expect(record.status).toBe(201);
    const slug = await loginAsDefault(page);
    await page.goto(`/${slug}/collections/${table.id}`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Group", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "Type", exact: true }).click();
    const toggle = page.getByRole("checkbox", { name: "Group by individual options" });
    for (const size of [{ width: 1560, height: 708 }, { width: 1280, height: 480 }]) {
      await page.setViewportSize(size);
      await page.screenshot({ path: info.outputPath(`grouping-many-fields-${size.width}x${size.height}.png`), animations: "disabled" });
      await expect(toggle).toBeInViewport({ ratio: 1 });
      await page.getByRole("menuitemradio", { name: "Field 13", exact: true }).scrollIntoViewIfNeeded();
      await expect(page.getByRole("menuitemradio", { name: "Field 13", exact: true })).toBeInViewport({ ratio: 1 });
      await expect(toggle).toBeInViewport({ ratio: 1 });
    }
    await toggle.check();
    await expect(toggle).toBeChecked();
    await expect(page.getByText(/overall totals count each record once/)).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath("grouping-many-fields-enabled.png"), animations: "disabled" });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("heading", { name: "Design 1", exact: true })).toBeVisible();
  } finally { await api.cleanup(); }
});

test("groups one record by each option, syncs edits, saves views and preserves other choices on board moves", async ({ page }, info) => {
  test.setTimeout(180000);
  await page.setViewportSize({ width: 1700, height: 1050 });
  const api = await createTestApi();
  try {
    const table = await api.createCollection("Option grouping acceptance");
    const root = `/api/collections/${table.id}`;
    const create = async (path: string, body: unknown) => {
      const response = await api.cortexRequest(`${root}/${path}`, "POST", body);
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      return response.body;
    };
    const tags = await create("fields", { name: "Tags", type: "multi_select", config: { options: [
      { name: "Research", color: "#2563eb" }, { name: "Design", color: "#16a34a" }, { name: "Delivery", color: "#ca8a04" },
    ] } });
    const amount = await create("fields", { name: "Budget", type: "number", config: { number_format: { style: "currency", currency: "USD" } } });
    const [a, b, c] = tags.config.options.map((option: { id: string }) => option.id);
    const shared = await create("records", { title: "Shared project", fields: { [tags.id]: [a, b], [amount.id]: 100 } });
    await create("records", { title: "Research project", fields: { [tags.id]: [a], [amount.id]: 20 } });
    await create("records", { title: "Unassigned project", fields: { [amount.id]: 5 } });
    const slug = await loginAsDefault(page);
    await page.goto(`/${slug}/collections/${table.id}`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Group", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "Tags", exact: true }).click();
    await page.keyboard.press("Escape");
    const instances = page.locator(`[data-collection-record="${shared.id}"]`);
    await expect(instances).toHaveCount(1);
    await page.screenshot({ path: info.outputPath("combination-grouping.png"), animations: "disabled" });
    await page.getByRole("button", { name: /Group\s*Tags/ }).click();
    await page.getByRole("checkbox", { name: "Group by individual options" }).check();
    await expect(page.getByText(/overall totals count each record once/)).toBeVisible();
    await page.screenshot({ path: info.outputPath("option-grouping-setting.png"), animations: "disabled" });
    await page.keyboard.press("Escape");
    await expect(instances).toHaveCount(2);
    const group = (key: string) => page.locator(`[data-collection-group="${key}"]`);
    await expect(group(a).getByRole("heading", { level: 2 })).toHaveAttribute("aria-label", "Research 2");
    await expect(group(b).getByRole("heading", { level: 2 })).toHaveAttribute("aria-label", "Design 1");
    await expect(page.getByText("3 rows · 3 loaded", { exact: true })).toBeVisible();
    await group(a).getByRole("button", { name: "Rename Shared project", exact: true }).click();
    const title = group(a).getByRole("textbox", { name: "Title of Shared project", exact: true });
    await title.fill("Shared project updated");
    await title.press("Enter");
    await expect(page.getByRole("button", { name: "Rename Shared project updated", exact: true })).toHaveCount(2);
    await expect(group(a).locator("tfoot")).toContainText("Sum $120.00");
    await expect(group(b).locator("tfoot")).toContainText("Sum $100.00");
    const selection = page.getByRole("checkbox", { name: "Select Shared project updated", exact: true });
    await selection.first().check();
    await expect(selection.nth(1)).toBeChecked();
    await selection.nth(1).uncheck();
    await expect(selection.first()).not.toBeChecked();
    await page.screenshot({ path: info.outputPath("shared-record-in-two-groups.png"), animations: "disabled" });
    await group(b).getByRole("button", { name: "Move group Design", exact: true }).press("Alt+ArrowUp");
    await expect(page.locator("[data-collection-group]").first()).toHaveAttribute("data-collection-group", b);
    await page.getByRole("button", { name: "Save view", exact: true }).click();
    await page.getByRole("textbox", { name: "View name", exact: true }).fill("By individual option");
    await page.getByRole("button", { name: "Save view", exact: true }).last().click();
    await expect(page.getByRole("tab", { name: "By individual option", exact: true })).toBeVisible();
    await page.evaluate(() => localStorage.removeItem("data-view-preferences"));
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("tab", { name: "By individual option", exact: true }).click();
    await expect(instances).toHaveCount(2);
    await expect(page.locator("[data-collection-group]").first()).toHaveAttribute("data-collection-group", b);
    await page.getByRole("radio", { name: "Board", exact: true }).click();
    await expect(group(a).locator(`[data-collection-record="${shared.id}"]`)).toBeVisible();
    await group(a).locator(`[data-collection-record="${shared.id}"]`).dragTo(group(c));
    await expect(group(a).locator(`[data-collection-record="${shared.id}"]`)).toHaveCount(0);
    await expect(group(b).locator(`[data-collection-record="${shared.id}"]`)).toHaveCount(1);
    await expect(group(c).locator(`[data-collection-record="${shared.id}"]`)).toHaveCount(1);
    expect((await api.cortexRequest(`${root}/records?record_id=${shared.id}`)).body.records[0].fields[tags.id].sort()).toEqual([b, c].sort());
    await page.screenshot({ path: info.outputPath("option-board-preserves-memberships.png"), animations: "disabled" });
    await expect(group("__none__")).toContainText("Dropping here clears all selected options.");
    await group(c).locator(`[data-collection-record="${shared.id}"]`).dragTo(group(b));
    await expect(instances).toHaveCount(1);
    expect((await api.cortexRequest(`${root}/records?record_id=${shared.id}`)).body.records[0].fields[tags.id]).toEqual([b]);
    await group(b).locator(`[data-collection-record="${shared.id}"]`).dragTo(group("__none__"));
    await expect(group("__none__").locator(`[data-collection-record="${shared.id}"]`)).toHaveCount(1);
    expect((await api.cortexRequest(`${root}/records/${shared.id}/fields/${tags.id}`, "PUT", { value: [a, b] })).status).toBe(200);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("tab", { name: "By individual option", exact: true }).click();
    await page.getByRole("radio", { name: "Table", exact: true }).click();
    await expect(instances).toHaveCount(2);
    await group(a).getByRole("button", { name: "Rename Shared project updated", exact: true }).click({ button: "right" });
    await expect(page.getByText("Moving this record to trash removes it from every group.", { exact: true })).toBeVisible();
    await page.getByRole("menuitem", { name: "Move to trash", exact: true }).click();
    await expect(instances).toHaveCount(0);
    const final = await api.cortexRequest(`${root}/records`);
    expect(final.body.total).toBe(2);
    expect(final.body.records.some((record: { id: string }) => record.id === shared.id)).toBe(false);
  } finally { await api.cleanup(); }
});
