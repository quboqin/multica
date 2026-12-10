import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1600, height: 1100 } });
test("retains an oversized offline edit for download after reconnect and reload", async ({ page, context }) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Complete oversized draft", { kind: "doc", description: "Original" });
    const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    await page.goto(`/${slug}/documents/${doc.id}`);
    const editor = page.locator('[data-document-body] .tiptap[contenteditable="true"]');
    await expect(editor).toBeVisible();
    await context.setOffline(true);
    await editor.click();
    await page.keyboard.press("ControlOrMeta+A");
    const body = "x".repeat(2 * 1024 * 1024 + 1);
    await page.keyboard.insertText(body);
    const download = page.getByRole("button", { name: "Download source", exact: true }).first();
    await expect(download).toBeVisible();
    const retainedDownload = async (name: string) => {
      const pending = page.waitForEvent("download");
      await download.click();
      const result = await pending;
      const path = test.info().outputPath(name);
      await result.saveAs(path);
      const actual = await readFile(path, "utf8");
      expect(actual.length).toBe(body.length);
      expect(actual === body).toBe(true);
    };
    await retainedDownload("offline-draft.md");
    await context.setOffline(false);
    await page.reload();
    await expect(download).toBeVisible();
    await retainedDownload("recovered-draft.md");
    const current = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    expect(current.body).toBe(base.body);
    expect(current.version).toBe(base.version);
    expect(current.document_revision).toBe(base.document_revision);
    await page.screenshot({ path: test.info().outputPath("complete-draft-retained.png") });
  } finally { await context.setOffline(false); await api.cleanup(); }
});
