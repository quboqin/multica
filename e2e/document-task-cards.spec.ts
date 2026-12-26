import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { TestApiClient } from "./fixtures";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off" });

test("keeps checklist attachments with their tasks across editing, history and ZIP export", async ({ page, browser }, info) => {
  test.setTimeout(120000);
  await page.setViewportSize({ width: 1600, height: 1200 });
  const api = await createTestApi();
  const reader = new TestApiClient();
  const context = await browser.newContext();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Checklist with supporting files", { kind: "doc" });
    const identity = await reader.login(`checklist-${randomUUID()}@e2e.test`, "Checklist reader");
    await api.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
    reader.setWorkspaceId(doc.workspace_id);
    reader.setWorkspaceSlug(slug);
    await reader.markUserOnboarded();
    const active = await api.uploadOfficeAttachment(doc.id, "mixed.txt", Buffer.from("mixed\n"));
    const sample = await api.uploadOfficeAttachment(doc.id, "sample.txt", Buffer.from("code only\n"));
    const card = (name: string, id = active.id) => `!file[${name}](/api/attachments/${id}/download)`;
    const example = card("示例.txt", sample.id);
    const body = [
      "- [x] " + card("inline.txt"),
      "- [ ] Review", "  " + card("预算(甲)__字段__.txt"), "  **After**",
      "- [x] Next", "  - [ ] Inner", "    " + card("附件__乙__.txt"), "    **Tail**", "",
      "> - [x] Compare", ">   " + card("引用__丙__.txt"), ">   **Quoted**", "",
      "~~~text", example, "~~~", "",
      "End of fixture",
    ].join("\r\n");
    const path = "/api/documents/" + doc.id;
    const base = (await api.cortexRequest(path + "/content")).body;
    const saved = await api.cortexRequest(path + "/content/commit", "POST", {
      body, mutation_id: randomUUID(), document_format: 0,
      base_version: base.version, expected_document_revision: base.document_revision,
    });
    expect(saved.status).toBe(200);
    expect(saved.body.body).toBe(body);
    await page.goto(`/${slug}/documents/${doc.id}`);
    const editor = page.locator('[data-document-body] .tiptap[contenteditable="true"]').first();
    await expect(editor).toContainText("End of fixture", { timeout: 60000 });
    const checkCards = async (root: typeof editor, reviewed = false) => {
      const tasks = root.locator('input[type="checkbox"]');
      await expect(tasks).toHaveCount(5);
      for (const [index, checked] of [true, reviewed, true, false, true].entries()) {
        await expect(tasks.nth(index)).toBeChecked({ checked });
      }
      await expect(root.locator("li").first()).toContainText("!fileinline.txt");
      await expect(root.getByText("预算(甲)__字段__.txt", { exact: true })).toBeVisible();
      await expect(root.locator("li li")).toContainText("附件__乙__.txt");
      await expect(root.locator("blockquote li")).toContainText("引用__丙__.txt");
      await expect(root.locator("strong")).toHaveText(["After", "Tail", "Quoted"]);
      await expect(root.locator("pre")).toHaveText(example);
    };
    await checkCards(editor);
    await page.getByRole("button", { name: "Export document", exact: true }).click();
    const [file, response] = await Promise.all([
      page.waitForEvent("download"),
      page.waitForResponse(r => new URL(r.url()).pathname === path + "/exports/snapshot"),
      page.getByRole("button", { name: "Markdown ZIP", exact: true }).click(),
    ]);
    await file.saveAs(info.outputPath("task-cards.zip"));
    expect(response.status()).toBe(200);
    const snapshot = await response.json();
    expect(snapshot.body).toBe(body);
    expect(snapshot.resources).toHaveLength(1);
    expect(snapshot.resources[0].attachment_id).toBe(active.id);
    expect(snapshot.missing_resources).toEqual([]);
    await writeFile(info.outputPath("cards.json"), JSON.stringify({
      body, active: active.id, sample: sample.id, version: snapshot.version, hash: snapshot.source_hash,
    }));
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    await page.getByRole("button", { name: new RegExp(`^v${saved.body.version} ·`) }).click();
    const history = page.getByRole("region", { name: "Version preview", exact: true }).locator("article");
    await expect(history).toContainText("End of fixture");
    await checkCards(history);
    await history.screenshot({ path: info.outputPath("tasks.png") });
    expect((await api.cortexRequest(path + "/content")).body).toMatchObject({
      body, version: saved.body.version, document_revision: saved.body.document_revision,
    });

    await page.getByRole("button", { name: "Back to document", exact: true }).click();
    const commit = page.waitForResponse(r =>
      r.request().method() === "POST" && new URL(r.url()).pathname === path + "/content/commit");
    await editor.locator('input[type="checkbox"]').nth(1).click();
    expect((await commit).status()).toBe(200);
    const current = (await api.cortexRequest(path + "/content")).body;
    expect(current.version).toBe(saved.body.version + 1);
    expect(current.body).toContain("- [x] Review");
    expect(current.body.split(example)).toHaveLength(2);
    expect(current.body.split(active.id)).toHaveLength(5);
    await page.reload();
    await expect(editor).toContainText("End of fixture");
    await checkCards(editor, true);

    const access = await api.cortexRequest(path + "/access", "PUT", {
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
    await expect(article).toContainText("End of fixture");
    await checkCards(article, true);
    await expect(article.locator('input[type="checkbox"]:enabled')).toHaveCount(0);
    expect((await reader.cortexRequest(path + "/content")).body).toMatchObject({
      body: current.body, version: current.version, document_revision: current.document_revision,
    });
  } finally {
    await context.close();
    await reader.cleanup();
    await api.cleanup();
  }
});
