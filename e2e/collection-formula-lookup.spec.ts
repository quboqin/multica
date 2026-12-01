import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";
import type { TestApiClient } from "./fixtures";

test.describe("Related collection formulas", () => {
  test.describe.configure({ timeout: 120000 });
  let api: TestApiClient;
  test.beforeEach(async () => { api = await createTestApi(); });
  test.afterEach(async () => { await api.cleanup(); });

  test("inserts a related field and refreshes its values after target edits", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1800, height: 900 });
    const slug = await loginAsDefault(page);
    const source = await api.createCollection(`Account formulas ${Date.now()}`);
    const target = await api.createCollection(`Institution directory ${Date.now()}`);
    const field = async (collection: string, body: object) => {
      const result = await api.cortexRequest(`/api/collections/${collection}/fields`, "POST", body);
      expect(result.status).toBe(201);
      return result.body;
    };
    const email = await field(target.id, { name: "Email", type: "email" });
    const balance = await field(target.id, { name: "Balance", type: "number" });
    const relation = await field(source.id, { name: "Institution", type: "relation", config: { relation: { to_type: "record", collection_id: target.id } } });
    const a = (await api.cortexRequest(`/api/collections/${target.id}/records`, "POST", { title: "Example North", fields: { [email.id]: "north@example.test", [balance.id]: 12 } })).body;
    const b = (await api.cortexRequest(`/api/collections/${target.id}/records`, "POST", { title: "Example South", fields: { [email.id]: "south@example.test", [balance.id]: 8 } })).body;
    const row = (await api.cortexRequest(`/api/collections/${source.id}/records`, "POST", { title: "Example account" })).body;
    for (const id of [a.id, b.id]) {
      expect((await api.cortexRequest(`/api/collections/${source.id}/records/${row.id}/links`, "POST", { field_id: relation.id, to_id: id })).status).toBe(201);
    }
    await field(source.id, { name: "Total", type: "formula", config: { formula: { expression: "SUM({Institution}.{Balance})" } } });
    await page.goto(`/${slug}/collections/${source.id}`);
    await page.locator("thead").getByRole("button", { name: "New field", exact: true }).click();
    const panel = page.getByRole("dialog", { name: "New field", exact: true });
    await panel.getByLabel("Name", { exact: true }).fill("Contact emails");
    await panel.getByRole("combobox", { name: "Field type" }).click();
    await page.getByRole("option", { name: "Formula", exact: true }).click();
    await panel.getByRole("combobox", { name: "Related table fields", exact: true }).click();
    await page.getByRole("option", { name: "Institution", exact: true }).click();
    await panel.getByRole("button", { name: "Institution.Email", exact: true }).click();
    await expect(panel.getByLabel("Expression", { exact: true })).toHaveValue("{Institution}.{Email}");
    await page.screenshot({ path: testInfo.outputPath("related-formula-editor.png") });
    await panel.getByRole("button", { name: "Create field", exact: true }).click();
    await expect(panel).toBeHidden();
    const result = page.getByLabel("Contact emails: Example account", { exact: true });
    await expect(result).toHaveText("north@example.test, south@example.test");
    await expect(page.getByLabel("Total: Example account", { exact: true })).toHaveText("20");
    await page.screenshot({ path: testInfo.outputPath("related-formula-results.png") });
    // A second client changes the linked table. The open source view must refresh via WebSocket.
    expect((await api.cortexRequest(`/api/collections/${target.id}/records/${a.id}/fields/${email.id}`, "PUT", { value: "updated@example.test" })).status).toBe(200);
    await expect(result).toHaveText("updated@example.test, south@example.test", { timeout: 15000 });
    expect((await api.cortexRequest(`/api/collections/${target.id}/records/${a.id}/fields/${balance.id}`, "PUT", { value: 5 })).status).toBe(200);
    await expect(page.getByLabel("Total: Example account", { exact: true })).toHaveText("13", { timeout: 15000 });
    expect((await api.cortexRequest(`/api/collections/${target.id}/fields/${email.id}`, "PATCH", { name: "Contact" })).status).toBe(200);
    await page.reload();
    await expect(result).toHaveText("updated@example.test, south@example.test");
    await page.getByRole("button", { name: "Contact emails", exact: true }).click();
    await page.getByRole("menuitem", { name: /Edit field/ }).click();
    const edit = page.getByRole("dialog", { name: "Edit field", exact: true });
    await expect(edit.getByLabel("Expression", { exact: true })).toHaveValue("{Institution}.{Contact}");
    await edit.getByRole("button", { name: "Save", exact: true }).click();
    await expect(edit).toBeHidden();
    await expect(result).toHaveText("updated@example.test, south@example.test");
  });
});
