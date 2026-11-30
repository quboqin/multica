import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test("deletes views, reorders siblings, expands trees, filters blanks and creates select options", async ({ page }, info) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  try {
    const table = await api.createCollection("Collection v0.9.3 acceptance");
    const root = `/api/collections/${table.id}`;
    const create = async (path: string, body: unknown) => {
      const result = await api.cortexRequest(`${root}/${path}`, "POST", body);
      expect(result.status).toBe(201);
      return result.body;
    };
    const notes = await create("fields", { name: "Notes", type: "text" });
    const stage = await create("fields", { name: "Stage", type: "select", config: { options: [{ name: "Todo", color: "#2563eb" }] } });
    const tags = await create("fields", { name: "Tags", type: "multi_select", config: { options: [{ name: "Existing", color: "#2563eb" }] } });
    const alpha = await create("records", { title: "Alpha", fields: { [notes.id]: "Alpha partial match", [tags.id]: [tags.config.options[0].id] } });
    const child = await create("records", { title: "Child", parent_id: alpha.id });
    await create("records", { title: "Grandchild", parent_id: child.id });
    const beta = await create("records", { title: "Beta" });
    const slug = await loginAsDefault(page);
    await page.goto(`/${slug}/collections/${table.id}`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "Expand all", exact: true }).click();
    await expect(page.getByRole("button", { name: "Rename Grandchild", exact: true })).toBeVisible();
    await page.screenshot({ path: info.outputPath("collection-expanded.png"), fullPage: true });

    await page.getByRole("button", { name: "Move Beta", exact: true }).dragTo(page.getByRole("button", { name: "Rename Alpha", exact: true }).locator("xpath=ancestor::tr"), { targetPosition: { x: 180, y: 3 } });
    await expect.poll(async () => (await api.cortexRequest(`${root}/records?parent_id=root&sort_by=position&sort_dir=asc`)).body.records.map((row: { id: string }) => row.id)).toEqual([beta.id, alpha.id]);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator('tbody tr').filter({ has: page.getByRole("button", { name: /^Rename / }) }).first()).toContainText("Beta");

    await page.getByRole("button", { name: "Stage: Alpha", exact: true }).click();
    await page.getByPlaceholder("Filter...", { exact: true }).fill("In review");
    await page.getByRole("button", { name: 'Create "In review"', exact: true }).click();
    await expect(page.getByRole("button", { name: "Stage: Alpha", exact: true })).toContainText("In review");
    await page.getByRole("button", { name: "Tags: Alpha", exact: true }).click();
    await page.getByPlaceholder("Filter...", { exact: true }).fill("New tag");
    await page.screenshot({ path: info.outputPath("collection-create-option.png"), fullPage: true });
    await page.getByRole("button", { name: 'Create "New tag"', exact: true }).click();
    await expect(page.getByRole("button", { name: "Tags: Alpha", exact: true })).toContainText("New tag");
    await expect(page.getByRole("button", { name: "Tags: Alpha", exact: true })).toContainText("Existing");
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: "Filter", exact: true }).click();
    await page.getByRole("button", { name: "Add filter", exact: true }).click();
    await page.getByRole("combobox", { name: "Operator", exact: true }).click();
    await page.getByRole("option", { name: "Is empty", exact: true }).click();
    await page.screenshot({ path: info.outputPath("collection-empty-filter.png"), fullPage: true });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Rename Alpha", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Rename Beta", exact: true })).toBeVisible();

    await page.getByRole("button", { name: /^Filter 1$/ }).click();
    await page.getByRole("combobox", { name: "Operator", exact: true }).click();
    await page.getByRole("option", { name: "Does not equal", exact: true }).click();
    await page.getByRole("textbox", { name: "Filter value", exact: true }).fill("Alpha partial match");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Rename Alpha", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: /^Filter 1$/ }).click();
    await page.getByRole("combobox", { name: "Operator", exact: true }).click();
    await page.getByRole("option", { name: "contains", exact: true }).click();
    await page.getByRole("textbox", { name: "Filter value", exact: true }).fill("partial");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Rename Alpha", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Rename Beta", exact: true })).toHaveCount(0);

    await page.getByRole("button", { name: "Save view", exact: true }).click();
    await page.getByRole("textbox", { name: "View name", exact: true }).fill("Partial matches");
    await page.getByRole("button", { name: "Save view", exact: true }).last().click();
    await expect(page.getByRole("tab", { name: "Partial matches", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Move Alpha", exact: true })).toBeEnabled();
    await page.getByRole("button", { name: "Delete view Partial matches", exact: true }).click();
    await page.screenshot({ path: info.outputPath("collection-delete-view.png"), fullPage: true });
    await page.getByRole("alertdialog").getByRole("button", { name: "Delete view", exact: true }).click();
    await expect(page.getByRole("tab", { name: "Partial matches", exact: true })).toHaveCount(0);
    expect((await api.cortexRequest(`${root}/records`)).body.total).toBe(4);
    const detail = (await api.cortexRequest(root)).body;
    expect(detail.fields.find((field: { id: string }) => field.id === stage.id).config.options).toHaveLength(2);
  } finally {
    await api.cleanup();
  }
});
