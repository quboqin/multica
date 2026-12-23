import { randomUUID } from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { TestApiClient } from "./fixtures";

test.use({ trace: "off", video: "off", viewport: { width: 1440, height: 960 } });

async function readSource(page: Page, button: Locator) {
  const pending = page.waitForEvent("download");
  await button.click();
  const file = await pending;
  expect(file.suggestedFilename()).toBe("document.source.md");
  const chunks: Buffer[] = [];
  for await (const chunk of await file.createReadStream()) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

test("keeps separate unsaved edits locked through repeated access failures on one page", async ({ page, context }) => {
  test.setTimeout(120000);
  const api = new TestApiClient();
  const name = "reconnect-" + randomUUID().slice(0, 8);
  try {
    const { user } = await api.login(name + "@multica.ai", "Draft author");
    const ws = await api.ensureWorkspace("Reconnect", name);
    await api.markUserOnboarded();
    const original = "Original paragraph";
    const doc = await api.createIssue("Interrupted draft", { kind: "doc", description: original });
    const path = "/api/documents/" + doc.id;
    const current = async () => (await api.cortexRequest(path + "/content")).body;
    const initial = await current();
    await page.addInitScript(token => {
      if (window.top !== window) return;
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, api.getToken());
    await page.goto(`/${ws.slug}/documents/${doc.id}`);
    const field = page.locator('[data-document-body] .tiptap[contenteditable="true"]').first();
    await expect(field).toHaveText(original, { timeout: 30000 });

    let interrupted = false;
    const writes: string[] = [];
    const events: string[] = [];
    await page.route("**" + path + "/access", route =>
      interrupted && route.request().method() === "GET" ? route.abort("internetdisconnected") : route.continue());
    page.on("request", request => {
      const url = new URL(request.url()).pathname;
      if (request.method() === "GET") {
        if (url === "/api/me") events.push("me");
        if (url === path + "/access") events.push("access");
        if (url === path + "/content") {
          const headers = request.headers();
          events.push(headers["x-workspace-id"] === ws.id && headers["x-document-editor-id"] === user.id
            ? "content" : "unexpected-read");
        }
      } else if (url.startsWith(path + "/") && request.method() !== "OPTIONS") {
        writes.push(request.method());
      }
    });
    page.on("response", response => {
      if (response.request().method() !== "GET" || response.status() !== 200) return;
      const url = new URL(response.url()).pathname;
      if (url === "/api/me") events.push("me-ok");
      if (url === path + "/access") events.push("access-ok");
    });
    const checkOrder = () => {
      const me = events.indexOf("me");
      const verified = events.indexOf("me-ok", me + 1);
      const access = events.indexOf("access", verified + 1);
      const allowed = events.indexOf("access-ok", access + 1);
      expect(events).not.toContain("unexpected-read");
      expect(me).toBeGreaterThanOrEqual(0);
      expect(verified).toBeGreaterThan(me);
      expect(access).toBeGreaterThan(verified);
      expect(allowed).toBeGreaterThan(access);
      expect(events.indexOf("content")).toBeGreaterThan(allowed);
    };
    const drafts = () => page.evaluate(id => Object.keys(localStorage)
      .filter(key => key.startsWith("document-draft:1:") && key.includes(id))
      .map(key => {
        const { id, scope, body } = JSON.parse(localStorage.getItem(key)!);
        return { id, scope, body };
      }), doc.id);
    const stored = page.getByRole("region", { name: "Recover local drafts" });
    const unsaved = page.getByRole("alert").filter({ hasText: "before closing" });
    const download = { name: "Download source", exact: true };
    const saved = ["First local 一", "Second local 二"];
    const memory = ["First in memory 甲", "Second in memory 乙"];
    const scope = { actorId: user.id, workspaceId: ws.id, documentId: doc.id };
    const ids: string[] = [];
    const checkMemory = async () => {
      const buttons = unsaved.getByRole("button", download);
      await expect(buttons.first()).toBeVisible();
      const bodies = [];
      for (const button of await buttons.all()) bodies.push(await readSource(page, button));
      expect(bodies).toEqual(memory.slice(0, ids.length).reverse());
    };
    for (let index = 0; index < 2; index++) {
      await context.setOffline(true);
      if (index === 1) {
        await stored.getByRole("button", { name: /^Recover local drafts / }).click();
        await expect(field).toHaveText(saved[0]);
      }
      await field.fill(saved[index]);
      await expect.poll(drafts).toContainEqual({ id: expect.any(String), scope, body: saved[index] });
      const records = await drafts();
      const id = records.find(item => item.body === saved[index])!.id;
      expect(ids).not.toContain(id);
      ids.push(id);
      const restore = await page.evaluateHandle(id => {
        const write = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key, value) {
          if (key.startsWith("document-draft:1:") && key.endsWith(id)) {
            throw new DOMException("Storage full", "QuotaExceededError");
          }
          write.call(this, key, value);
        };
        return () => { Storage.prototype.setItem = write; };
      }, id);
      await field.fill(memory[index]);
      await expect(page.getByText("Draft is not safely saved on this device", { exact: true })).toBeVisible();
      interrupted = true;
      events.length = 0;
      const blocked = page.waitForEvent("requestfailed", r =>
        r.method() === "GET" && new URL(r.url()).pathname === path + "/access");
      await context.setOffline(false);
      await blocked;
      const unavailable = page.getByText("This document is unavailable or you no longer have access.", { exact: true });
      await expect(unavailable).toBeVisible({ timeout: 30000 });
      await expect(field).toHaveCount(0);
      await restore.evaluate(reset => reset());
      await restore.dispose();
      expect(await drafts()).toEqual(records);
      await expect(page.getByRole("button", download)).toHaveCount(0);
      await expect(stored).toHaveCount(0);
      await expect(page.getByRole("button", { name: /Save private copy|Discard|Delete draft/ })).toHaveCount(0);
      expect(writes).toEqual([]);
      expect(await current()).toEqual(initial);
      if (index === 1) {
        await unavailable.locator("..").screenshot({ path: test.info().outputPath("two-unsaved.png") });
      }
      for (const value of [...memory, ...saved]) await expect(page.locator("body")).not.toContainText(value);
      expect(events).toContain("access");
      expect(events).not.toContain("content");
      expect(events).not.toContain("unexpected-read");
      events.length = 0;
      // A tree refresh can make the editor visible before its own content read completes.
      const recovered = page.waitForResponse(r => r.request().method() === "GET" &&
        new URL(r.url()).pathname === path + "/content" && r.status() === 200, { timeout: 30000 });
      interrupted = false;
      await recovered;
      await expect(field).toHaveText(original, { timeout: 30000 });
      checkOrder();
      expect(await drafts()).toEqual(records);
      await expect(stored.getByRole("button", { name: /^Recover local drafts / })).toHaveCount(index + 1);
      const storedButtons = stored.getByRole("button", download);
      await expect(storedButtons).toHaveCount(index + 1);
      const bodies = [];
      for (const button of await storedButtons.all()) bodies.push(await readSource(page, button));
      expect(bodies.sort()).toEqual(saved.slice(0, index + 1).sort());

      await checkMemory();
      expect(await current()).toEqual(initial);
      expect(writes).toEqual([]);
    }

    const fresh = "New edit after reconnect";
    await field.fill(fresh);
    await expect.poll(current, { timeout: 20000 }).toMatchObject({
      body: fresh, version: initial.version + 1, document_revision: initial.document_revision + 1,
    });
    await expect.poll(drafts).toHaveLength(2);
    expect(await drafts()).toEqual(expect.arrayContaining(ids.map((id, index) => ({ id, scope, body: saved[index] }))));
    await checkMemory();
    expect(writes).toEqual(["POST"]);
  } finally {
    await context.setOffline(false);
    await api.cleanup();
  }
});
