import { expect, test, type Locator } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { documentBlock, documentSourceHeader, parseDocumentSource } from "../packages/core/documents/source";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off" });

for (const format of [0, 1]) {
  test("keeps child paragraphs after quotes distinct from indented code in format " + format, async ({ page }, info) => {
    test.setTimeout(180000);
    const api = await createTestApi();
    try {
      const slug = await loginAsDefault(page);
      const doc = await api.createIssue("Nested continuation", { kind: "doc" });
      const path = "/api/documents/" + doc.id + "/content";
      const base = (await api.cortexRequest(path)).body;
      const ids = [randomUUID(), randomUUID()];
      const list = [
        "- Parent", "", "  1. Child", "", "     > Note", "", "      Detail", "",
        "- Second", "", "  10. Child", "", "      > Note", "", "      **More**", "",
        "- [x] Task", "", "  1. Checked", "", "     > Note", "", "\t\tPending", "",
        "Control", "", "1. Example", "", "       literal", "", "         extra",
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
      let target = format ? "Parent" : "End";
      const check = async (root: Locator) => {
        await expect(root).toContainText(target, { timeout: 60000 });
        await expect(root.locator("ul ol > li > p")).toHaveCount(6);
        await expect(root.locator("pre code")).toHaveCount(1);
        const lines = await root.locator("ul ol > li > p").allTextContents();
        expect(lines.map(line => line.trim())).toEqual([
          "Child", "Detail", "Child", "More", "Checked", "Pending",
        ]);
        expect(await root.locator("ol strong").allTextContents()).toEqual(["More"]);
        expect(await root.locator("pre code").allTextContents()).toEqual(["literal\n\n  extra"]);
        await expect(root.locator('input[type="checkbox"]')).toBeChecked();
      };
      await check(editor);
      let saved = seed.body;
      for (let pass = 1; pass <= 2; pass++) {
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
        expect(saved.body).toMatch(/^ {7}Detail$/m);
        expect(saved.body).toMatch(/^ {6}\*\*More\*\*$/m);
        expect(saved.body).toMatch(/^ {9}Pending$/m);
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
      await file.saveAs(info.outputPath("child-indent.zip"));
      await page.getByRole("tab", { name: "Versions", exact: true }).click();
      await page.getByRole("button", { name: new RegExp("^v" + saved.version + " ·") }).click();
      const history = page.getByRole("region", { name: "Version preview", exact: true }).locator("article");
      await check(history);
      await history.screenshot({ path: info.outputPath("child-indent-" + format + ".png") });
      expect((await api.cortexRequest(path)).body).toMatchObject({
        body: saved.body, version: saved.version, document_revision: saved.document_revision,
      });
    } finally {
      await api.cleanup();
    }
  });
}
