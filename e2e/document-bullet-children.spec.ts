import { expect, test, type Locator } from "@playwright/test";
import { readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { documentBlock, documentSourceHeader, parseDocumentSource } from "../packages/core/documents/source";
import { TestApiClient } from "./fixtures";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off" });

for (const { format, numeric } of [0, 1].flatMap(format => [
  { format, numeric: false },
  { format, numeric: true },
])) {
  const kind = numeric ? "numeric" : "lettered";
  test(`keeps ${kind} sublists under bullets and tasks after saving in format ${format}`, async ({ page, browser }, info) => {
    test.setTimeout(180000);
    const api = await createTestApi();
    const reader = new TestApiClient();
    const context = await browser.newContext();
    try {
      const slug = await loginAsDefault(page);
      const doc = await api.createIssue("Task descendants", { kind: "doc" });
      const path = "/api/documents/" + doc.id + "/content";
      const base = (await api.cortexRequest(path)).body;
      const ids = [randomUUID(), randomUUID()];
      const list = [
        "- Heading", "", numeric ? "  10. Tenth" : "  a. Letter", "",
        numeric ? "      > First note" : "     > First note", "", "  > Bullet return", "",
        ...(numeric ? [
          "More", "",
          "- Parent", "", "  1. Child", "", "     > Child note", "", "  **Parent note**", "",
        ] : []),
        "Tasks", "",
        "- [ ] Pending", "", numeric ? "  10. Pending step" : "  IV) Roman", "", "      > Second note", "", "  > Pending return", "",
        "- [x] Done", "", numeric ? "  1. Final" : "  a. Final", "", "     > Last note", "", "  > Done return",
        ...(numeric ? [
          "", "Blocks", "",
          "- Section", "", "  1. Title step", "", "     > Title note", "", "  ### Section title", "",
          "- Example", "", "  10. Code step", "", "      > Code note", "", "  ~~~js", "    code", "  ~~~", "",
          "- Calculation", "", "  1. Math step", "", "     > Math note", "", "  $$", "  a + b", "  $$",
        ] : []),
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
      const target = format ? "Heading" : "End";
      const check = async (root: Locator, text: string) => {
        await expect(root).toContainText(text, { timeout: 60000 });
        if (numeric) {
          expect(await root.locator("ul ol").evaluateAll(lists =>
            lists.map(list => (list as HTMLOListElement).start))).toEqual([10, 1, 10, 1, 1, 10, 1]);
          await expect(root.locator("ul h3")).toHaveText("Section title");
          expect(await root.locator("ul pre code").allTextContents()).toEqual(["  code"]);
          await expect(root.locator("ul ol :is(h3, pre, [data-type=block-math])")).toHaveCount(0);
          if (root === editor) {
            await expect(root.locator("ul [data-type=block-math]")).toHaveAttribute("data-expression", "a + b");
          }
          expect(await root.locator("strong").evaluateAll(nodes => nodes.map(node =>
            [node.textContent, !!node.closest("ul"), !!node.closest("ol")]))).toEqual([["Parent note", true, false]]);
        }
        const shape = await root.locator("blockquote").evaluateAll(quotes => quotes.map(quote =>
          [quote.textContent?.trim(), !!quote.closest("ul ol")]));
        expect(shape).toEqual([
          ["First note", true], ["Bullet return", false],
          ...(numeric ? [["Child note", true]] : []),
          ["Second note", true], ["Pending return", false],
          ["Last note", true], ["Done return", false],
          ...(numeric ? [["Title note", true], ["Code note", true], ["Math note", true]] : []),
        ]);
        expect(await root.locator('li input[type="checkbox"]').evaluateAll(boxes =>
          boxes.map(box => (box as HTMLInputElement).checked))).toEqual([false, true]);
      };
      const download = async (version: number) => {
        const formats: [string, string][] = [["Markdown ZIP", "zip"]];
        if (process.env.OFFICE_PREVIEW_URL) formats.push(["DOCX", "docx"], ["PDF", "pdf"]);
        for (const [label, extension] of formats) {
          await page.getByRole("button", { name: "Export document", exact: true }).click();
          const [file] = await Promise.all([
            page.waitForEvent("download", { timeout: 120000 }),
            page.getByRole("button", { name: label, exact: true }).click(),
          ]);
          const output = info.outputPath("v" + version + "." + extension);
          await file.saveAs(output);
          const prefix = extension === "pdf" ? "%PDF-" : "PK";
          expect((await readFile(output)).subarray(0, prefix.length).toString()).toBe(prefix);
        }
      };
      await check(editor, target);
      await writeFile(info.outputPath("v2.md"), body);
      if (!format) await download(seed.body.version);
      const response = page.waitForResponse(r =>
        r.request().method() === "POST" && new URL(r.url()).pathname === path + "/commit");
      await editor.getByText(target, { exact: true }).click();
      await page.keyboard.press("End");
      await page.keyboard.insertText("文");
      const edited = target + "文";
      expect((await response).status()).toBe(200);
      const saved = (await api.cortexRequest(path)).body;
      expect(saved.version).toBe(seed.body.version + 1);
      expect(saved.body).toContain(edited);
      await writeFile(info.outputPath("v3.md"), saved.body);
      if (format) {
        const parsed = parseDocumentSource(saved.body);
        expect(parsed.blocks.map(block => block.id)).toEqual(ids);
        expect(parsed.blocks[1]!.raw).toBe(adjacent);
      }
      await page.reload();
      await check(editor, edited);
      await download(saved.version);
      await page.getByRole("tab", { name: "Versions", exact: true }).click();
      await page.getByRole("button", { name: new RegExp("^v" + saved.version + " ·") }).click();
      const history = page.getByRole("region", { name: "Version preview", exact: true }).locator("article");
      await check(history, edited);
      await page.getByRole("button", { name: new RegExp("^v" + seed.body.version + " ·") }).click();
      await expect(history).not.toContainText(edited);
      await check(history, target);
      await history.screenshot({ path: info.outputPath(kind + "-children-" + format + ".png") });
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
      await check(article, edited);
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
