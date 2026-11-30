import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test("defaults to expanded trees, fills title cells, filters select blanks and saves dragged group order", async ({ page }, info) => {
  test.setTimeout(180000);
  page.setDefaultTimeout(15000);
  const api = await createTestApi();
  try {
    const table = await api.createCollection("Collection v0.9.4 acceptance");
    const root = `/api/collections/${table.id}`;
    const create = async (path: string, body: unknown) => {
      const result = await api.cortexRequest(`${root}/${path}`, "POST", body);
      expect(result.status).toBe(201);
      return result.body;
    };
    const device = await create("fields", { name: "Device", type: "select", config: { options: [{ name: "Watch", color: "#2563eb" }, { name: "Phone", color: "#dc2626" }] } });
    const [watch, phone] = device.config.options;
    const parent = await create("records", { title: "Ultra Mobile", fields: { [device.id]: phone.id } });
    const child = await create("records", { title: "12025550100", parent_id: parent.id, fields: { [device.id]: phone.id } });
    await create("records", { title: "12025550101", fields: { [device.id]: watch.id } });
    await create("records", { title: "Empty device" });
    await create("records", { title: "Grandchild", parent_id: child.id });
    const slug = await loginAsDefault(page);
    await page.goto(`/${slug}/collections/${table.id}`, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("button", { name: "Rename Grandchild", exact: true })).toBeVisible();
    const title = page.getByRole("button", { name: "Rename 12025550100", exact: true });
    await expect(title).toBeVisible();
    expect(await title.evaluate((element) => element.clientWidth >= element.scrollWidth)).toBe(true);
    await page.getByRole("button", { name: "Collapse all", exact: true }).click();
    await expect(title).toHaveCount(0);
    await page.getByRole("button", { name: "Expand all", exact: true }).click();
    await expect(title).toBeVisible();
    await page.screenshot({ path: info.outputPath("collection-default-expanded-width.png"), fullPage: true });

    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await page.getByRole("button", { name: "Add filter", exact: true }).click();
    await page.getByRole("combobox", { name: "Operator", exact: true }).click();
    await page.getByRole("option", { name: "Does not equal", exact: true }).click();
    await page.getByRole("combobox", { name: "Filter value", exact: true }).click();
    await page.getByRole("option", { name: "Empty", exact: true }).click();
    await page.screenshot({ path: info.outputPath("collection-select-not-empty.png"), fullPage: true });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Rename Empty device", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Rename Ultra Mobile", exact: true })).toBeVisible();
    await page.getByRole("button", { name: /^Filter 1$/ }).click();
    await page.getByRole("button", { name: "Remove filter on Device", exact: true }).click();
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: "Group", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "Device", exact: true }).click();
    await page.keyboard.press("Escape");
    const groups = page.locator("[data-collection-group]");
    await expect(groups.first()).toHaveAttribute("data-collection-group", watch.id);
    await page.getByRole("button", { name: "Move group Phone", exact: true }).dragTo(groups.first(), { targetPosition: { x: 100, y: 4 } });
    await expect(groups.first()).toHaveAttribute("data-collection-group", phone.id);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(groups.first()).toHaveAttribute("data-collection-group", phone.id);
    await page.getByRole("button", { name: "Save view", exact: true }).click();
    await page.getByRole("textbox", { name: "View name", exact: true }).fill("Device order");
    await page.getByRole("button", { name: "Save view", exact: true }).last().click();
    await expect(page.getByRole("tab", { name: "Device order", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Move group No value", exact: true }).focus();
    await page.keyboard.press("Alt+ArrowUp");
    await expect(groups.nth(1)).toHaveAttribute("data-collection-group", "__none__");
    await page.getByRole("button", { name: "Save to view", exact: true }).click();
    await expect(page.getByRole("button", { name: "Save to view", exact: true })).toHaveCount(0);
    // Remove the local preference overlay to prove the saved server view owns this order.
    await page.evaluate(() => localStorage.removeItem("data-view-preferences"));
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("tab", { name: "Device order", exact: true }).click();
    await expect(groups.first()).toHaveAttribute("data-collection-group", phone.id);
    await expect(groups.nth(1)).toHaveAttribute("data-collection-group", "__none__");
    await page.screenshot({ path: info.outputPath("collection-group-order.png"), fullPage: true });
    expect((await api.cortexRequest(`${root}/records`)).body.total).toBe(5);
  } finally {
    await api.cleanup();
  }
});
