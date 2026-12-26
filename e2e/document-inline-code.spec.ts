import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1600, height: 1100 } });
test("opening and editing an inline dollar example keeps the following diagram and formula", async ({ page }) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Inline code and display math", { kind: "doc", description: "Initial" });
    const content = `/api/documents/${doc.id}/content`;
    const base = (await api.cortexRequest(content)).body;
    const first = crypto.randomUUID(), last = crypto.randomUUID();
    const graph = "flowchart LR\nInput-->Output";
    const source = [
      "<!-- multica-document:1 -->", "", `<!-- multica:block ${first} -->`,
      "`$$ literal $$`", "", "```mermaid", graph, "```", "", "$$", "x + y", "$$", "",
      `<!-- multica:block ${last} -->`, "After the formula", "",
    ].join("\n");
    expect((await api.cortexRequest(`${content}/commit`, "POST", {
      mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
      body: source, document_format: 1,
    })).status).toBe(200);
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.name));
    const editor = page.locator('[data-document-body] .tiptap[contenteditable="true"]').first();
    const checkStructure = async () => {
      await expect(editor.locator("p code")).toHaveText("$$ literal $$");
      await expect(editor.locator(".mermaid-diagram")).toHaveCount(1);
      await expect(editor.locator(".mermaid-diagram [data-document-print-graphic] img")).toHaveCount(1);
      await expect(editor.locator('[data-type="block-math"]')).toHaveAttribute("data-expression", "x + y");
      await expect(editor.locator("[data-document-block-id]")).toHaveCount(2);
    };
    await page.goto(`/${slug}/documents/${doc.id}`);
    await checkStructure();
    expect((await api.cortexRequest(content)).body.body).toBe(source);
    await editor.getByText("After the formula", { exact: true }).click();
    await page.keyboard.press("End");
    const saved = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith(`${content}/commit`));
    await page.keyboard.insertText(" 中文保留");
    await page.keyboard.press("Tab");
    expect((await saved).status()).toBe(200);
    const current = (await api.cortexRequest(content)).body;
    expect(current.version).toBe(base.version + 2);
    for (const text of [first, last, graph, "$$ literal $$", "After the formula 中文保留"]) expect(current.body).toContain(text);
    await page.reload();
    await checkStructure();
    await expect(editor.getByText("After the formula 中文保留", { exact: true })).toBeVisible();
    expect(errors).toEqual([]);
    await editor.screenshot({ path: test.info().outputPath("inline-code.png") });
  } finally { await api.cleanup(); }
});
