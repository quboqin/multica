import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test("shows four real row heights, wraps text and saves the setting for grouped views", async ({ page }, info) => {
  test.setTimeout(180000);
  await page.setViewportSize({ width: 1700, height: 1050 });
  const api = await createTestApi();
  try {
    const table = await api.createCollection("Row height acceptance");
    const root = `/api/collections/${table.id}`;
    const create = async (path: string, body: unknown) => {
      const response = await api.cortexRequest(`${root}/${path}`, "POST", body);
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      return response.body;
    };
    const notes = await create("fields", { name: "Notes", type: "text" });
    const stage = await create("fields", { name: "Stage", type: "select", config: { options: [{ name: "Active", color: "#2563eb" }, { name: "Planned", color: "#ca8a04" }] } });
    const text = "First line: review the subscription before renewal.\nSecond line: check the billing currency.\nThird line: confirm the payment method.\nFourth line: keep the receipt.\nFifth line: share the final result.";
    const row = await create("records", { title: "Subscription renewal", fields: { [notes.id]: text, [stage.id]: stage.config.options[0].id } });
    const child = await create("records", { title: "Confirm receipt", parent_id: row.id, fields: { [notes.id]: text, [stage.id]: stage.config.options[0].id } });
    await create("records", { title: "Next subscription", fields: { [notes.id]: text, [stage.id]: stage.config.options[1].id } });
    const slug = await loginAsDefault(page);
    await page.goto(`/${slug}/collections/${table.id}`, { waitUntil: "domcontentloaded" });
    const parentRow = page.locator(`[data-collection-record="${row.id}"]`);
    const childRow = page.locator(`[data-collection-record="${child.id}"]`);
    await expect(childRow).toBeVisible();
    const textSpan = page.getByRole("button", { name: "Notes: Subscription renewal", exact: true }).locator("span").first();
    const heights: number[] = [];
    let lowTextHeight = 0;
    for (const [label, height] of [["Low", 36], ["Medium", 56], ["High", 88], ["Extra high", 128]] as const) {
      await page.getByRole("button", { name: "Row height", exact: true }).click();
      await expect(page.getByRole("menuitemradio")).toHaveCount(4);
      await page.getByRole("menuitemradio", { name: label, exact: true }).click();
      await expect.poll(async () => (await parentRow.boundingBox())!.height).toBeGreaterThanOrEqual(height);
      const actual = (await parentRow.boundingBox())!.height;
      expect(actual).toBeLessThanOrEqual(height + 2);
      expect(Math.abs((await childRow.boundingBox())!.height - actual)).toBeLessThanOrEqual(1);
      heights.push(actual);
      if (label === "Low") {
        lowTextHeight = (await textSpan.boundingBox())!.height;
        await page.screenshot({ path: info.outputPath("low-rows.png"), animations: "disabled" });
      }
      if (label === "High") expect((await textSpan.boundingBox())!.height).toBeGreaterThan(lowTextHeight * 2);
    }
    expect(new Set(heights).size).toBe(4);
    await page.getByRole("button", { name: "Row height", exact: true }).click();
    await expect(page.getByRole("menuitemradio", { name: "Extra high", exact: true })).toHaveAttribute("aria-checked", "true");
    await page.screenshot({ path: info.outputPath("four-row-height-menu.png"), animations: "disabled" });
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Save view", exact: true }).click();
    await page.getByRole("textbox", { name: "View name", exact: true }).fill("Tall rows");
    await page.getByRole("button", { name: "Save view", exact: true }).last().click();
    await expect(page.getByRole("tab", { name: "Tall rows", exact: true })).toBeVisible();
    await page.evaluate(() => localStorage.removeItem("data-view-preferences"));
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("tab", { name: "Tall rows", exact: true }).click();
    await expect(parentRow).toBeVisible();
    await expect(page.locator('[data-row-height="extra_high"]')).toHaveCount(1);
    await page.getByRole("button", { name: "Group", exact: true }).click();
    await page.getByRole("menuitemradio", { name: "Stage", exact: true }).click();
    await page.keyboard.press("Escape");
    await expect(page.locator('[data-collection-record]')).toHaveCount(3);
    for (const row of await page.locator('[data-collection-record]').all()) {
      const height = (await row.boundingBox())!.height;
      expect(height).toBeGreaterThanOrEqual(128);
      expect(height).toBeLessThanOrEqual(130);
    }
    await page.screenshot({ path: info.outputPath("grouped-tall-rows.png"), animations: "disabled" });
  } finally { await api.cleanup(); }
});

