import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1600, height: 1100 } });
test("saves literal diagram fences inside quote and list formulas and rejects the same source outside", async ({ page }) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Container formulas with literal diagram source", { kind: "doc", description: "Initial" });
    const content = `/api/documents/${doc.id}/content`;
    const base = (await api.cortexRequest(content)).body;
    const id = crypto.randomUUID(), tail = crypto.randomUUID();
    const mermaid = "```mermaid\nthis is not Mermaid\n```";
    const plantuml = "```plantuml\nnot a PlantUML document\n```";
    const expression = `x\n\n${mermaid}\n\n${plantuml}\n\nz`;
    const quote = (text: string) => text.split("\n").map(line => "> " + line).join("\n");
    const list = (text: string) => text.split("\n").map((line, index) => (index ? "  " : "- ") + line).join("\n");
    const formulas = quote(`$$\n${expression}\n$$`) + "\n\n" + list(quote(`$$\n${expression}\n$$`));
    const source = `<!-- multica-document:1 -->\n\n<!-- multica:block ${id} -->\n${formulas}\n\n<!-- multica:block ${tail} -->\nAfter the formula\n`;
    expect((await api.cortexRequest(`${content}/commit`, "POST", {
      mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
      body: source, document_format: 1,
    })).status).toBe(200);
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`/${slug}/documents/${doc.id}`);
    const editor = page.locator('[data-document-body] .tiptap[contenteditable="true"]').first();
    const formula = editor.locator('[data-type="block-math"]');
    await expect(formula).toHaveCount(2);
    for (const item of await formula.all()) await expect(item).toHaveAttribute("data-expression", expression);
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
    expect(current.body).toContain("this is not Mermaid");
    expect(current.body).toContain("After the formula 中文保留");
    await page.reload();
    await expect(formula).toHaveCount(2);
    for (const item of await formula.all()) await expect(item).toHaveAttribute("data-expression", expression);
    await expect(editor.locator('[data-document-block-id]')).toHaveCount(2);
    await expect(editor.getByText("After the formula 中文保留", { exact: true })).toBeVisible();
    expect(errors).toEqual([]);
    for (const outside of [mermaid, plantuml]) {
      const rejected = await api.cortexRequest(`${content}/commit`, "POST", {
        mutation_id: crypto.randomUUID(), base_version: current.version, expected_document_revision: current.document_revision,
        body: `<!-- multica-document:1 -->\n\n<!-- multica:block ${id} -->\n${outside}\n`, document_format: 1,
      });
      expect(rejected.status).toBe(422);
      const unchanged = (await api.cortexRequest(content)).body;
      expect([unchanged.body, unchanged.version, unchanged.document_revision]).toEqual([current.body, current.version, current.document_revision]);
    }
    await page.screenshot({ path: test.info().outputPath("container-formula-source.png") });
  } finally { await api.cleanup(); }
});
