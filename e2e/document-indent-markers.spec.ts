import { expect, test, type Locator } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { documentBlock, documentSourceHeader, parseDocumentSource } from "../packages/core/documents/source";
import { TestApiClient } from "./fixtures";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off" });

for (const format of [0, 1]) for (const kind of ["numbered", "typed", "quoted"]) {
  const typed = kind === "typed";
  const quoted = kind === "quoted";
  test(`keeps Markdown markers literal inside ${kind} item code in format ${format}`, async ({ page, browser }, info) => {
    test.setTimeout(180000);
    const api = await createTestApi();
    const reader = new TestApiClient();
    const context = await browser.newContext();
    try {
      await page.setViewportSize({ width: 1600, height: 1600 });
      const slug = await loginAsDefault(page);
      const doc = await api.createIssue("Literal list markers", { kind: "doc" });
      const path = "/api/documents/" + doc.id + "/content";
      const base = (await api.cortexRequest(path)).body;
      const ids = [randomUUID(), randomUUID()];
      const list = (quoted ? [
        "- Parent", "", format ? "  a.\tChild" : "  a.    Child", "",
        "        > ~~~txt", "        > 1. literal", "        > a.\tvalue", "        > ~~~", "",
        "        > Real", "", "Control", "",
        "IV)    Roman", "", "       > ~~~txt", "       > 2. example", "       > next", "       > ~~~", "",
        "       > Return",
      ] : typed ? [
        "- Parent", "", format ? "  IV)\tRoman" : "  IV) \tRoman", "", "        > Before", "", "            a. literal",
        "            next\tvalue", "", "        > After", "", "Control", "",
        format ? "a. \tAlpha" : "a.\tAlpha", "", "        1. literal", "        next", "", "    > Real", "", "b. Sibling",
      ] : [
        "- Parent", "", "  1. Child", "", "         > sample", "         next", "", "     > Real",
        "", "- Second", "", "  10. Nested", "", "          # title", "          body", "", "      ### Actual",
        "", "- Number", "", "  1. Ordered", "", "         1. literal", "         next", "", "     > After",
        "", "- [x] Task", "", "  1. Checked", "", "         - item", "         text", "", "     > Note",
        "", "Control", "", "1. Outer", "", "   10. Inner", "", "           1. example", "           more",
        "", "       > Return", "", "   11. Sibling",
      ]).join("\n");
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
        if (quoted) {
          expect(await root.locator("li blockquote pre code").allTextContents())
            .toEqual(["1. literal\na.\tvalue", "2. example\nnext"]);
          expect(await root.locator("li pre code").count()).toBe(2);
          expect(await root.locator("ul ol li blockquote").count()).toBe(2);
          expect(await root.locator("li blockquote > p").allTextContents()).toEqual(["Real", "Return"]);
          return;
        }
        if (typed) {
          expect(await root.locator("li pre code").allTextContents()).toEqual(["a. literal\nnext\tvalue", "1. literal\nnext"]);
          expect((await root.locator("li blockquote").allTextContents()).map(value => value.trim()))
            .toEqual(["Before", "After", "Real"]);
          expect(await root.locator("ul ol li pre code").allTextContents()).toEqual(["a. literal\nnext\tvalue"]);
          expect(await root.locator("li").filter({ hasText: "Sibling" }).count()).toBe(1);
          return;
        }
        const items = root.locator("ul ol > li");
        expect(await items.locator("pre code").allTextContents()).toEqual([
          "> sample\nnext", "# title\nbody", "1. literal\nnext", "- item\ntext",
        ]);
        expect((await items.locator("blockquote").allTextContents()).map(value => value.trim()))
          .toEqual(["Real", "After", "Note"]);
        expect(await items.locator("h3").allTextContents()).toEqual(["Actual"]);
        const nested = root.locator("ol ol > li");
        await expect(nested).toHaveCount(2);
        expect(await nested.locator("pre code").allTextContents()).toEqual(["1. example\nmore"]);
        await expect(nested.first().locator("blockquote")).toHaveText("Return");
        await expect(nested.last()).toHaveText("Sibling");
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
        if (quoted) {
          expect(saved.body).toMatch(/^ +> 1\. literal\n +> a\.\tvalue$/m);
          expect(saved.body).toMatch(/^ +> 2\. example\n +> next$/m);
        } else if (typed) {
          expect(saved.body).toMatch(/^ {6}a\. literal\n {6}next\tvalue$/m);
          expect(saved.body).toMatch(/^ {3}1\. literal\n {3}next$/m);
        } else expect(saved.body).toMatch(/^ {6}1\. literal\n {6}next$/m);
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
      await file.saveAs(info.outputPath("indent-markers.zip"));
      await page.getByRole("tab", { name: "Versions", exact: true }).click();
      await page.getByRole("button", { name: new RegExp("^v" + saved.version + " ·") }).click();
      const history = page.getByRole("region", { name: "Version preview", exact: true }).locator("article");
      await check(history);
      await history.screenshot({ path: info.outputPath("indent-markers-" + format + ".png") });
      expect((await api.cortexRequest(path)).body).toMatchObject({
        body: saved.body, version: saved.version, document_revision: saved.document_revision,
      });
      const identity = await reader.login(`list-${randomUUID()}@e2e.test`, "List reader");
      await api.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
      reader.setWorkspaceId(doc.workspace_id);
      reader.setWorkspaceSlug(slug);
      await reader.markUserOnboarded();
      const access = await api.cortexRequest("/api/documents/" + doc.id + "/access", "PUT", {
        scope: "private", scope_role: "view", expected_revision: 1,
        collaborators: [{ user_id: identity.user.id, role: "view" }],
      });
      expect(access.status).toBe(200);
      const viewer = await context.newPage();
      await viewer.addInitScript(token => {
        if (window.top !== window) return;
        localStorage.setItem("multica_token", token!);
        localStorage.setItem("multica:chat:isOpen", "false");
      }, reader.getToken());
      await viewer.goto("/" + slug + "/documents/" + doc.id);
      const article = viewer.locator("[data-document-body]");
      await check(article);
      await expect(article.locator('[contenteditable="true"]')).toHaveCount(0);
      expect((await reader.cortexRequest(path)).body).toMatchObject({
        body: saved.body, version: saved.version, document_revision: saved.document_revision,
      });
    } finally {
      await context.close();
      await reader.cleanup();
      await api.cleanup();
    }
  });
}
