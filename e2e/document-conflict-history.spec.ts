import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";
import { documentBlock, documentFence, documentSourceHeader } from "../packages/core/documents/source";

test.use({ viewport: { width: 1600, height: 1100 }, actionTimeout: 20000 });
test("keeps a conflicting draft through cancellation and a second race, then compares two stored versions", async ({ page, context }) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Conflict review", { kind: "doc", description: "Original paragraph" });
    const commit = async (body: string) => {
      const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
      const response = await api.cortexRequest(`/api/documents/${doc.id}/content/commit`, "POST", { mutation_id: crypto.randomUUID(), body, document_format: 0, base_version: base.version, expected_document_revision: base.document_revision });
      expect(response.status).toBe(200);
      return response.body;
    };
    await page.goto(`/${slug}/documents/${doc.id}`);
    const editor = page.locator('[data-document-body] [contenteditable="true"]').first();
    await expect(editor).toContainText("Original paragraph");
    await context.setOffline(true);
    await editor.fill("Local paragraph");
    await editor.press("Tab");
    await expect(page.getByText("Saved locally · not yet synced", { exact: true })).toBeVisible();
    const firstRemote = await commit("Remote paragraph");
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    const replace = page.getByRole("button", { name: "Replace with draft", exact: true });
    await expect(replace).toBeVisible();
    await replace.click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(editor).toContainText("Local paragraph");
    await replace.click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText(`v${firstRemote.version}`);
    const secondRemote = await commit("Remote paragraph\n\nA later independent paragraph");
    await dialog.getByRole("button", { name: "Confirm replacement", exact: true }).click();
    await expect(dialog.getByRole("alert")).toBeVisible();
    expect((await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body).toBe(secondRemote.body);
    await page.screenshot({ path: test.info().outputPath("document-replacement-conflict.png"), fullPage: true });
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.getByRole("button", { name: "Compare latest version", exact: true }).click();
    await expect(page.locator("pre").filter({ hasText: "A later independent paragraph" })).toBeVisible();
    await replace.click();
    await expect(dialog).toContainText(`v${secondRemote.version}`);
    await dialog.getByRole("button", { name: "Confirm replacement", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    expect((await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body).toBe("Local paragraph");
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    await page.getByRole("switch", { name: "Compare saved versions" }).click();
    await page.getByLabel("Left version", { exact: true }).selectOption(String(firstRemote.version));
    await page.getByLabel("Right version", { exact: true }).selectOption(String(secondRemote.version));
    const comparison = page.getByRole("region", { name: "Version comparison" });
    await expect(comparison).toContainText("A later independent paragraph");
    await expect(comparison).not.toContainText("Local paragraph");
    await expect(comparison.getByText("Not present in this version", { exact: true })).toBeVisible();
    await comparison.getByRole("button", { name: "Next difference", exact: true }).click();
    await page.screenshot({ path: test.info().outputPath("document-history-comparison.png"), fullPage: true });
    expect(errors).toEqual([]);
  } finally { await context.setOffline(false); await api.cleanup(); }
});

test("keeps a nested sheet's saved calculations on each side when switching comparison versions", async ({ page }) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Sheet comparison", { kind: "doc", description: "Original" });
    const path = `/api/documents/${doc.id}/content`;
    const root = documentSourceHeader + "\n\n";
    const id = crypto.randomUUID(), columns = crypto.randomUUID(), column = crypto.randomUUID();
    let saved = (await api.cortexRequest(path)).body;
    const commit = async (value: number) => {
      const sheet = documentBlock(id, documentFence("multica-sheet", JSON.stringify({
        schemaVersion: 1, id, rows: ["r"], columns: ["a", "b"],
        cells: { "r:a": { type: "number", value }, "r:b": { formula: "=A1+3" } },
      })));
      const body = root + documentBlock(columns, documentFence("multica-columns", JSON.stringify({
        schemaVersion: 1, id: columns, columns: [{ id: column, body: root + sheet }],
      })));
      const result = await api.cortexRequest(`${path}/commit`, "POST", {
        mutation_id: crypto.randomUUID(), base_version: saved.version,
        expected_document_revision: saved.document_revision, document_format: 1, body,
      });
      expect(result.status).toBe(200);
      expect(result.body.version).toBe(saved.version + 1);
      saved = result.body;
      return String(saved.version);
    };
    const first = await commit(2);
    const second = await commit(4);
    const latest = await commit(8);
    await page.goto(`/${slug}/documents/${doc.id}`);
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    await page.getByRole("switch", { name: "Compare saved versions" }).click();
    await page.getByLabel("Left version", { exact: true }).selectOption(first);
    const comparison = page.getByRole("region", { name: "Version comparison" });
    const sheets = comparison.locator(`[data-document-column="${column}"] [data-native-sheet="${id}"]`);
    for (const [version, display] of [[latest, "11"], [second, "7"], [latest, "11"]] as const) {
      await page.getByLabel("Right version", { exact: true }).selectOption(version);
      await expect(sheets.locator('[data-cell-address="B1"]')).toHaveText(["5", display]);
      await expect(sheets.getByText("Calculated from saved content", { exact: true })).toHaveCount(2);
      await expect(sheets.getByRole("textbox")).toHaveCount(0);
    }
    const current = await api.cortexRequest(path);
    expect(current.status).toBe(200);
    expect(current.body).toMatchObject({
      body: saved.body, version: saved.version, document_revision: saved.document_revision,
    });
    expect(errors).toEqual([]);
  } finally { await api.cleanup(); }
});
