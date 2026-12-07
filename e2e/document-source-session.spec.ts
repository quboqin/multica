import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";
import { TestApiClient } from "./fixtures";

test.describe("Document source sessions", () => {
  test.describe.configure({ timeout: 120000 });
  let api: TestApiClient;
  let slug: string;
  test.beforeEach(async ({ page }) => { api = await createTestApi(); slug = await loginAsDefault(page); });
  test.afterEach(async () => { await api.cleanup(); });

  test("edits a stable block without changing an opaque neighbor, then reopens it", async ({ page }) => {
    const doc = await api.createIssue("Document source round trip", { kind: "doc", description: "Initial" });
    expect(doc, "document creation response").toHaveProperty("id");
    const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    const a = crypto.randomUUID(), b = crypto.randomUUID();
    const opaque = `<!-- multica:block ${b} -->\n\n\`\`\`multica-future\n{"keep":90071992547409931234}\n\`\`\`\n\n`;
    const source = `<!-- multica-document:1 -->\n\n<!-- multica:block ${a} -->\nA stable paragraph\n\n` + opaque;
    expect((await api.cortexRequest(`/api/documents/${doc.id}/content/commit`, "POST", {
      mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision, body: source, document_format: 1,
    })).status).toBe(200);
    await page.goto(`/${slug}/documents/${doc.id}`);
    const paragraph = page.locator(`[data-document-body] [data-document-block-id="${a}"] p`).first();
    await expect(paragraph).toHaveText("A stable paragraph");
    const saved = page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith(`/api/documents/${doc.id}/content/commit`));
    await paragraph.click();
    await page.keyboard.press("Home");
    await page.keyboard.insertText("Updated ");
    await page.keyboard.press("Tab");
    expect((await saved).status()).toBe(200);
    const current = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    expect(current.body).toContain(opaque);
    expect(current.body).toContain(`<!-- multica:block ${a} -->`);
    expect(current.body).toContain("Updated A stable paragraph");
    await page.reload();
    await expect(paragraph).toHaveText("Updated A stable paragraph");
    await page.screenshot({ path: ".artifacts/MAGI-77/document-source-editor.png", fullPage: true });
  });

  test("keeps an offline draft and merges another session's separate paragraph on reconnect", async ({ page, context }) => {
    const doc = await api.createIssue("Offline document draft", { kind: "doc", description: "First paragraph\n\nSecond paragraph" });
    expect(doc, "document creation response").toHaveProperty("id");
    await page.goto(`/${slug}/documents/${doc.id}`);
    const editor = page.locator('[data-document-body] [contenteditable="true"]').first();
    await expect(editor).toContainText("First paragraph");
    const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    await context.setOffline(true);
    await editor.fill("Local first paragraph\n\nSecond paragraph");
    await editor.press("Tab");
    await expect(page.getByText("Saved locally · not yet synced", { exact: true })).toBeVisible();
    expect((await api.cortexRequest(`/api/documents/${doc.id}/content/commit`, "POST", {
      mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
      body: "First paragraph\n\nRemote second paragraph", document_format: 0,
    })).status).toBe(200);
    const saved = page.waitForResponse((response) => response.request().method() === "POST" && response.url().endsWith(`/api/documents/${doc.id}/content/commit`));
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    expect((await saved).status()).toBe(200);
    await expect(editor).toContainText("Local first paragraph");
    await expect(editor).toContainText("Remote second paragraph");
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    const current = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    expect(current.body).toContain("Local first paragraph");
    expect(current.body).toContain("Remote second paragraph");
    await page.screenshot({ path: ".artifacts/MAGI-77/document-offline-merged.png", fullPage: true });
  });
});
