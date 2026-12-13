import { expect, test, type Locator } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { documentBlock, documentSourceHeader, parseDocumentSource } from "../packages/core/documents/source";
import { TestApiClient } from "./fixtures";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off" });

for (const format of [0, 1]) {
  test("returns to parent blocks after a nested ordered list in format " + format, async ({ page, browser }, info) => {
    test.setTimeout(180000);
    const api = await createTestApi();
    const reader = new TestApiClient();
    const context = await browser.newContext();
    try {
      const slug = await loginAsDefault(page);
      const doc = await api.createIssue("Parent steps", { kind: "doc" });
      const path = "/api/documents/" + doc.id + "/content";
      const base = (await api.cortexRequest(path)).body;
      const ids = [randomUUID(), randomUUID()];
      const list = [
        "1. Heading", "", "   1. Child", "", "      *Child detail*", "",
        "      ~~~text", "        inner", "      ~~~", "",
        "   ~~~text", "     outer", "   end", "   ~~~", "", "   **Parent tail**",
        "2. Second", "", "   10. Subitem", "", "   **Second tail**", "",
        "   ```text", "     after", "", "   end", "   ```",
        "3. Third", "", "   1. Inside", "", "      > Inner quote", "",
        "   > Outer quote", "   > continued", "",
        "4. Fourth", "", "   10. More", "", "       ### Inner title", "",
        "   ### Outer title",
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
      let target = format ? "Heading" : "End";
      const check = async (root: Locator) => {
        await expect(root).toContainText(target, { timeout: 60000 });
        const parents = root.locator("ol").first().locator(":scope > li");
        await expect(parents).toHaveCount(4);
        const blocks = parents.locator("blockquote, h3");
        await expect(blocks).toHaveCount(4);
        expect.soft(await blocks.evaluateAll(nodes => nodes.map(node => [
          node.tagName, node.closest("li")?.closest("ol")?.closest("li") !== null,
          node.textContent?.replace(/\s+/g, " ").trim(),
        ]))).toEqual([
          ["BLOCKQUOTE", true, "Inner quote"], ["BLOCKQUOTE", false, "Outer quote continued"],
          ["H3", true, "Inner title"], ["H3", false, "Outer title"],
        ]);
        await expect(parents.locator("[data-document-heading-id]")).toHaveCount(0);
        const code = parents.locator("pre code");
        await expect(code).toHaveCount(3);
        // Keep leading spaces and check list ownership, including after reload.
        expect.soft(await code.evaluateAll(blocks => blocks.map(block => [
          block.closest("li")?.closest("ol")?.closest("li") !== null,
          block.textContent,
        ]))).toEqual([[true, "  inner"], [false, "  outer\nend"], [false, "  after\n\nend"]]);
        const tails = await parents.evaluateAll(items => items.map(item =>
          Array.from(item.querySelectorAll("strong")).filter(el => el.closest("li") === item)
            .map(el => el.textContent)));
        expect.soft(tails).toEqual([["Parent tail"], ["Second tail"], [], []]);
        await expect(parents.first().locator("ol li em")).toHaveText("Child detail");
        await expect(parents.nth(1).locator("ol")).toHaveAttribute("start", "10");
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
        expect.soft(saved.body).toContain("\n   **Parent tail**");
        expect.soft(saved.body).toContain("\n   **Second tail**");
        expect.soft(saved.body).toContain("\n        inner\n");
        expect.soft(saved.body).toContain("\n     outer\n   end\n");
        expect.soft(saved.body).toContain("\n     after\n");
        expect.soft(saved.body).toContain("\n   > Outer quote");
        expect.soft(saved.body).toContain("\n   ### Outer title");
        expect.soft(saved.body).not.toContain("<!-- multica:heading ");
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
      await file.saveAs(info.outputPath("parent-tail.zip"));
      await page.getByRole("tab", { name: "Versions", exact: true }).click();
      await page.getByRole("button", { name: new RegExp("^v" + saved.version + " ·") }).click();
      const history = page.getByRole("region", { name: "Version preview", exact: true }).locator("article");
      await check(history);
      await history.screenshot({ path: info.outputPath("parent-tail-" + format + ".png") });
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
      await viewer.goto(page.url());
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
