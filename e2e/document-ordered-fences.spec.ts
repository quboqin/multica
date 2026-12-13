import { expect, test, type Locator } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { documentBlock, documentSourceHeader, parseDocumentSource } from "../packages/core/documents/source";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off" });

for (const format of [0, 1]) {
  test("preserves ordered list paragraphs and code indentation in format " + format, async ({ page }, info) => {
    test.setTimeout(180000);
    const api = await createTestApi();
    try {
      const slug = await loginAsDefault(page);
      const doc = await api.createIssue("Ordered code examples", { kind: "doc" });
      const path = "/api/documents/" + doc.id + "/content";
      const base = (await api.cortexRequest(path)).body;
      const ids = [randomUUID(), randomUUID()];
      const list = [
        "1. Item", "", "   ~~~text", "   **Code**", "", "     Inner", "   ~~~",
        "", "2. Second", "", "   ```text", "     Indented", "   ```",
        "", "3. Review", "", "   **Ready**", "", "   **Approved**", "", "   **Published**",
        "", "   $$", "   x +", "     y", "   $$",
      ].join("\n");
      const original = documentBlock(ids[0]!, list);
      const adjacent = documentBlock(ids[1]!, "End");
      const body = format
        ? documentSourceHeader + "\n\n" + original + adjacent
        : (list + "\n\nEnd").replaceAll("\n", "\r\n");
      const seed = await api.cortexRequest(path + "/commit", "POST", {
        body, document_format: format, mutation_id: randomUUID(),
        base_version: base.version, expected_document_revision: base.document_revision,
      });
      expect(seed.status).toBe(200);
      expect(seed.body.body).toBe(body);
      const editor = page.locator('[data-document-body] .tiptap[contenteditable="true"]').first();
      await page.goto("/" + slug + "/documents/" + doc.id);
      let target = format ? "Item" : "End";
      const check = async (root: Locator) => {
        await expect(root).toContainText(target, { timeout: 60000 });
        await expect(root.locator("ol strong")).toHaveText(["Ready", "Approved", "Published"]);
        if (root === editor) {
          await expect(root.locator('ol [data-type="block-math"]')).toHaveAttribute("data-expression", "x +\n  y");
        }
        const code = root.locator("ol pre code");
        await expect(code).toHaveCount(2);
        // toHaveText with strings would normalize significant whitespace.
        expect(await code.allTextContents()).toEqual(["**Code**\n\n  Inner", "  Indented"]);
      };
      await check(editor);
      let saved = seed.body;
      for (let pass = 1; pass <= 3; pass++) {
        const response = page.waitForResponse(r =>
          r.request().method() === "POST" && new URL(r.url()).pathname === path + "/commit");
        await editor.getByText(target, { exact: true }).click();
        await page.keyboard.press("End");
        await page.keyboard.insertText("文");
        target += "文";
        expect((await response).status()).toBe(200);
        saved = (await api.cortexRequest(path)).body;
        expect(saved.version).toBe(seed.body.version + pass);
        expect(saved.body).toContain(target);
        await writeFile(info.outputPath("save-" + pass + ".md"), saved.body);
        expect(saved.body).toContain("\n   **Code**\n");
        expect(saved.body).toContain("\n     Inner\n");
        expect(saved.body).toContain("\n     Indented\n");
        expect(saved.body).toContain("\n   **Ready**\n\n   **Approved**\n\n   **Published**\n");
        expect(saved.body).toContain("\n   $$\n   x +\n     y\n   $$");
        if (format) {
          const parsed = parseDocumentSource(saved.body);
          expect(parsed.blocks.map(block => block.id)).toEqual(ids);
          expect(parsed.blocks[1]!.raw).toBe(adjacent);
        }
        await page.reload();
        await check(editor);
      }
      await page.getByRole("button", { name: "Export document", exact: true }).click();
      const [file, snapshot] = await Promise.all([
        page.waitForEvent("download"),
        page.waitForResponse(r => new URL(r.url()).pathname === `/api/documents/${doc.id}/exports/snapshot`),
        page.getByRole("button", { name: "Markdown ZIP", exact: true }).click(),
      ]);
      expect(snapshot.status()).toBe(200);
      expect(await snapshot.json()).toMatchObject({
        body: saved.body, version: saved.version, document_revision: saved.document_revision,
      });
      await file.saveAs(info.outputPath("ordered.zip"));
      await page.getByRole("tab", { name: "Versions", exact: true }).click();
      await page.getByRole("button", { name: new RegExp("^v" + saved.version + " ·") }).click();
      const history = page.getByRole("region", { name: "Version preview", exact: true }).locator("article");
      await check(history);
      await history.screenshot({ path: info.outputPath("ordered-" + format + ".png") });
      expect((await api.cortexRequest(path)).body).toMatchObject({
        body: saved.body, version: saved.version, document_revision: saved.document_revision,
      });
    } finally {
      await api.cleanup();
    }
  });
}
