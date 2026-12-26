import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { withGrantAgents } from "./document-comment-grants";
import { TestApiClient } from "./fixtures";

test.use({ trace: "off", video: "off", viewport: { width: 1440, height: 960 } });

const field = (page: Page) => page.locator('[data-document-body] .tiptap[contenteditable="true"]').first();
const focus = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event("focus")));
const drafts = (page: Page, id: string) => page.evaluate(id => Object.entries(localStorage)
  .filter(([key]) => key.startsWith("document-draft:1:") && key.includes(id))
  .map(([key, value]) => ({ key, ...JSON.parse(value) })), id);

async function setup(page: Page, body = "Private paragraph") {
  const name = "boundary-" + randomUUID().slice(0, 8);
  const owner = new TestApiClient();
  await owner.login(name + "@e2e.test", "Owner");
  const ws = await owner.ensureWorkspace("Session tests", name);
  const actor = new TestApiClient(page.request);
  const { user } = await actor.login(name + "-editor@e2e.test", "Editor");
  await owner.addTestWorkspaceMember(ws.id, user.id);
  actor.setWorkspaceId(ws.id);
  actor.setWorkspaceSlug(ws.slug);
  await actor.markUserOnboarded();
  const doc = await owner.createIssue("Private ledger", { kind: "doc", description: body });
  const path = "/api/documents/" + doc.id;
  const url = "/" + ws.slug + "/documents/" + doc.id;
  let revision = 1;
  async function share(role?: "view" | "edit") {
    const response = await owner.cortexRequest(path + "/access", "PUT", {
      scope: "private", scope_role: "view", expected_revision: revision,
      collaborators: role ? [{ user_id: user.id, role }] : [],
    });
    expect(response.status).toBe(200);
    revision = response.body.revision;
  }
  await share("edit");
  // Delay permission notifications independently of the HTTP authorization checks.
  await page.routeWebSocket(/.*/, () => {});
  return { ws, owner, actor, doc, path, url, share, commit: path + "/content/commit" };
}

test("v1 search and floating chat retain tasks but never hydrate documents before verification", async ({ page }) => {
  const { ws, owner, doc, path, url } = await setup(page);
  await withGrantAgents(owner, ws.slug, async () => {
    const other = await owner.createIssue("Chat-only ledger", { kind: "doc", description: "Other private text" });
    const task = await owner.createIssue("Ordinary candidate");
    await page.addInitScript(({ ws, entries }) => {
      const record = (items: unknown[]) => JSON.stringify({ state: { byWorkspace: { [ws]: items } }, version: 1 });
      localStorage.setItem("multica:chat:isOpen", "true");
      localStorage.setItem("multica_recent_issues", record(entries.filter((_, i) => i !== 1)
        .map(({ id }) => ({ id, visitedAt: Date.now() }))));
      localStorage.setItem("multica_recent_contexts", record(entries.map(({ id, identifier, title }) =>
        ({ type: "issue", id, label: identifier, subtitle: "Old " + title, visitedAt: Date.now() }))));
    }, { ws: ws.id, entries: [doc, other, task] });
    const reads: string[] = [];
    page.on("request", r => {
      const pathname = new URL(r.url()).pathname;
      for (const [index, id] of [doc.id, other.id].entries()) {
        if (pathname === "/api/issues/" + id) reads.push("detail-" + index);
        if (pathname === "/api/documents/" + id + "/content") reads.push("body-" + index);
      }
    });
    let allow = false;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route("**" + path + "/access", async route => {
      if (allow) return route.continue();
      await held;
      return route.fulfill({ status: 404, json: { error: "Unavailable" } });
    });
    const checking = page.waitForRequest("**" + path + "/access");
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await checking;
    const verifyRecents = async () => {
      const chat = page.locator('[data-mc="chat-window"] [contenteditable=true]').first();
      await expect(chat).toBeVisible();
      await chat.click({ timeout: 4000 });
      await page.keyboard.type("@");
      await expect(page.locator('[data-kind="mention"]')).toContainText(task.title);
      await expect.soft(page.locator("body")).not.toContainText(/Private ledger|Chat-only ledger/, { timeout: 500 });
      await page.keyboard.press("Escape");
      await page.keyboard.press("Backspace");
      await page.keyboard.press("ControlOrMeta+k");
      await expect(page.getByRole("combobox", { name: "Command bar" })).toHaveValue("");
      await expect(page.getByText(task.title, { exact: true }).first()).toBeVisible();
      await expect.soft(page.locator("body")).not.toContainText(/Private ledger|Chat-only ledger/, { timeout: 500 });
      await page.keyboard.press("Escape");
      expect.soft(reads).toEqual([]);
    };
    try {
      expect(await page.evaluate(ws => ["multica_recent_issues", "multica_recent_contexts"].map(key => {
        const item = JSON.parse(localStorage.getItem(key)!);
        return [item.version, ...item.state.byWorkspace[ws].map((i: { id: string }) => i.id)];
      }), ws.id)).toEqual([[1, doc.id, task.id], [1, doc.id, other.id, task.id]]);
      await verifyRecents();
    } finally { release(); }
    await expect(page.getByText(/This document is unavailable/)).toBeVisible();
    await verifyRecents();
    allow = true;
    await focus(page);
    await expect(field(page)).toHaveText("Private paragraph");
    expect(reads).toContain("body-0");
    expect(reads).not.toContain("detail-1");
  });
});

