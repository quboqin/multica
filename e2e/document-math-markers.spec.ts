import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1600, height: 1100 } });
test("preserves marker-looking formula text through a real save and reload", async ({ page }) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Formula with literal block markers", { kind: "doc", description: "Initial" });
    const content = `/api/documents/${doc.id}/content`;
    const base = (await api.cortexRequest(content)).body;
    const id = crypto.randomUUID(), tail = crypto.randomUUID();
    const expression = `x\n\n<!-- multica:block ${id} -->\n\n<!-- multica:block ${tail} -->\n\n<!-- multica:block invalid -->\n\nz`;
    const source = `<!-- multica-document:1 -->\n\n<!-- multica:block ${id} -->\n$$\n${expression}\n$$\n\n<!-- multica:block ${tail} -->\nAfter the formula\n`;
    expect((await api.cortexRequest(`${content}/commit`, "POST", {
      mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
      body: source, document_format: 1,
    })).status).toBe(200);
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`/${slug}/documents/${doc.id}`);
    const editor = page.locator('[data-document-body] .tiptap[contenteditable="true"]').first();
    const formula = editor.locator('[data-type="block-math"]');
    await expect(formula).toHaveCount(1);
    await expect(formula).toHaveAttribute("data-expression", expression);
    await expect(editor.locator('[data-document-block-id]')).toHaveCount(2);
    expect((await api.cortexRequest(content)).body.body).toBe(source);
    await editor.getByText("After the formula", { exact: true }).click();
    await page.keyboard.press("End");
    const saved = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith(`${content}/commit`));
    await page.keyboard.insertText(" 中文保留");
    await page.keyboard.press("Tab");
    expect((await saved).status()).toBe(200);
    const current = (await api.cortexRequest(content)).body;
    expect(current.version).toBe(base.version + 2);
    expect(current.body).toContain(expression);
    expect(current.body).toContain("After the formula 中文保留");
    await page.reload();
    await expect(formula).toHaveAttribute("data-expression", expression);
    await expect(editor.locator('[data-document-block-id]')).toHaveCount(2);
    await expect(editor.getByText("After the formula 中文保留", { exact: true })).toBeVisible();
    expect(errors).toEqual([]);
    await page.screenshot({ path: test.info().outputPath("formula-marker-retention.png") });
  } finally { await api.cleanup(); }
});
