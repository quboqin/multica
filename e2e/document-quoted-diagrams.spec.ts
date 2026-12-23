import { expect, test, type Locator } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { documentBlock, documentSourceDiagrams, documentSourceHeader, parseDocumentSource } from "../packages/core/documents/source";
import { TestApiClient } from "./fixtures";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off" });

for (const placement of ["quoted", "direct"]) for (const format of [0, 1]) {
  const direct = placement === "direct";
  test(`keeps ${placement} diagram sources across edits and reloads in format ${format}`, async ({ page, browser }, info) => {
    test.setTimeout(180000);
    const api = await createTestApi();
    const reader = new TestApiClient();
    const context = await browser.newContext();
    try {
      await page.setViewportSize({ width: 1600, height: 1600 });
      const slug = await loginAsDefault(page);
      const doc = await api.createIssue(`Synthetic ${placement} source diagrams`, { kind: "doc" });
      const path = "/api/documents/" + doc.id + "/content";
      const base = (await api.cortexRequest(path)).body;
      const ids = [randomUUID(), randomUUID()];
      const gap = format ? "\t" : "    ";
      const fence = (indent: number, language: string, lines: string[]) =>
        ["~~~" + language, ...lines, "~~~"].map(line => " ".repeat(indent) + (direct ? "" : "> ") + line);
      const mermaid = ["flowchart LR", "  A-->B"];
      const plantuml = ["@startuml", "  A -> B", "@enduml"];
      const list = [
        "- Parent", "", "  a." + gap + "Child", "",
        ...fence(8, "mermaid", mermaid), "",
        ...(direct ? ["        > Child note", ""] : []),
        "  > Return", "", "Control", "",
        "IV)    Roman", "", ...fence(7, "plantuml", plantuml), "", "       > Real",
      ].join("\n");
      const projected = (lines: string[]) => lines.map(line => direct ? "    " + line : line).join("\n");
      const checkSources = (raw: string) => {
        const blockId = format ? ids[0] : "";
        expect(documentSourceDiagrams(parseDocumentSource(raw))).toEqual([
          { blockId, language: "mermaid", source: projected(mermaid) },
          { blockId, language: "plantuml", source: projected(plantuml) },
        ]);
      };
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
      checkSources(seed.body.body);
      const editor = page.locator('[data-document-body] .tiptap[contenteditable="true"]').first();
      await page.goto("/" + slug + "/documents/" + doc.id);
      let target = format ? "Parent" : "End";
      const check = async (root: Locator) => {
        await expect(root).toContainText(target, { timeout: 60000 });
        const container = direct ? "" : "blockquote ";
        const frame = root.locator("ul ol li " + container + ".mermaid-diagram-frame");
        await expect(frame).toHaveAttribute("srcdoc", /<svg/, { timeout: 30000 });
        const diagram = root.locator("ol li " + container + "[data-document-plantuml] img");
        await expect(diagram).toBeVisible({ timeout: 30000 });
        await diagram.evaluate(async img => { await (img as HTMLImageElement).decode(); });
        if (direct) await expect(root.locator("ul ol li > blockquote")).toHaveText("Child note");
        await expect(root.locator("ul > li > blockquote")).toHaveText("Return");
        await expect(root.locator("ol > li > blockquote").last()).toHaveText("Real");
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
        checkSources(saved.body);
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
      await file.saveAs(info.outputPath(placement + "-diagrams.zip"));
      await page.getByRole("tab", { name: "Versions", exact: true }).click();
      await page.getByRole("button", { name: new RegExp("^v" + saved.version + " ·") }).click();
      const history = page.getByRole("region", { name: "Version preview", exact: true }).locator("article");
      await check(history);
      await history.screenshot({ path: info.outputPath(placement + "-diagrams-" + format + ".png") });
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
