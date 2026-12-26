import { randomUUID } from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { TestApiClient } from "./fixtures";

test.use({ trace: "off", video: "off", viewport: { width: 1440, height: 960 } });

test("deletion conceals the collaborator's draft without clearing it, including on reload", async ({ page }) => {
  await checkDraft(page, "delete");
});

test("deletion also locks the latest in-memory edit when draft storage is full", async ({ page }) => {
  await checkDraft(page, "delete-full");
});

test("renewed access recovers the author's latest in-memory edit separately from the stored draft", async ({ page }) => {
  await checkDraft(page, "revoke-full");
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

async function checkDraft(page: Page, scenario: "delete" | "delete-full" | "revoke-full") {
  const storageFull = scenario !== "delete";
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
    const share = async (revision: number, allow: boolean) => {
      const change = await owner.cortexRequest(path + "/access", "PUT", {
        scope: "private", scope_role: "view", expected_revision: revision,
        collaborators: allow ? [{ user_id: user.id, role: "edit" }] : [],
      });
      expect(change.status).toBe(200);
      return change.body.revision;
    };
    const revision = await share(1, true);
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
    const originalKey = await page.evaluate(id => Object.keys(localStorage).find(key =>
      key.startsWith("document-draft:1:") && key.endsWith(id)), saved.id);
    expect(originalKey).toBeTruthy();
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
    const writes: string[] = [];
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname.startsWith(path + "/") && !["GET", "OPTIONS"].includes(request.method())) {
        writes.push(request.method());
      }
    });
    const unavailable = page.getByText("This document is unavailable or you no longer have access.", { exact: true });
    const stored = page.getByRole("region", { name: "Recover local drafts" });
    const locked = async () => {
      await expect(unavailable).toBeVisible({ timeout: 30000 });
      await expect(field).toHaveCount(0);
      for (const value of [doc.title, original, local, latest]) {
        await expect(page.locator("body")).not.toContainText(value);
        expect(await page.title()).not.toContain(value);
      }
      await expect(download).toHaveCount(0);
      await expect(stored).toHaveCount(0);
      await expect(page.getByRole("button", { name: /Save private copy|Discard|Delete draft/ })).toHaveCount(0);
      expect(await drafts()).toEqual([saved]);
      expect(await page.evaluate(key => localStorage.getItem(key!), originalKey)).toBeTruthy();
      expect(writes).toEqual([]);
    };
    if (scenario === "revoke-full") {
      const revoked = await share(revision, false);
      expect([403, 404]).toContain((await editor.cortexRequest(path + "/access")).status);
      await context.setOffline(false);
      await locked();
      await share(revoked, true);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(field).toHaveText(original, { timeout: 30000 });
      const memory = page.getByRole("alert").filter({ hasText: "before closing" });
      await expectSource(page, memory.getByRole("button", { name: "Download source" }), latest);
      await expectSource(page, stored.getByRole("button", { name: "Download source" }), local);
      expect(await drafts()).toEqual([saved]);
      expect(writes).toEqual([]);
      expect((await owner.cortexRequest(path + "/content")).body).toMatchObject({
        body: original, version: initial.version,
      });
      return;
    }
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

    await context.setOffline(false);
    for (const reload of [false, true]) {
      if (reload) await page.reload();
      await locked();
      if (storageFull ? !reload : reload) {
        await unavailable.locator("..").screenshot({ path: test.info().outputPath("local-draft.png") });
      }
    }
    expect(await drafts()).toMatchObject([{ id: saved.id, body: local, scope: saved.scope }]);
    expect(writes).toEqual([]);
  } finally {
    await context.setOffline(false);
    if (!deleted) await owner.cleanup();
    await editor.cleanup();
  }
}
