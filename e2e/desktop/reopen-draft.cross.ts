import { randomUUID } from "node:crypto";
import type { Page } from "@playwright/test";
import { TestApiClient } from "../fixtures";
import { test, expect } from "./fixtures";

test.use({ recordDesktop: false, trace: "off", video: "off" });

const editor = (p: Page) => p.locator('[data-document-body] .tiptap[contenteditable="true"]').first();
const recover = (p: Page) => p.getByRole("button", { name: /^Recover local drafts / });
const title = "Private recovery ledger";
const online = "Saved paragraph A";
const local = online + " · offline B";
const remote = "Other author's revision";

test("a live desktop tab can revisit its verified offline documents and preserve unsynced text", async ({ desktop }) => {
  const { api, page } = desktop;
  const doc = await api.createIssue(title, { kind: "doc", description: online });
  const second = await api.createIssue("Other document", { kind: "doc", description: "Separate text" });
  const select = (id: string) => page.locator(`a[data-document-link="${id}"]`).click();
  await desktop.openDocument(doc.id);
  await expect(editor(page)).toHaveText(online);
  await select(second.id);
  await expect(editor(page)).toHaveText("Separate text");
  await select(doc.id);
  await expect(editor(page)).toHaveText(online);
  await page.context().setOffline(true);
  try {
    await editor(page).fill(local);
    await expect(page.getByText("Saved locally · not yet synced", { exact: true })).toBeVisible();
    await select(second.id);
    await expect(editor(page)).toHaveText("Separate text");
    await select(doc.id);
    await recover(page).click();
    await expect(editor(page)).toHaveText(local);
  } finally {
    await page.context().setOffline(false);
  }
});

async function locked(p: Page) {
  await expect(p.locator("body")).not.toContainText(title);
  await expect(p.locator("body")).not.toContainText(online);
  await expect(p.locator("body")).not.toContainText(remote);
  await expect(p.locator("body")).not.toContainText("offline B");
  expect(await p.title()).not.toContain(title);
  await expect(p.locator("[data-document-body]")).toHaveCount(0);
  await expect(p.getByRole("button", { name: /Recover local drafts|Save draft|Save private copy|Download source|Discard/ })).toHaveCount(0);
}

