import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";
import type { TestApiClient } from "./fixtures";

test.describe("Currency and number formatting", () => {
  test.describe.configure({ timeout: 120000 });
  let api: TestApiClient;
  test.beforeEach(async () => { api = await createTestApi(); });
  test.afterEach(async () => { await api.cleanup(); });

  test("creates currency, changes precision, preserves raw values and opens fork releases", async ({ page }, info) => {
    await page.setViewportSize({ width: 1700, height: 1000 });
    const slug = await loginAsDefault(page);
    const collection = await api.createCollection(`Example amounts ${Date.now()}`);
    await page.goto(`/${slug}/collections/${collection.id}`);
    const create = async (name: string, type: string, places?: string) => {
      await page.locator("thead").getByRole("button", { name: "New field", exact: true }).click();
      const panel = page.getByRole("dialog", { name: "New field", exact: true });
      await panel.getByLabel("Name", { exact: true }).fill(name);
      await panel.getByRole("combobox", { name: "Field type", exact: true }).click();
      await page.getByRole("option", { name: type, exact: true }).click();
      if (type === "Currency") {
        await panel.getByRole("combobox", { name: "Currency", exact: true }).click();
        await page.getByRole("option", { name: "USD", exact: true }).click();
        await expect(panel.getByRole("combobox", { name: "Decimal places", exact: true })).toBeDisabled();
        await page.screenshot({ animations: "disabled", path: info.outputPath("currency-field-settings.png"), clip: { x: 370, y: 30, width: 1100, height: 740 } });
      }
      if (type === "Formula") await panel.getByLabel("Expression", { exact: true }).fill("{Amount} / 3");
      if (places) {
        await panel.getByRole("combobox", { name: "Decimal places", exact: true }).click();
        await page.getByRole("option", { name: places, exact: true }).click();
      }
      await panel.getByRole("button", { name: "Create field", exact: true }).click();
      await expect(panel).toBeHidden();
    };
    await create("Amount", "Currency");
    await create("Quantity", "Number", "3");
    await create("Ratio", "Formula", "4");
    const fields = (await api.cortexRequest(`/api/collections/${collection.id}`)).body.fields;
    const amount = fields.find((field: { name: string }) => field.name === "Amount");
    const quantity = fields.find((field: { name: string }) => field.name === "Quantity");
    const row = (await api.cortexRequest(`/api/collections/${collection.id}/records`, "POST", { title: "Example purchase", fields: { [amount.id]: 1234.56789, [quantity.id]: 1.23456 } })).body;
    await page.reload();
    await expect(page.getByRole("button", { name: "Amount: Example purchase", exact: true })).toContainText("$1,234.57");
    await expect(page.getByRole("button", { name: "Quantity: Example purchase", exact: true })).toContainText("1.235");
    await expect(page.getByLabel("Ratio: Example purchase", { exact: true })).toHaveText("411.5226");
    await page.getByRole("button", { name: "Quantity", exact: true }).click();
    await page.getByRole("menuitem", { name: /^Edit field/ }).click();
    const edit = page.getByRole("dialog", { name: "Edit field", exact: true });
    await expect(edit.getByRole("combobox", { name: "Decimal places", exact: true })).toContainText("3");
    await edit.getByRole("combobox", { name: "Decimal places", exact: true }).click();
    await page.getByRole("option", { name: "1", exact: true }).click();
    await edit.getByRole("button", { name: "Save", exact: true }).click();
    await expect(edit).toBeHidden();
    await expect(page.getByRole("button", { name: "Quantity: Example purchase", exact: true })).toContainText("1.2");
    await page.reload();
    await expect(page.getByRole("button", { name: "Amount: Example purchase", exact: true })).toContainText("$1,234.57");
    await expect(page.getByRole("button", { name: "Quantity: Example purchase", exact: true })).toContainText("1.2");
    const record = (await api.cortexRequest(`/api/collections/${collection.id}/records?record_id=${row.id}`)).body.records[0];
    expect(record.fields[amount.id]).toBe(1234.56789);
    expect(record.fields[quantity.id]).toBe(1.23456);
    await page.screenshot({ animations: "disabled", path: info.outputPath("currency-and-formula-values.png"), clip: { x: 370, y: 30, width: 1200, height: 470 } });
    await page.getByRole("button", { name: "Help", exact: true }).click();
    await expect(page.getByRole("menuitem", { name: /Desktop app/ })).toHaveAttribute("href", "https://github.com/quboqin/multica/releases/latest");
    await expect(page.getByRole("menuitem", { name: "Change log", exact: true })).toHaveAttribute("href", "https://github.com/quboqin/multica/releases");
    await page.screenshot({ animations: "disabled", path: info.outputPath("fork-release-links.png") });
    const whatsNew = page.getByRole("menuitem", { name: /What's new/ });
    await expect(whatsNew).toBeVisible();
    {
      await whatsNew.click();
      const notes = page.locator('[data-slot="whats-new-panel"]');
      await expect(notes.getByRole("link").first()).toHaveAttribute("href", /github\.com\/quboqin\/multica\/releases\/tag\/v/);
      await expect(notes).not.toContainText("Snooze a notification");
      await page.screenshot({ animations: "disabled", path: info.outputPath("fork-whats-new.png") });
    }
  });
});
