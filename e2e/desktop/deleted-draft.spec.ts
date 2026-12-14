import { readFile } from "node:fs/promises";
import { TestApiClient } from "../fixtures";
import { expect, test } from "./fixtures";

test.use({ recordDesktop: false, trace: "off" });

for (const offline of [true, false]) {
  const mode = offline ? "offline without notifications" : "online with a deletion notification";
  test(`downloads the desktop draft after deletion (${mode})`, async ({ desktop }, info) => {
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
        // Delete while the editor is checking the current version. Let the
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
      expect((await owner.cortexRequest(path + "/content")).body.body).toBe(original);
      if (!offline) await expect.poll(() => verifying).toBe(true);
      expect((await owner.cortexRequest("/api/issues/" + doc.id, "DELETE")).status).toBe(204);
      if (!offline) await expect.poll(() => deletions).toBe(1);
      for (const api of [owner, editor]) {
        expect((await api.cortexRequest(path + "/content")).status).toBe(404);
        expect((await api.cortexRequest(path + "/access")).status).toBe(404);
      }

      if (offline) await app.context().setOffline(false);
      for (const reload of [false, true]) {
        const output = info.outputPath(reload ? "after.md" : "before.md");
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
          await page.getByRole("button", { name: "Download source", exact: true }).click();
          expect(await download.evaluate(item => item.done)).toEqual({ name: "document.source.md", state: "completed" });
          expect(await readFile(output)).toEqual(Buffer.from(local));
        } finally {
          await download.dispose();
        }
        expect(await drafts()).toEqual(saved);
        expect(writes).toEqual([]);
      }
      expect(deletions).toBe(offline ? 0 : 1);
    } finally {
      releaseRead();
      if (offline) await app.context().setOffline(false);
      await editor.cleanup();
    }
  });
}
