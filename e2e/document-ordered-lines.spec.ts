import { expect, test, type Locator } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { documentBlock, documentSourceHeader, parseDocumentSource } from "../packages/core/documents/source";
import { TestApiClient } from "./fixtures";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off" });

for (const format of [0, 1]) {
  test("preserves ordered item lines through editing, history and read-only access in format " + format, async ({ page, browser }, info) => {
    test.setTimeout(180000);
    const api = await createTestApi();
    const reader = new TestApiClient();
    const context = await browser.newContext();
    try {
      const slug = await loginAsDefault(page);
      const doc = await api.createIssue("Ordered steps", { kind: "doc" });
      const path = "/api/documents/" + doc.id + "/content";
      const base = (await api.cortexRequest(path)).body;
      const ids = [randomUUID(), randomUUID()];
      const list = [
        "9. Heading", "     Continuation", "", "   **After**",
        "10. Next  ", "    Finish", "", "    - child",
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
      let target = format ? "After" : "End";
      const check = async (root: Locator) => {
        await expect(root).toContainText(target, { timeout: 60000 });
        const list = root.locator("ol");
        await expect(list).toHaveAttribute("start", "9");
        const items = list.locator(":scope > li");
        await expect(items).toHaveCount(2);
        await expect(items.first()).toContainText("Heading Continuation");
        await expect(items.first().locator("strong")).toHaveText(format ? target : "After");
        await expect(items.nth(1)).toContainText("Next");
        await expect(items.nth(1)).toContainText("Finish");
        await expect(items.nth(1).locator("br")).toHaveCount(1);
        await expect(items.nth(1).locator("ul li")).toHaveText("child");
      };
      await check(editor);
      let saved = seed.body;
      for (let pass = 1; pass <= 3; pass++) {
        const response = page.waitForResponse(r =>
          r.request().method() === "POST" && new URL(r.url()).pathname === path + "/commit");
        const text = editor.getByText(target, { exact: true });
        await text.click();
        await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowRight" : "End");
        await expect.poll(() => text.evaluate(node => {
          const selection = window.getSelection();
          if (!selection?.isCollapsed || !node.contains(selection.anchorNode)) return null;
          const range = document.createRange();
          range.selectNodeContents(node);
          range.setEnd(selection.anchorNode!, selection.anchorOffset);
          return range.toString();
        })).toBe(target);
        await page.keyboard.insertText("文");
        target += "文";
        expect((await response).status()).toBe(200);
        saved = (await api.cortexRequest(path)).body;
        expect(saved.version).toBe(seed.body.version + pass);
        expect(saved.body).toContain(target);
        await writeFile(info.outputPath("save-" + pass + ".md"), saved.body);
        expect.soft(saved.body).toContain("9. Heading\n     Continuation\n");
        expect.soft(saved.body).toContain("10. Next  \n    Finish\n");
        if (format) {
          const parsed = parseDocumentSource(saved.body);
          expect(parsed.blocks.map(block => block.id)).toEqual(ids);
          expect(parsed.blocks[1]!.raw).toBe(adjacent);
        }
        await page.reload();
        await check(editor);
        expect.soft(await editor.locator("ol > li > p").first().textContent()).toBe("Heading\n  Continuation");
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
      await file.saveAs(info.outputPath("ordered-lines.zip"));
      await page.getByRole("tab", { name: "Versions", exact: true }).click();
      await page.getByRole("button", { name: new RegExp("^v" + saved.version + " ·") }).click();
      const history = page.getByRole("region", { name: "Version preview", exact: true }).locator("article");
      await check(history);
      await history.screenshot({ path: info.outputPath("ordered-lines-" + format + ".png") });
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