for (const scenario of ["revoke", "delete", "copy", "downgrade", "attachment"]) {
  test("a write refusal rechecks access before exposing local drafts: " + scenario, async ({ page }) => {
    const { owner, doc, path, url, share, commit } = await setup(page);
    const copying = scenario === "copy";
    const endpoint = copying ? path + "/copies" : commit;
    const body = "Retained edit";
    const files: string[] = [];
    const posts: string[] = [];
    page.on("download", d => files.push(d.suggestedFilename()));
    page.on("request", r => { if (r.method() === "POST" && r.url().endsWith(endpoint)) posts.push(scenario); });
    await page.goto(url);
    await expect(field(page)).toHaveText("Private paragraph");
    let refused = false;
    let resume!: () => void;
    const held = new Promise<void>(resolve => { resume = resolve; });
    await page.route("**" + path + "/access", async route => {
      if (refused) await held;
      return route.continue();
    });
    await page.route("**" + endpoint, async route => {
      if (scenario === "delete") {
        expect((await owner.cortexRequest("/api/issues/" + doc.id, "DELETE")).status).toBe(204);
      } else if (scenario !== "attachment") await share(scenario === "downgrade" ? "view" : undefined);
      refused = true;
      if (scenario === "attachment") {
        // A missing scene resource (unlike an unused attachment hint)
        // produces the same status as a revoked document.
        const id = randomUUID();
        const scene = {
          schemaVersion: 1, id, kind: "excalidraw", appState: {},
          elements: [{ id: "image", type: "image", x: 0, y: 0, width: 100, height: 100, fileId: "file" }],
          files: { file: { attachmentId: randomUUID() } },
        };
        const source = ["<!-- multica-document:1 -->", "", "<!-- multica:block " + id + " -->",
          "```multica-diagram", JSON.stringify(scene), "```"].join("\n");
        return route.continue({ postData: JSON.stringify({ ...route.request().postDataJSON(), body: source, document_format: 1 }) });
      }
      return route.continue();
    });
    if (copying) await page.route("**" + commit, r => r.fulfill({ status: 409, json: { error: "conflict" } }));
    const response = page.waitForResponse("**" + endpoint);
    await field(page).fill(body);
    if (copying) await page.getByRole("button", { name: "Save private copy" }).click();
    expect((await response).status()).toBe(scenario === "downgrade" ? 403 : 404);
    const saved = await drafts(page, doc.id);
    expect(saved).toMatchObject([{ body }]);
    const download = page.getByRole("button", { name: "Download source", exact: true });
    try {
      await expect.soft(page.locator("[data-document-body]")).toHaveCount(0, { timeout: 1500 });
      if (await download.count()) {
        const file = page.waitForEvent("download", { timeout: 2000 }).catch(() => null);
        await download.first().click();
        const result = await file;
        if (result) expect(await result.path()).toBeTruthy();
      }
      expect.soft(files).toEqual([]);
      expect.soft(await page.locator("body").innerText()).not.toMatch(/Private ledger|Private paragraph|Retained edit/);
      await expect.soft(page.getByRole("button", { name: /Download source|Save private copy|Discard|Save draft/ })).toHaveCount(0, { timeout: 500 });
      expect(await drafts(page, doc.id)).toEqual(saved);
    } finally { resume(); }
    if (scenario !== "attachment" && scenario !== "downgrade") {
      await expect(page.getByText(/This document is unavailable/)).toBeVisible({ timeout: 3000 });
      if (scenario !== "delete") {
        await share("edit");
        await focus(page);
      }
    }
    if (scenario !== "delete") {
      await expect(download.first()).toBeVisible();
      const file = page.waitForEvent("download");
      await download.first().click();
      const chunks: Buffer[] = [];
      for await (const chunk of await (await file).createReadStream()) chunks.push(chunk);
      expect(Buffer.concat(chunks)).toEqual(Buffer.from(body));
    }
    expect(posts).toEqual([scenario]);
    expect(await drafts(page, doc.id)).toEqual(saved);
  });
}

