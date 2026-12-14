import { randomUUID } from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { TestApiClient } from "./fixtures";

test.use({ trace: "off", video: "off", viewport: { width: 1440, height: 960 } });

test("a collaborator can download only the local draft after the owner deletes the document", async ({ page }) => {
  await checkDeletedDraft(page, false);
});

test("the latest unsaved edit survives deletion even when draft storage is full", async ({ page }) => {
  await checkDeletedDraft(page, true);
});

async function expectSource(page: Page, button: Locator, body: string) {
  const pending = page.waitForEvent("download");
  await button.click();
  const file = await pending;
  expect(file.suggestedFilename()).toBe("document.source.md");
  const chunks: Buffer[] = [];
  for await (const chunk of await file.createReadStream()) chunks.push(chunk);
  expect(Buffer.concat(chunks)).toEqual(Buffer.from(body));
}

async function checkDeletedDraft(page: Page, storageFull: boolean) {
  const context = page.context();
  test.setTimeout(120000);
  const owner = new TestApiClient();
  const editor = new TestApiClient();
  const name = "deleted-draft-" + randomUUID().slice(0, 8);
  let deleted = false;
  try {
    await owner.login(name + "@multica.ai", "Owner");
    const ws = await owner.ensureWorkspace("Draft recovery", name);
    const { user } = await editor.login(name + "-editor@multica.ai", "Editor");
    await owner.addTestWorkspaceMember(ws.id, user.id);
    editor.setWorkspaceId(ws.id);
    editor.setWorkspaceSlug(ws.slug);
    await editor.markUserOnboarded();
    const original = "Original server paragraph";
    const doc = await owner.createIssue("Shared draft", { kind: "doc", description: original });
    const path = "/api/documents/" + doc.id;
    expect((await owner.cortexRequest(path + "/access", "PUT", {
      scope: "private", scope_role: "view", expected_revision: 1,
      collaborators: [{ user_id: user.id, role: "edit" }],
    })).status).toBe(200);
    await page.addInitScript(token => {
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, editor.getToken());
    await page.goto(`/${ws.slug}/documents/${doc.id}`);
    const field = page.locator('[data-document-body] .tiptap[contenteditable="true"]').first();
    await expect(field).toHaveText(original, { timeout: 30000 });
    const local = "本机尚未提交的修改";
    const drafts = () => page.evaluate(id => Object.keys(localStorage)
      .filter(key => key.startsWith("document-draft:1:") && key.includes(id))
      .map(key => JSON.parse(localStorage.getItem(key)!)), doc.id);
    await context.setOffline(true);
    await field.fill(local);
    await expect(page.getByText("Saved locally · not yet synced", { exact: true })).toBeVisible();
    await expect.poll(drafts).toMatchObject([{ body: local, scope: {
      actorId: user.id, workspaceId: ws.id, documentId: doc.id,
    } }]);
    const [saved] = await drafts();
    const download = page.getByRole("button", { name: "Download source", exact: true });
    const latest = "Only in memory 最新修改";
    const warning = page.getByText("Draft is not safely saved on this device", { exact: true });
    if (storageFull) {
      await page.evaluate(id => {
        const write = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key.startsWith("document-draft:1:") && key.endsWith(id)) {
            throw new DOMException("Draft storage is full", "QuotaExceededError");
          }
          write.call(this, key, value);
        };
      }, saved.id);
      await field.fill(latest);
      await expect(warning).toBeVisible();
      await expectSource(page, download, latest);
      expect(await drafts()).toEqual([saved]);
    }
    const initial = (await owner.cortexRequest(path + "/content")).body;
    expect(initial.body).toBe(original);
    expect((await owner.cortexRequest("/api/issues/" + doc.id, "DELETE")).status).toBe(204);
    deleted = true;
    for (const api of [editor, owner]) {
      expect((await api.cortexRequest(path + "/content")).status).toBe(404);
      expect((await api.cortexRequest(path + "/access")).status).toBe(404);
    }
    // Exercise server authorization independently of the page's local-only actions.
    expect((await editor.cortexRequest(path + "/content/commit", "POST", {
      mutation_id: randomUUID(), base_version: initial.version,
      expected_document_revision: initial.document_revision, document_format: 0, body: local,
    })).status).toBe(404);
    expect((await editor.cortexRequest(path + "/copies", "POST", {
      mutation_id: randomUUID(), source_version: initial.version,
      title: "Private draft", document_format: 0, body: local,
    })).status).toBe(404);

    const writes: string[] = [];
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname.startsWith(path + "/") && request.method() !== "GET" && request.method() !== "OPTIONS") {
        writes.push(request.method());
      }
    });
    await context.setOffline(false);
    const unavailable = page.getByText("This document is unavailable or you no longer have access.", { exact: true });
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      await expect(unavailable).toBeVisible({ timeout: 30000 });
      await expect(field).toHaveCount(0);
      await expect(page.getByText(original, { exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Save private copy" })).toHaveCount(0);
      expect(await drafts()).toMatchObject([{ id: saved.id, body: local, scope: saved.scope }]);
      await expect(page.getByText(local, { exact: true })).toHaveCount(0);
      await expect(page.getByText(latest, { exact: true })).toHaveCount(0);
      if (storageFull && !reload) {
        const current = page.getByRole("alert").filter({ hasText: "before closing" });
        await expect(current).toBeVisible();
        await expectSource(page, current.getByRole("button", { name: "Download source" }), latest);
      } else {
        await expect(download).toHaveCount(1);
      }
      if (storageFull ? !reload : reload) {
        await unavailable.locator("..").screenshot({ path: test.info().outputPath("local-draft.png") });
      }
      const stored = page.getByRole("region", { name: "Recover local drafts" });
      await expectSource(page, stored.getByRole("button", { name: "Download source" }), local);
    }
    expect(await drafts()).toMatchObject([{ id: saved.id, body: local, scope: saved.scope }]);
    expect(writes).toEqual([]);
  } finally {
    await context.setOffline(false);
    if (!deleted) await owner.cleanup();
    await editor.cleanup();
  }
}
