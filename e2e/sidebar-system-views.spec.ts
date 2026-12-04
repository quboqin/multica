import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";
import type { TestApiClient } from "./fixtures";

test("sidebar keeps built-ins while saved task and table views remain accessible", async ({ page }, testInfo) => {
  test.setTimeout(300000);
  const api: TestApiClient = await createTestApi();
  const views: string[] = [];
  const original = await api.cortexRequest("/api/issue-view-preferences?scope_type=sidebar");
  try {
    await api.createIssue("Sidebar system view acceptance");
    const collection = await api.createCollection("Sidebar regression table");
    const record = await api.cortexRequest(`/api/collections/${collection.id}/records`, "POST", { title: "Preserved record" });
    expect(record.status).toBe(201);
    for (const [name, collectionId] of [["All issues", null], ["VPS regression", collection.id]] as const) {
      const created = await api.cortexRequest("/api/issue-views", "POST", {
        name, collection_id: collectionId, scope_type: "workspace", visibility: "private",
        definition_version: 1, query: {}, display: {},
      });
      expect(created.status).toBe(201);
      views.push(created.body.id);
    }
    const order = ["builtin:all_issues", `view:${views[0]}`, "builtin:my_work", `view:${views[1]}`, "builtin:working", "builtin:subscribed", "builtin:snoozed"];
    const prefs = { hidden: [], order };
    const stored = await api.cortexRequest("/api/issue-view-preferences", "PUT", { scope_type: "sidebar", prefs });
    expect(stored.status).toBe(200);
    const slug = await loginAsDefault(page);
    const sidebar = page.locator('[data-mc="sidebar"]');
    for (const name of ["All issues", "My work", "Working", "Subscribed", "Snoozed"]) {
      await expect(sidebar.getByRole("link", { name, exact: true })).toHaveCount(1);
    }
    await expect(sidebar.getByText("VPS regression", { exact: true })).toHaveCount(0);
    await expect(sidebar.getByRole("link", { name: /All views/ })).toHaveCount(0);
    await expect(sidebar.getByRole("button", { name: "New view", exact: true })).toHaveCount(0);
    await page.reload();
    await expect(sidebar.getByRole("link", { name: "Snoozed", exact: true })).toBeVisible();
    expect((await api.cortexRequest("/api/issue-view-preferences?scope_type=sidebar")).body).toEqual(stored.body);
    await page.screenshot({ path: testInfo.outputPath("system-views.png"), fullPage: true });
    for (const [name, key] of [["My work", "my_work"], ["Working", "working"], ["Subscribed", "subscribed"], ["Snoozed", "snoozed"]]) {
      await sidebar.getByRole("link", { name, exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`view=${key}`));
    }
    await page.goto(`/${slug}/views`);
    await expect(page.getByRole("heading", { name: "All views", exact: true })).toBeVisible();
    await page.goto(`/${slug}/issues?view=${views[0]}`);
    await expect(page.getByRole("button", { name: "Views", exact: true })).toBeVisible();
    await page.goto(`/${slug}/collections/${collection.id}`);
    await expect(page.getByRole("button", { name: "Rename Preserved record", exact: true })).toBeVisible({ timeout: 30000 });
    await page.getByRole("tab", { name: "VPS regression", exact: true }).click();
    await expect(page.getByRole("tab", { name: "VPS regression", exact: true })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("button", { name: "Rename Preserved record", exact: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("table-view-preserved.png"), fullPage: true });
    for (const id of views) expect((await api.cortexRequest(`/api/issue-views/${id}`)).status).toBe(200);
    const records = await api.cortexRequest(`/api/collections/${collection.id}/records`);
    expect(records.status).toBe(200);
    expect(records.body.records).toEqual(expect.arrayContaining([expect.objectContaining({ id: record.body.id, title: "Preserved record" })]));
  } finally {
    await api.cortexRequest("/api/issue-view-preferences", "PUT", { scope_type: "sidebar", prefs: original.body.prefs });
    for (const id of views) await api.cortexRequest(`/api/issue-views/${id}`, "DELETE");
    await api.cleanup();
  }
});
