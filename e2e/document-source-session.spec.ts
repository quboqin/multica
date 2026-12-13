import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";
import { TestApiClient } from "./fixtures";

test.describe("Document source sessions", () => {
  test.describe.configure({ timeout: 120000 });
  let api: TestApiClient;
  let slug: string;
  test.beforeEach(async ({ page }) => { api = await createTestApi(); slug = await loginAsDefault(page); });
  test.afterEach(async () => { await api.cleanup(); });

  test("preserves a long legacy document's outline, distant reference and formula on edit", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const paragraphs = Array.from({ length: 100 }, (_, i) => `Paragraph ${i} ${"text ".repeat(22)}end.`);
    const expression = "x + y\n\n+ z";
    const body = ["# Introduction", "Read [the manual][guide].", ...paragraphs, "[guide]: /guide",
      `$$\n${expression}\n$$`, "## Conclusion", "Final paragraph"].join("\n\n");
    expect(body.length).toBeGreaterThan(8000);
    const doc = await api.createIssue("Legacy outline and references", { kind: "doc", description: body });
    const url = `/api/documents/${doc.id}/content`;
    const base = (await api.cortexRequest(url)).body;
    expect(base).toMatchObject({ body, document_format: 0 });
    await page.goto(`/${slug}/documents/${doc.id}`);
    const editor = page.locator("[data-document-body] .tiptap").first();
    const outline = page.getByRole("navigation", { name: "Outline", exact: true });
    const check = async () => {
      await expect(outline.getByRole("button", { name: "Introduction", exact: true })).toBeVisible();
      await expect(outline.getByRole("button", { name: "Conclusion", exact: true })).toBeVisible();
      await expect(editor.getByRole("link", { name: "the manual" })).toHaveAttribute("href", "/guide");
      await expect(editor.locator('[data-type="block-math"]')).toHaveAttribute("data-expression", expression);
    };
    await check();
    expect((await api.cortexRequest(url)).body.body).toBe(body);
    await editor.getByText("Final paragraph", { exact: true }).click();
    await page.keyboard.press("End");
    const saved = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith(url + "/commit"));
    await page.keyboard.insertText(" 完成");
    await page.keyboard.press("Tab");
    expect((await saved).status()).toBe(200);
    const current = (await api.cortexRequest(url)).body;
    expect(current).toMatchObject({ version: base.version + 1, document_format: 0 });
    expect(current.body).toContain("Final paragraph 完成");
    await page.reload();
    await check();
    await expect(editor.getByText("Final paragraph 完成", { exact: true })).toBeVisible();
    expect(errors).toEqual([]);
  });

  test("keeps a large loose list as one list through editing and reload", async ({ page }) => {
    const doc = await api.createIssue("Large list round trip", { kind: "doc", description: "Initial" });
    const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    const id = crypto.randomUUID();
    const items = Array.from({ length: 75 }, (_, index) => `${index + 1}. Item ${index} ${"text ".repeat(25)}`);
    const source = `<!-- multica-document:1 -->\n\n<!-- multica:block ${id} -->\n${items.join("\n\n")}\n\nAfter the list\n\n`;
    expect(source.length).toBeGreaterThan(8000);
    expect((await api.cortexRequest(`/api/documents/${doc.id}/content/commit`, "POST", {
      mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
      body: source, document_format: 1,
    })).status).toBe(200);
    await page.goto(`/${slug}/documents/${doc.id}`);
    const block = page.locator(`[data-document-body] .tiptap [data-document-block-id="${id}"]`).first();
    await expect(block.locator("ol")).toHaveCount(1);
    await expect(block.locator("ol > li")).toHaveCount(75);
    const after = block.getByText("After the list", { exact: true });
    await after.click();
    await page.keyboard.press("End");
    const saved = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith(`/api/documents/${doc.id}/content/commit`));
    await page.keyboard.insertText(" edited");
    await page.keyboard.press("Tab");
    expect((await saved).status()).toBe(200);
    const current = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    expect(current.version).toBeGreaterThan(base.version + 1);
    expect(current.body).toContain("After the list edited");
    await page.reload();
    await expect(block.locator("ol")).toHaveCount(1);
    await expect(block.locator("ol > li")).toHaveCount(75);
    await expect(block.getByText("After the list edited", { exact: true })).toBeVisible();
    await block.locator("li").first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath("large-list-preserved.png") });
  });

  test("keeps distant reference links through editing and reload", async ({ page }) => {
    const doc = await api.createIssue("Reference links round trip", { kind: "doc", description: "Initial" });
    const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    const id = crypto.randomUUID();
    const padding = Array.from({ length: 100 }, (_, index) => `Paragraph ${index} ${"text ".repeat(25)}`).join("\n\n");
    const source = `<!-- multica-document:1 -->\n\n<!-- multica:block ${id} -->\nRead [the **manual**][MANUAL], [manual][] and [Manual].\n\n${padding}\n\n[Manual]: https://example.com/guide "Guide"\n\nAfter the references\n\n`;
    expect(source.length).toBeGreaterThan(8000);
    expect((await api.cortexRequest(`/api/documents/${doc.id}/content/commit`, "POST", {
      mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
      body: source, document_format: 1,
    })).status).toBe(200);
    await page.goto(`/${slug}/documents/${doc.id}`);
    const block = page.locator(`[data-document-body] .tiptap [data-document-block-id="${id}"]`).first();
    const links = block.locator('a[href="https://example.com/guide"]');
    await expect(links).toHaveCount(3);
    await block.getByText("After the references", { exact: true }).click();
    await page.keyboard.press("End");
    const saved = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith(`/api/documents/${doc.id}/content/commit`));
    await page.keyboard.insertText(" edited");
    await page.keyboard.press("Tab");
    expect((await saved).status()).toBe(200);
    const current = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    expect(current.version).toBeGreaterThan(base.version + 1);
    expect(current.body).toContain("After the references edited");
    await page.reload();
    await expect(links).toHaveCount(3);
    await expect(block.getByText("After the references edited", { exact: true })).toBeVisible();
    await links.first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath("reference-links-preserved.png") });
  });

  test("keeps a long display formula through editing and reload", async ({ page }) => {
    const doc = await api.createIssue("Display formula round trip", { kind: "doc", description: "Initial" });
    const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    const id = crypto.randomUUID();
    const expression = "\\begin{aligned}\n" + Array.from({ length: 100 }, (_, index) => `x_{${index}} &= ${"y + ".repeat(24)}z \\\\`).join("\n\n") + "\n\\end{aligned}";
    const source = `<!-- multica-document:1 -->\n\n<!-- multica:block ${id} -->\n$$\n${expression}\n$$\n\nAfter the formula\n\n`;
    expect(source.length).toBeGreaterThan(8000);
    expect((await api.cortexRequest(`/api/documents/${doc.id}/content/commit`, "POST", {
      mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
      body: source, document_format: 1,
    })).status).toBe(200);
    await page.goto(`/${slug}/documents/${doc.id}`);
    const block = page.locator(`[data-document-body] .tiptap [data-document-block-id="${id}"]`).first();
    const formula = block.locator('[data-type="block-math"]');
    await expect(formula).toHaveCount(1);
    await expect(formula).toHaveAttribute("data-expression", expression);
    expect((await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body).toBe(source);
    await block.getByText("After the formula", { exact: true }).click();
    await page.keyboard.press("End");
    const saved = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith(`/api/documents/${doc.id}/content/commit`));
    await page.keyboard.insertText(" edited");
    await page.keyboard.press("Tab");
    expect((await saved).status()).toBe(200);
    const current = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    expect(current.version).toBeGreaterThan(base.version + 1);
    expect(current.body).toContain(expression);
    expect(current.body).toContain("After the formula edited");
    await page.reload();
    await expect(formula).toHaveCount(1);
    await expect(formula).toHaveAttribute("data-expression", expression);
    await expect(block.getByText("After the formula edited", { exact: true })).toBeVisible();
    await formula.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath("display-formula-preserved.png") });
  });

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
