import { readFile } from "node:fs/promises";
import { TestApiClient } from "../fixtures";
import { expect, test } from "./fixtures";

test.use({ recordDesktop: false, trace: "off" });

test("downloads a read-only draft and retries after the copy intent could not be stored", async ({
  desktop,
}, info) => {
  const { api: owner, app, page, slug } = desktop;
  const reader = new TestApiClient();
  const draft = "离线草稿 · local changes";
  let copyId: string | undefined;
  try {
    const identity = await reader.login(`copy-storage-${Date.now()}@multica.ai`, "Draft reader");
    const doc = await owner.createIssue("Read-only draft storage", {
      kind: "doc", description: "Saved source",
    });
    await owner.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
    reader.setWorkspaceId(doc.workspace_id);
    reader.setWorkspaceSlug(slug);
    await reader.markUserOnboarded();
    const path = `/api/documents/${doc.id}`;
    const share = async (role: "edit" | "view", revision: number) => {
      const response = await owner.cortexRequest(path + "/access", "PUT", {
        scope: "private", scope_role: "view", expected_revision: revision,
        collaborators: [{ user_id: identity.user.id, role }],
      });
      expect(response.status).toBe(200);
      return response.body.revision;
    };
    const revision = await share("edit", 1);
    await page.evaluate(token => localStorage.setItem("multica_token", token!), reader.getToken());
    await page.reload();
    await expect(page.getByRole("button", { name: "New Issue", exact: true }).first()).toBeVisible();
    await desktop.openDocument(doc.id);
    const editor = page.locator('[data-document-body] [contenteditable="true"]').first();
    await expect(editor).toContainText("Saved source", { timeout: 60000 });
    await app.context().setOffline(true);
    await editor.fill(draft);
    await editor.press("Tab");
    await expect(page.getByText("Saved locally · not yet synced", { exact: true })).toBeVisible();
    await share("view", revision);
    const source = (await owner.cortexRequest(path + "/content")).body;
    expect(source.body).toBe("Saved source");
    await app.context().setOffline(false);
    await page.reload();
    const recover = page.getByRole("button", { name: /^Recover local drafts / });
    await expect(recover).toBeVisible();
    const savedDrafts = () => page.evaluate(id => Object.keys(localStorage)
      .filter(key => key.startsWith("document-draft:1:") && key.includes(id))
      .map(key => {
        const { body, copyOperation } = JSON.parse(localStorage.getItem(key)!);
        return { key, body, hasIntent: !!copyOperation };
      }), doc.id);
    const original = await savedDrafts();
    expect(original).toEqual([{ key: expect.any(String), body: draft, hasIntent: false }]);
    await recover.click();
    await expect(editor).toHaveCount(0);
    await expect(page.locator("pre").filter({ hasText: draft })).toBeVisible();

    const recovered = await savedDrafts();
    expect(recovered).toHaveLength(2);
    const active = recovered.find(item => item.key !== original[0].key)!;
    expect(active).toMatchObject({ body: draft, hasIntent: false });

    const posts: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && new URL(request.url()).pathname === path + "/copies") {
        posts.push(request.postDataJSON().mutation_id);
      }
    });

    // Allow the draft write, then fail only the larger record containing the copy intent.
    const quota = await page.evaluateHandle(activeKey => {
      const original = Storage.prototype.setItem;
      let blocked = "";
      Storage.prototype.setItem = function (key, value) {
        if (this === localStorage && key === activeKey) {
          const operation = JSON.parse(value).copyOperation;
          if (operation) {
            blocked = operation.input.mutation_id;
            throw new DOMException("Storage full", "QuotaExceededError");
          }
        }
        return original.call(this, key, value);
      };
      return () => {
        Storage.prototype.setItem = original;
        return blocked;
      };
    }, active.key);
    let mutationId: string;
    try {
      await page.getByRole("button", { name: "Save private copy", exact: true }).click();
      await expect(page.getByText("Draft is not safely saved on this device")).toBeVisible();
      await expect(page.getByText("Copy not confirmed. Download the source before closing this page.")).toBeVisible();
      expect(posts).toHaveLength(0);

      const output = info.outputPath("document.source.md");
      const download = await app.evaluateHandle(({ BrowserWindow }, destination) => ({
        done: new Promise<{ name: string; state: string }>(resolve => {
          BrowserWindow.getAllWindows()[0].webContents.session.once("will-download", (_, item) => {
            const name = item.getFilename();
            item.setSavePath(destination);
            item.once("done", (_, state) => resolve({ name, state }));
          });
        }),
      }), output);
      await page.getByRole("button", { name: "Download source", exact: true }).click();
      expect(await download.evaluate(item => item.done)).toEqual({ name: "document.source.md", state: "completed" });
      await download.dispose();
      expect(await savedDrafts()).toEqual(recovered);
      expect(await readFile(output)).toEqual(Buffer.from(draft));
      expect(posts).toHaveLength(0);
    } finally {
      mutationId = await quota.evaluate(restore => restore());
      await quota.dispose();
    }

    expect(mutationId).toBeTruthy();
    const created = page.waitForResponse(response =>
      response.request().method() === "POST" && new URL(response.url()).pathname === path + "/copies",
    );
    await page.getByRole("button", { name: "Retry private copy", exact: true }).click();
    const response = await created;
    expect(response.status()).toBe(201);
    copyId = (await response.json()).id;
    await expect(page.locator(`[data-document-owner="${copyId}"]`)).toBeVisible({ timeout: 20000 });
    expect(posts).toEqual([mutationId]);
    expect(await savedDrafts()).toEqual(original);
    const copy = `/api/documents/${copyId}`;
    expect((await reader.cortexRequest(copy + "/content")).body.body).toBe(draft);
    expect((await reader.cortexRequest(copy + "/access")).body.scope).toBe("private");
    expect((await owner.cortexRequest(copy + "/content")).status).toBe(404);
    expect((await owner.cortexRequest(path + "/content")).body).toMatchObject({
      body: source.body, version: source.version, document_revision: source.document_revision,
    });
  } finally {
    await app.context().setOffline(false);
    if (copyId) await reader.deleteIssue(copyId);
    await reader.cleanup();
  }
});