test("a late merged receipt remains in conflict after page close, reverify and repeated focus", async ({ page }) => {
  const original = "First\n\nLast";
  const { owner, doc, path, url, commit } = await setup(page, original);
  const base = (await owner.cortexRequest(path + "/content")).body;
  await page.goto(url);
  await expect(field(page)).toContainText("First");
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**" + commit, async route => {
    const update = await owner.cortexRequest(commit, "POST", {
      document_format: 0, body: "First\n\nRemote", mutation_id: randomUUID(),
      base_version: base.version, expected_document_revision: base.document_revision,
    });
    expect(update.status).toBe(200);
    const result = await route.fetch();
    await held;
    await route.fulfill({ response: result });
  }, { times: 1 });
  const sent = page.waitForRequest("**" + commit);
  const receipt = page.waitForResponse("**" + commit);
  await field(page).press("Control+Home");
  await page.keyboard.type("Sent ");
  expect((await sent).postDataJSON().body).toBe("Sent First\n\nLast");
  await field(page).locator("p").last().click();
  await page.keyboard.press("End");
  await page.keyboard.type(" typing");
  const later = "Sent First\n\nLast typing";
  await expect.poll(() => drafts(page, doc.id)).toMatchObject([{ body: later }]);
  release();
  const ack = await (await receipt).json();
  expect(ack).toMatchObject({ body: "Sent First\n\nRemote", merged: true });
  const conflict = (p: Page) => p.getByRole("textbox", { name: "Your draft — edit to merge" });
  await expect(conflict(page)).toHaveValue(later);
  const stored = await drafts(page, doc.id);
  expect(stored).toMatchObject([{ body: later, base: { body: original, version: base.version }, operation: null }]);
  const context = page.context();
  await page.close();
  const reopened = await context.newPage();
  const writes: string[] = [];
  reopened.on("request", r => { if (r.url().endsWith(commit)) writes.push(r.method()); });
  const check = reopened.waitForResponse("**" + path + "/access");
  await reopened.goto(url);
  expect((await check).status()).toBe(200);
  await reopened.getByRole("button", { name: /^Recover local drafts / }).click();
  await expect(field(reopened)).toContainText("Last typing");
  await focus(reopened);
  await reopened.evaluate(() => { for (let i = 0; i < 2; i++) window.dispatchEvent(new Event("online")); });
  await expect(conflict(reopened)).toHaveValue(later);
  await expect(reopened.locator("pre").filter({ hasText: "Remote" })).toBeVisible();
  const refresh = reopened.waitForResponse("**" + path + "/content");
  await reopened.getByRole("button", { name: "Compare latest version" }).click();
  expect((await refresh).status()).toBe(200);
  expect(writes).toEqual([]);
  expect((await drafts(reopened, doc.id)).find(item => item.key === stored[0].key)).toEqual(stored[0]);
  await conflict(reopened).fill("Explicit resolution");
  const saved = reopened.waitForResponse("**" + commit);
  await reopened.getByRole("button", { name: "Save merged draft" }).click();
  expect((await saved).status()).toBe(200);
  expect((await owner.cortexRequest(path + "/content")).body).toMatchObject({ version: ack.version + 1, body: "Explicit resolution" });
  expect(writes).toEqual(["POST"]);
  await reopened.close();
});

test("returning online to the original route after an offline switch rechecks the chosen document", async ({ page }) => {
  const { actor, url, doc, path, ws } = await setup(page);
  const other = await actor.createIssue("Second page", { kind: "doc", description: "Second" });
  const select = (id: string) => page.locator(`a[data-document-link="${id}"]:visible`).first().click();
  await page.goto(`/${ws.slug}/documents/${other.id}`);
  await expect(field(page)).toHaveText("Second");
  await select(doc.id);
  await expect(field(page)).toHaveText("Private paragraph");
  await page.context().setOffline(true);
  await select(other.id);
  await expect(field(page)).toHaveText("Second");
  const reconnected = page.waitForResponse("**/documents/" + other.id + "/content");
  await page.context().setOffline(false);
  expect((await reconnected).status()).toBe(200);
  const access = page.waitForResponse("**" + path + "/access");
  await select(doc.id);
  await expect(page).toHaveURL(url);
  expect((await access).status()).toBe(200);
  await expect(field(page)).toHaveText("Private paragraph");
});

test("returning to the same verified page offline retains unsynced input", async ({ page }) => {
  const { url, doc } = await setup(page);
  await page.goto(url);
  await expect(field(page)).toHaveText("Private paragraph");
  await page.context().setOffline(true);
  await field(page).fill("Local offline text");
  await expect.poll(() => drafts(page, doc.id)).toMatchObject([{ body: "Local offline text" }]);
  const visibility = (hidden: boolean) => page.evaluate(hidden => {
    Object.defineProperty(document, "hidden", { configurable: true, value: hidden });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
  await visibility(true);
  await expect(field(page)).toBeHidden();
  await visibility(false);
  await expect(field(page)).toHaveText("Local offline text");
  await field(page).fill("Still offline");
  await expect.poll(() => drafts(page, doc.id)).toMatchObject([{ body: "Still offline" }]);
});
