import { readFile } from "node:fs/promises";
import type { Locator } from "@playwright/test";
import { TestApiClient } from "../fixtures";
import { expect, test } from "./fixtures";

test.use({ recordDesktop: false, trace: "off" });

for (const mode of [
  "offline without notifications",
  "online with a deletion notification",
  "online with draft storage full",
  "online with edit permission revoked and restored",
]) {
  const offline = mode === "offline without notifications";
  const revoke = mode === "online with edit permission revoked and restored";
  const storageFull = revoke || mode === "online with draft storage full";
  test(`isolates desktop drafts when read access is lost (${mode})`, async ({ desktop }, info) => {
    const { api: owner, app, page, slug } = desktop;
    const editor = new TestApiClient();
    const original = "Original desktop paragraph";
    const local = "本机修改 · unsynced text";
    const doc = await owner.createIssue("Desktop recovery", { kind: "doc", description: original });
    const path = `/api/documents/${doc.id}`;
    let releaseRead!: () => void;
    const resumeRead = new Promise<void>(resolve => { releaseRead = resolve; });
    try {
      const { user } = await editor.login(`desktop-recovery-${Date.now()}@multica.ai`, "Draft editor");
      await owner.addTestWorkspaceMember(doc.workspace_id, user.id);
      editor.setWorkspaceId(doc.workspace_id);
      editor.setWorkspaceSlug(slug);
      await editor.markUserOnboarded();
      expect((await owner.cortexRequest(path + "/access", "PUT", {
        scope: "private", scope_role: "view", expected_revision: 1,
        collaborators: [{ user_id: user.id, role: "edit" }],
      })).status).toBe(200);

      // Chromium offline mode can leave an existing socket connected. Suppress
      // the socket explicitly in the case that must recover without a push.
      let blocked = 0;
      if (offline) {
        await page.routeWebSocket(url => url.pathname === "/ws", socket => {
          blocked++;
          return socket.close();
        });
      }
      let acknowledgements = 0;
      let deletions = 0;
      page.on("websocket", socket => socket.on("framereceived", ({ payload }) => {
        const message = JSON.parse(payload.toString());
        if (message.type === "auth_ack") acknowledgements++;
        if (message.type === "issue:deleted" && message.payload?.issue_id === doc.id) deletions++;
      }));
      await page.evaluate(token => localStorage.setItem("multica_token", token!), editor.getToken());
      await page.reload();
      await expect(page.getByRole("button", { name: "New Issue", exact: true }).first()).toBeVisible();
      await page.getByRole("link", { name: "Documents", exact: true }).click();
      const library = page.getByRole("complementary", { name: "Documents", exact: true });
      const entry = library.getByRole("link", { name: doc.title, exact: true });
      await entry.click();
      const field = page.locator('[data-document-body] .tiptap[contenteditable="true"]').first();
      await expect(field).toHaveText(original, { timeout: 30000 });
      await expect.poll(() => offline ? blocked : acknowledgements).toBeGreaterThan(0);
      const activeTab = page.locator('[data-tab-frame][data-active="true"]');
      const tabId = await activeTab.getAttribute("data-tab-id");
      expect(tabId).toBeTruthy();
      const onDocument = () => page.evaluate(({ slug, tabId, id }) => {
        const group = JSON.parse(localStorage.getItem("multica_tabs")!).state.byWorkspace[slug];
        return group.activeTabId === tabId && group.tabs.some((tab: { id: string; url: string }) =>
          tab.id === tabId && tab.url === `/${slug}/documents/${id}`);
      }, { slug, tabId, id: doc.id });
      await expect.poll(onDocument).toBe(true);

      const drafts = () => page.evaluate(id => Object.keys(localStorage)
        .filter(key => key.startsWith("document-draft:1:") && key.includes(id))
        .map(key => {
          const { id, scope, body, operation, copyOperation } = JSON.parse(localStorage.getItem(key)!);
          return { id, scope, body, writing: !!operation || !!copyOperation };
        }), doc.id);
      let verifying = false;
      if (offline) {
        await app.context().setOffline(true);
      } else {
        // Remove access while the editor is checking the current version. Let the
        // real notification unmount the editor before releasing that read.
        await page.route(url => url.pathname === path + "/content", async route => {
          verifying = true;
          await resumeRead;
          await route.continue();
        });
      }
      const writes: string[] = [];
      page.on("request", request => {
        if (new URL(request.url()).pathname.startsWith(path + "/") &&
            !["GET", "OPTIONS"].includes(request.method())) writes.push(request.method());
      });
      await field.fill(local);
      await expect(page.getByText("Saved locally · not yet synced", { exact: true })).toBeVisible();
      await expect.poll(drafts).toEqual([{
        id: expect.any(String), body: local, writing: false,
        scope: { actorId: user.id, workspaceId: doc.workspace_id, documentId: doc.id },
      }]);
      const saved = await drafts();
      const latest = "仅在内存 · newer unsaved changes";
      const source = { name: "Download source", exact: true };
      const expectSource = async (button: Locator, filename: string, body: string) => {
        const output = info.outputPath(filename);
        const download = await app.evaluateHandle(({ BrowserWindow }, destination) => ({
          done: new Promise<{ name: string; state: string }>(resolve => {
            BrowserWindow.getAllWindows()[0].webContents.session.once("will-download", (_, item) => {
              const name = item.getFilename();
              item.setSavePath(destination);
              item.once("done", (_, state) => resolve({ name, state }));
            });
          }),
        }), output);
        try {
          await button.click();
          expect(await download.evaluate(item => item.done)).toEqual({ name: "document.source.md", state: "completed" });
          expect(await readFile(output)).toEqual(Buffer.from(body));
        } finally {
          await download.dispose();
        }
      };
      if (storageFull) {
        await page.evaluate(id => {
          const target = Object.keys(localStorage).find(key =>
            key.startsWith("document-draft:1:") && key.endsWith(id));
          if (!target) throw new Error("Missing draft record");
          const write = Storage.prototype.setItem;
          Storage.prototype.setItem = function (key, value) {
            if (this === localStorage && key === target) {
              throw new DOMException("Draft storage is full", "QuotaExceededError");
            }
            write.call(this, key, value);
          };
        }, saved[0].id);
        await field.fill(latest);
        await expect(page.getByText("Draft is not safely saved on this device", { exact: true })).toBeVisible();
        await expectSource(page.getByRole("button", source), "editing.md", latest);
        expect(await drafts()).toEqual(saved);
      }
      expect((await owner.cortexRequest(path + "/content")).body.body).toBe(original);
      if (!offline) await expect.poll(() => verifying).toBe(true);
      const permission = async (allow: boolean) => {
        const current = await owner.cortexRequest(path + "/access");
        expect(current.status).toBe(200);
        expect((await owner.cortexRequest(path + "/access", "PUT", {
          scope: "private", scope_role: "view", expected_revision: current.body.revision,
          collaborators: allow ? [{ user_id: user.id, role: "edit" }] : [],
        })).status).toBe(200);
      };
      const stale = storageFull ? await page.getByRole("button", source).elementHandle() : null;
      if (revoke) await permission(false);
      else {
        expect((await owner.cortexRequest("/api/issues/" + doc.id, "DELETE")).status).toBe(204);
        if (!offline) await expect.poll(() => deletions).toBe(1);
      }
      for (const api of revoke ? [editor] : [owner, editor]) {
        expect((await api.cortexRequest(path + "/content")).status).toBe(404);
        expect((await api.cortexRequest(path + "/access")).status).toBe(404);
      }

      const downloadGuard = await app.evaluateHandle(({ BrowserWindow }) => {
        const session = BrowserWindow.getAllWindows()[0].webContents.session;
        let attempts = 0;
        const block = (event: Electron.Event) => {
          attempts++;
          event.preventDefault();
        };
        session.on("will-download", block);
        return { count: () => attempts, stop: () => session.off("will-download", block) };
      });
      if (offline) await app.context().setOffline(false);
      for (const reload of revoke ? [false] : [false, true]) {
        if (reload) await page.reload();
        await expect(page.getByText("This document is unavailable or you no longer have access.", {
          exact: true,
        })).toBeVisible({ timeout: 30000 });
        if (!reload) releaseRead();
        await expect(activeTab).toHaveAttribute("data-tab-id", tabId!);
        expect(await onDocument()).toBe(true);
        await expect(entry).toHaveCount(0);
        await expect(field).toHaveCount(0);
        await expect(page.getByText(original, { exact: true })).toHaveCount(0);
        await expect(page.getByText(local, { exact: true })).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Save private copy" })).toHaveCount(0);
        await expect(page.getByRole("button", { name: /Download source|Discard|Recover local drafts/ })).toHaveCount(0);
        await expect(page.getByRole("region", { name: "Recover local drafts" })).toHaveCount(0);
        await expect(page.getByText(latest, { exact: true })).toHaveCount(0);
        if (!reload && stale) await stale.evaluate(node => (node as HTMLElement).click());
        expect(await drafts()).toEqual(saved);
        expect(writes).toEqual([]);
        expect(await downloadGuard.evaluate(observer => observer.count())).toBe(0);
      }
      await downloadGuard.evaluate(observer => { observer.stop(); });
      await downloadGuard.dispose();
      if (!revoke) {
        expect(deletions).toBe(offline ? 0 : 1);
        return;
      }

      // A different signed-in user with access cannot unlock the editor's drafts.
      await page.evaluate(token => {
        localStorage.setItem("multica_token", token!);
        window.dispatchEvent(new Event("focus"));
      }, owner.getToken());
      await permission(true);
      await expect(page.getByText(/signed-in account changed/i)).toBeVisible({ timeout: 30000 });
      await expect(page.getByRole("button", { name: /Download source|Discard|Recover local drafts|Save private copy/ })).toHaveCount(0);
      expect(await drafts()).toEqual(saved);
      expect(writes).toEqual([]);

      // A focus refresh for the owner may finish after we switch back. Match
      // the outgoing credential, then independently verify the server's reply.
      const editorToken = editor.getToken();
      if (!editorToken) throw new Error("Missing desktop editor session");
      const me = page.waitForResponse(async response =>
        new URL(response.url()).pathname === "/api/me" && response.request().method() === "GET" &&
        await response.request().headerValue("authorization") === `Bearer ${editorToken}`,
      );
      await page.evaluate(token => {
        localStorage.setItem("multica_token", token);
        window.dispatchEvent(new Event("focus"));
      }, editorToken);
      const session = await me;
      expect(session.status()).toBe(200);
      expect((await session.json()).id).toBe(user.id);
      expect((await editor.getWorkspaces()).some(ws => ws.id === doc.workspace_id && ws.slug === slug)).toBe(true);
      expect((await editor.cortexRequest(path + "/access")).body.can_edit).toBe(true);
      await expect(field).toHaveText(original, { timeout: 30000 });
      const warning = page.getByRole("alert").filter({ hasText: "before closing or reloading" });
      const recovery = page.getByRole("region", { name: "Recover local drafts" });
      await expectSource(warning.getByRole("button", source), "memory.md", latest);
      await expectSource(recovery.getByRole("button", source), "stored.md", local);
      expect(await drafts()).toEqual(saved);
      expect(writes).toEqual([]);
      expect((await owner.cortexRequest(path + "/content")).body.body).toBe(original);
    } finally {
      releaseRead();
      if (offline) await app.context().setOffline(false);
      await editor.cleanup();
    }
  });
}
