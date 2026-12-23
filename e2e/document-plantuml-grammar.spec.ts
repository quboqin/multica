import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1440, height: 1000 } });
for (const [kind, expression, count] of [
  ["regex", "ab(c|d)ef", 11],
  ["ebnf", 'R = "0" | "1";', 7],
] as const) {
  test(`preflights and preserves a PlantUML ${kind} diagram while editing adjacent text`, async ({ page }) => {
    test.setTimeout(120000);
    const api = await createTestApi();
    try {
      const slug = await loginAsDefault(page);
      const doc = await api.createIssue(`Grammar preview: ${kind}`, { kind: "doc", description: "Draft" });
      const content = `/api/documents/${doc.id}/content`;
      const base = (await api.cortexRequest(content)).body;
      const graph = crypto.randomUUID();
      const tail = crypto.randomUUID();
      const source = `@start${kind}\n${expression}\n@end${kind}`;
      const body = [
        "<!-- multica-document:1 -->", "", `<!-- multica:block ${graph} -->`,
        "```plantuml", source, "```", "", `<!-- multica:block ${tail} -->`, "Explanation", "",
      ].join("\n");
      expect((await api.cortexRequest(`${content}/commit`, "POST", {
        mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
        body, document_format: 1,
      })).status).toBe(200);

      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.name));
      const editor = page.locator('[data-document-body] .tiptap[contenteditable="true"]').first();
      const checkDiagram = async () => {
        const image = editor.getByRole("img", { name: "PlantUML", exact: true });
        await expect(image).toBeVisible({ timeout: 30000 });
        expect(await image.evaluate(async (img: HTMLImageElement) => {
          await img.decode();
          return img.naturalWidth > 0 && img.naturalHeight > 0;
        })).toBe(true);
        await expect(editor.locator(".code-block-wrapper > pre code")).toHaveText(source);
      };
      await page.goto(`/${slug}/documents/${doc.id}`);
      await checkDiagram();
      expect((await api.cortexRequest(content)).body.body).toBe(body);
      await editor.getByText("Explanation", { exact: true }).click();
      await page.keyboard.press("End");
      const analyzed = page.waitForResponse(response => new URL(response.url()).pathname === `/api/documents/${doc.id}/analyze/plantuml`);
      const saved = page.waitForResponse(response => response.url().endsWith(`${content}/commit`) && response.request().method() === "POST");
      await page.keyboard.insertText(" 语法示例");
      await page.keyboard.press("Tab");
      const [analysis, commit] = await Promise.all([analyzed, saved]);
      expect(analysis.status()).toBe(200);
      expect(await analysis.json()).toMatchObject({ kind, status: "counted", count });
      expect(commit.status()).toBe(200);
      const current = (await api.cortexRequest(content)).body;
      expect(current.version).toBe(base.version + 2);
      for (const text of [source, graph, tail, "Explanation 语法示例"]) expect(current.body).toContain(text);
      await page.reload();
      await checkDiagram();
      await expect(editor.getByText("Explanation 语法示例", { exact: true })).toBeVisible();
      expect(errors).toEqual([]);
      await editor.screenshot({ path: test.info().outputPath(`plantuml-${kind}.png`) });
    } finally { await api.cleanup(); }
  });
}