for (const client of ["desktop", "web"]) for (const changed of [false, true]) {
  test(`${client} reopens a closed draft only after online verification (${changed ? "conflict" : "unchanged"})`, async ({ page, desktop }) => {
    const { api, slug, page: native } = desktop;
    const web = new TestApiClient(page.request);
    const isDesktop = client === "desktop";
    let author = isDesktop ? native : page;
    const peer = isDesktop ? page : native;
    const context = author.context();
    try {
      const user = (await web.login(`recovery-${randomUUID()}@e2e.test`, "Second author")).user;
      const doc = await api.createIssue(title, { kind: "doc", description: "Initial" });
      const actor = isDesktop ? doc.creator_id : user.id;
      await api.addTestWorkspaceMember(doc.workspace_id, user.id);
      web.setWorkspaceId(doc.workspace_id);
      web.setWorkspaceSlug(slug);
      await web.markUserOnboarded();
      const path = "/api/documents/" + doc.id;
      const url = `/${slug}/documents/${doc.id}`;
      const commit = path + "/content/commit";
      expect((await api.cortexRequest(path + "/access", "PUT", {
        scope: "private", scope_role: "view", expected_revision: 1,
        collaborators: [{ user_id: user.id, role: "edit" }],
      })).status).toBe(200);
      const read = async (suffix = "/content") => {
        const response = await api.cortexRequest(path + suffix);
        expect(response.status).toBe(200);
        return response.body;
      };
      const openWeb = (p: Page) => p.goto(url, { waitUntil: "domcontentloaded" });
      await Promise.all([openWeb(page), desktop.openDocument(doc.id)]);
      await expect(editor(author)).toHaveText("Initial");
      const first = author.waitForResponse("**" + commit);
      await editor(author).fill(online);
      expect((await first).status()).toBe(200);
      const base = await read();
      expect(base.body).toBe(online);
      await expect(editor(peer)).toHaveText(online, { timeout: 30000 });
      const drafts = () => author.evaluate(id => Object.entries(localStorage)
        .filter(([key]) => key.startsWith("document-draft:1:") && key.includes(id))
        .map(([, value]) => JSON.parse(value)), doc.id);
      await expect.poll(drafts).toEqual([]);
      await context.setOffline(true);
      await editor(author).fill(local);
      await expect(author.getByText("Saved locally · not yet synced", { exact: true })).toBeVisible();
      const original = await drafts();
      expect(original).toMatchObject([{
        body: local, scope: { actorId: actor, workspaceId: doc.workspace_id, documentId: doc.id },
        base: { body: online, version: base.version, documentRevision: base.document_revision },
      }]);
      const tab = native.locator('[data-tab-frame][data-active="true"]');
      if (isDesktop) {
        const old = await tab.getAttribute("data-tab-id");
        expect(old).toBeTruthy();
        await tab.locator("button").click({ button: "middle" });
        await expect(native.locator(`[data-tab-id="${old}"]`)).toHaveCount(0);
        await expect(native.locator("[data-document-body]")).toHaveCount(0);
        await desktop.app.evaluate(({ BrowserWindow }, path) =>
          BrowserWindow.getAllWindows()[0].webContents.send("workspace:open-path", { path, navigate: true }), url);
        await expect.poll(() => native.evaluate(({ slug, url }) => {
          const group = JSON.parse(localStorage.getItem("multica_tabs")!).state.byWorkspace[slug];
          return group.tabs.some((t: { id: string; url: string }) => t.id === group.activeTabId && t.url === url);
        }, { slug, url })).toBe(true);
        expect(await tab.getAttribute("data-tab-id")).not.toBe(old);
        await expect(native.locator('[role="alert"], [data-document-body]').first()).toBeVisible();
        expect(await drafts()).toEqual(original);
      } else {
        // Simulate an old client that persisted a document as a chat context.
        await author.evaluate(({ ws, id, subtitle }) => {
          localStorage.setItem("multica_recent_contexts", JSON.stringify({
            state: { byWorkspace: { [ws]: [{ type: "issue", id, subtitle, visitedAt: Date.now() }] } },
            version: 0,
          }));
        }, { ws: doc.workspace_id, id: doc.id, subtitle: title });
        await page.close();
        expect(page.isClosed()).toBe(true);
        author = await context.newPage();
        await expect(openWeb(author)).rejects.toThrow(/ERR_INTERNET_DISCONNECTED/);
      }
      await locked(author);
      expect(await read()).toEqual(base);

      if (changed) {
        const other = peer.waitForResponse("**" + commit);
        await editor(peer).fill(remote);
        expect((await other).status()).toBe(200);
      }
      const before = await read();
      expect(before.body).toBe(changed ? remote : online);
      const events: string[] = [];
      const writes: string[] = [];
      const access = path + "/access";
      let deny = true;
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      await author.route("**" + access, async route => {
        if (deny && route.request().method() === "GET") {
          events.push("checking");
          await held;
          events.push("timeout");
          return route.abort("timedout");
        }
        return route.continue();
      });
      author.on("request", r => {
        const pathname = new URL(r.url()).pathname;
        if (r.method() === "POST" && pathname.startsWith(path + "/")) writes.push(pathname.slice(path.length));
        if (r.method() !== "GET") return;
        if (pathname === "/api/issues/" + doc.id) events.push("detail");
        if (pathname === path + "/content") {
          const headers = r.headers();
          events.push(headers["x-workspace-id"] === doc.workspace_id && headers["x-document-editor-id"] === actor ? "read" : "wrong-scope");
        }
      });
      author.on("response", r => {
        if (r.request().method() !== "GET" || r.status() !== 200) return;
        const pathname = new URL(r.url()).pathname;
        if (pathname === "/api/me") events.push("me");
        if (pathname === access) events.push("access");
      });
      await context.setOffline(false);
      if (!isDesktop) await openWeb(author);
      try {
        await expect.poll(() => events.includes("checking")).toBe(true);
        await locked(author);
        expect(await drafts()).toEqual(original);
        expect(writes).toEqual([]);
      } finally {
        release();
      }
      await expect.poll(() => events.includes("timeout")).toBe(true);
      const notice = author.getByRole("alert").filter({ hasText: "Connect to the internet to verify access" });
      await expect(notice).toBeVisible();
      if (!changed) await notice.screenshot({ path: test.info().outputPath("locked.png") });
      await locked(author);
      expect(await drafts()).toEqual(original);
      expect(events).toContain("me");
      expect(events.filter(e => ["detail", "read", "wrong-scope"].includes(e))).toEqual([]);
      expect(writes).toEqual([]);
      deny = false;
      events.length = 0;
      await author.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(recover(author)).toHaveCount(1, { timeout: 20000 });
      expect(events.indexOf("me")).toBeGreaterThanOrEqual(0);
      expect(events.indexOf("access")).toBeGreaterThan(events.indexOf("me"));
      expect(events.indexOf("read")).toBeGreaterThan(events.indexOf("access"));
      expect(events).not.toContain("wrong-scope");
      expect(events.slice(0, events.indexOf("access"))).not.toContain("detail");
      expect(await drafts()).toEqual(original);
      await recover(author).click();
      await expect(editor(author)).toHaveText(local);
      expect(writes).toEqual([]);
      const response = author.waitForResponse("**" + commit);
      await author.getByRole("button", { name: "Save draft", exact: true }).click();
      const result = await response;
      expect(result.request().headers()["x-document-editor-id"]).toBe(actor);
      expect(result.request().postDataJSON()).toMatchObject({
        body: local, base_version: base.version, expected_document_revision: base.document_revision,
      });
      if (changed) {
        expect(result.status()).toBe(409);
        const draft = author.getByRole("textbox", { name: "Your draft — edit to merge" });
        await expect(draft).toHaveValue(local);
        await author.getByRole("button", { name: "Compare latest version", exact: true }).click();
        await expect(author.locator("pre").filter({ hasText: remote })).toBeVisible();
        await expect(draft).toHaveValue(local);
        expect(await read()).toEqual(before);
      } else {
        expect(result.status()).toBe(200);
        await peer.reload();
        await expect(editor(peer)).toHaveText(local, { timeout: 30000 });
        expect(await read()).toMatchObject({ version: base.version + 1, document_revision: base.document_revision + 1, body: local });
        expect(await read("/versions/" + (base.version + 1))).toMatchObject({ body: local, actor_id: actor });
      }
      // Recovery borrows another editor's draft. Do not erase its original.
      expect(await drafts()).toContainEqual(original[0]);
      expect(writes).toEqual(["/content/commit"]);
    } finally {
      await context.setOffline(false);
      await web.cleanup();
    }
  });
}