test("deletes selected single and multi options, including the last option, then creates replacements", async ({ page }, info) => {
  test.setTimeout(180000);
  await page.setViewportSize({ width: 1700, height: 1000 });
  const api = await createTestApi();
  try {
    const table = await api.createCollection("Option deletion acceptance");
    const root = `/api/collections/${table.id}`;
    const create = async (path: string, body: unknown) => {
      const response = await api.cortexRequest(`${root}/${path}`, "POST", body);
      expect(response.status, JSON.stringify(response.body)).toBe(201);
      return response.body;
    };
    const fields = [];
    for (const [name, type] of [["Status", "select"], ["Tags", "multi_select"]]) {
      fields.push(await create("fields", { name, type, config: { options: [{ name: "Retired", color: "#dc2626" }, { name: "Active", color: "#2563eb" }] } }));
    }
    const row = await create("records", { title: "Example row", fields: {
      [fields[0].id]: fields[0].config.options[0].id,
      [fields[1].id]: fields[1].config.options.map((option: { id: string }) => option.id),
    } });
    const slug = await loginAsDefault(page);
    await page.goto(`/${slug}/collections/${table.id}`, { waitUntil: "domcontentloaded" });
    for (const field of fields) {
      const cell = page.getByRole("button", { name: `${field.name}: Example row`, exact: true });
      await cell.click();
      await page.getByRole("button", { name: "Remove Retired", exact: true }).click();
      const dialog = page.getByRole("alertdialog");
      await expect(dialog).toContainText("every record");
      if (field.type === "select") {
        await page.screenshot({ path: info.outputPath("confirm-option-deletion.png"), animations: "disabled" });
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        expect((await api.cortexRequest(`${root}/records?record_id=${row.id}`)).body.records[0].fields[field.id]).toBe(field.config.options[0].id);
        await page.getByRole("button", { name: "Remove Retired", exact: true }).click();
      }
      await dialog.getByRole("button", { name: "Delete option", exact: true }).click();
      await expect(dialog).toBeHidden();
      await expect(cell).not.toContainText("Retired");
      const value = (await api.cortexRequest(`${root}/records?record_id=${row.id}`)).body.records[0].fields[field.id];
      if (field.type === "multi_select") expect(value).toEqual([field.config.options[1].id]);
      else expect(value).toBeUndefined();
      await cell.click();
      await page.getByRole("button", { name: "Remove Active", exact: true }).click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Delete option", exact: true }).click();
      await expect(page.getByRole("alertdialog")).toBeHidden();
      expect((await api.cortexRequest(root)).body.fields.find((item: { id: string }) => item.id === field.id).config.options ?? []).toHaveLength(0);
      await cell.click();
      await page.getByPlaceholder("Filter...", { exact: true }).fill(`New ${field.name}`);
      await page.getByRole("button", { name: `Create "New ${field.name}"`, exact: true }).click();
      await expect(cell).toContainText(`New ${field.name}`);
      await page.keyboard.press("Escape");
    }
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByRole("button", { name: "Status: Example row", exact: true })).toContainText("New Status");
    await expect(page.getByRole("button", { name: "Tags: Example row", exact: true })).toContainText("New Tags");
    await page.screenshot({ path: info.outputPath("options-recreated-after-empty-catalog.png"), animations: "disabled" });
  } finally { await api.cleanup(); }
});
