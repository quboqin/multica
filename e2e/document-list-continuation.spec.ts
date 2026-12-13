import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { documentBlock, documentSourceHeader, parseDocumentSource } from "../packages/core/documents/source";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off" });

for (const format of [0, 1]) {
  test("keeps list paragraphs after repeated saves in document format " + format, async ({ page }, info) => {
    test.setTimeout(180000);
    const api = await createTestApi();
    try {
      const slug = await loginAsDefault(page);
      const doc = await api.createIssue("Review checklist", { kind: "doc" });
      const path = "/api/documents/" + doc.id + "/content";
      const list = ["- [ ] Review", "  **Pending**", "- [x] Done", "", "  **Approved**"].join("\n");
      const sibling = ["- Notes", "", "  **Details**", "", "~~~text", "**Example**", "~~~"].join("\n");
      const ids = [randomUUID(), randomUUID(), randomUUID()] as const;
      const original = documentBlock(ids[0], list);
      const untouched = documentBlock(ids[1], sibling);
      const body = format
        ? documentSourceHeader + "\n\n" + original + untouched + documentBlock(ids[2], "End")
        : [list, sibling, "End"].join("\n\n").replaceAll("\n", "\r\n");
      const base = (await api.cortexRequest(path)).body;
      const seed = await api.cortexRequest(path + "/commit", "POST", {
        body, mutation_id: randomUUID(), document_format: format,
        base_version: base.version, expected_document_revision: base.document_revision,
      });
      expect(seed.status).toBe(200);
      expect(seed.body.body).toBe(body);
      const editor = page.locator('[data-document-body] .tiptap[contenteditable="true"]').first();
      await page.goto('/' + slug + '/documents/' + doc.id);
      let checked = false;
      let tail = "End";
      let saved = seed.body;
      const check = async (root: typeof editor) => {
        await expect(root).toContainText(tail, { timeout: 60000 });
        await expect(root.locator('input[type="checkbox"]').first()).toBeChecked({ checked });
        await expect(root.locator('input[type="checkbox"]').nth(1)).toBeChecked();
        await expect(root.locator("strong")).toHaveText(["Pending", "Approved", "Details"]);
        await expect(root.locator("pre")).toHaveText("**Example**");
      };
      await check(editor);
      for (let pass = 1; pass <= 5; pass++) {
        const response = page.waitForResponse(r =>
          r.request().method() === "POST" && new URL(r.url()).pathname === path + "/commit");
        if (pass === 1) {
          await editor.getByText(tail, { exact: true }).click();
          await page.keyboard.press("End");
          await page.keyboard.insertText(" 中文");
          tail += " 中文";
        } else {
          await editor.locator('input[type="checkbox"]').first().click();
          checked = !checked;
        }
        expect((await response).status()).toBe(200);
        saved = (await api.cortexRequest(path)).body;
        expect(saved.version).toBe(seed.body.version + pass);
        expect(saved.body).toContain(tail);
        await writeFile(info.outputPath("save-" + pass + ".md"), saved.body);
        if (format) {
          const parsed = parseDocumentSource(saved.body);
          expect(parsed.blocks.map(block => block.id)).toEqual(ids);
          expect(parsed.blocks[1]!.raw).toBe(untouched);
          if (pass === 1) expect(parsed.blocks[0]!.raw).toBe(original);
        }
        await page.reload();
        await check(editor);
      }
      await page.getByRole("tab", { name: "Versions", exact: true }).click();
      await page.getByRole("button", { name: new RegExp("^v" + saved.version + " ·") }).click();
      const history = page.getByRole("region", { name: "Version preview", exact: true }).locator("article");
      await check(history);
      await history.screenshot({ path: info.outputPath("paragraphs-" + format + ".png") });
      expect((await api.cortexRequest(path)).body).toMatchObject({
        body: saved.body, version: saved.version, document_revision: saved.document_revision,
      });
    } finally {
      await api.cleanup();
    }
  });
}
