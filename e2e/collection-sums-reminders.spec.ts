import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";
import type { TestApiClient } from "./fixtures";

test.describe("Table sums and date reminders", () => {
  test.describe.configure({ timeout: 240000 });
  let api: TestApiClient;
  test.beforeEach(async () => { api = await createTestApi(); });
  test.afterEach(async () => { await api.cleanup(); });

  test("sums filtered currency values and delivers a scheduled inbox reminder", async ({ page }, info) => {
    await page.setViewportSize({ width: 1600, height: 1000 });
    const slug = await loginAsDefault(page);
    const collection = await api.createCollection(`Example renewals ${Date.now()}`);
    const amount = (await api.cortexRequest(`/api/collections/${collection.id}/fields`, "POST", { name: "Amount", type: "number", config: { number_format: { style: "currency", currency: "USD" } } })).body;
    const title = `Renewal ${Date.now()}`;
    const record = (await api.cortexRequest(`/api/collections/${collection.id}/records`, "POST", { title, fields: { [amount.id]: 12.345 } })).body;
    await api.cortexRequest(`/api/collections/${collection.id}/records`, "POST", { title: "Other", fields: { [amount.id]: -2 } });
    await page.goto(`/${slug}/collections/${collection.id}`);
    await expect(page.locator("tfoot")).toContainText("Sum $10.35");
    await page.getByPlaceholder("Search records").fill("Renewal");
    await expect(page.locator("tfoot")).toContainText("Sum $12.35");
    await page.screenshot({ animations: "disabled", path: info.outputPath("filtered-currency-sum.png"), clip: { x: 370, y: 25, width: 1150, height: 560 } });
    await page.getByPlaceholder("Search records").fill("");
    await page.locator("thead").getByRole("button", { name: "New field", exact: true }).click();
    const panel = page.getByRole("dialog", { name: "New field", exact: true });
    await panel.getByLabel("Name", { exact: true }).fill("Renewal date");
    await panel.getByRole("combobox", { name: "Field type", exact: true }).click();
    await page.getByRole("option", { name: "Date", exact: true }).click();
    await panel.getByRole("checkbox", { name: "Date reminders", exact: true }).check();
    await expect(panel).toContainText("all current table members");
    await panel.getByLabel("Days before (0 = same day)").fill("0");
    await panel.getByLabel("Time zone (IANA)").fill("UTC");
    // Leave enough time for saving and creating the cell, then observe a real sweep.
    const due = new Date(Date.now() + 120000);
    await panel.getByLabel("Reminder time").fill(due.toISOString().slice(11, 16));
    await page.screenshot({ animations: "disabled", path: info.outputPath("date-reminder-settings.png"), clip: { x: 370, y: 25, width: 1150, height: 740 } });
    await panel.getByRole("button", { name: "Create field", exact: true }).click();
    await expect(panel).toBeHidden();
    const catalog = (await api.cortexRequest(`/api/collections/${collection.id}`)).body;
    const date = catalog.fields.find((field: { name: string }) => field.name === "Renewal date");
    expect(date.config.date_reminder.key).toBeTruthy();
    expect(date.config.date_reminder.timezone).toBe("UTC");
    const updated = await api.cortexRequest(`/api/collections/${collection.id}/records/${record.id}/fields/${date.id}`, "PUT", { value: due.toISOString().slice(0, 10), expected_value: null });
    expect(updated.status).toBe(200);
    await expect.poll(async () => {
      const inbox = (await api.cortexRequest("/api/inbox")).body;
      return Array.isArray(inbox) && inbox.some((item: { type: string; details?: { record_id: string } }) => item.type === "collection_date_reminder" && item.details?.record_id === record.id);
    }, { timeout: 180000, intervals: [3000] }).toBe(true);
    await page.goto(`/${slug}/inbox`);
    await page.getByText(title, { exact: true }).first().click();
    const open = page.getByRole("link", { name: "Open record", exact: true });
    await expect(open).toBeVisible();
    await expect(open).toHaveAttribute("href", `/${slug}/collections/${collection.id}?record=${record.id}`);
    await page.screenshot({ animations: "disabled", path: info.outputPath("collection-reminder-inbox.png") });
    await open.click();
    await expect(page).toHaveURL(new RegExp(`record=${record.id}`));
    await expect(page.getByRole("complementary", { name: "Record details" }).getByRole("textbox", { name: "Record title" })).toHaveValue(title);
    await page.screenshot({ animations: "disabled", path: info.outputPath("reminder-record-navigation.png") });
  });
});
