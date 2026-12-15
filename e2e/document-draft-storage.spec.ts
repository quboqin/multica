import { expect, test, type Page } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off", video: "off", viewport: { width: 1600, height: 1100 } });

function failWrites(page: Page, id: string) {
  // Fail only this page's document draft writes, leaving other storage intact.
  return page.evaluateHandle((id) => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("document-draft:1:") && key.includes(id)) {
        throw new DOMException("Draft storage is full", "QuotaExceededError");
      }
      write.call(this, key, value);
    };
    return () => { Storage.prototype.setItem = write; };
  }, id);
}

async function expectSource(page: Page, expected: string) {
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download source", exact: true }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("document.source.md");
  const chunks: Buffer[] = [];
  for await (const chunk of await download.createReadStream()) chunks.push(chunk);
  expect(Buffer.concat(chunks).toString("utf8")).toBe(expected);
}

test("an offline save cannot claim a newer edit is safe after a local storage failure", async ({ page, context }) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Offline draft storage", { kind: "doc", description: "Initial" });
    const path = "/api/documents/" + doc.id + "/content";
    const initial = (await api.cortexRequest(path)).body;
    await page.goto(`/${slug}/documents/${doc.id}`);
    const editor = page.locator(`[data-document-owner="${doc.id}"] .tiptap`).first();
    await expect(editor).toHaveText("Initial", { timeout: 30000 });

    await context.setOffline(true);
    const stored = "Earlier local draft";
    const latest = "Latest draft 最新输入";
    const local = page.getByText("Saved locally · not yet synced", { exact: true });
    const unsafe = page.getByText("Draft is not safely saved on this device", { exact: true });
    const savedBodies = () => page.evaluate((id) => Object.keys(localStorage)
      .filter((key) => key.startsWith("document-draft:1:") && key.includes(id))
      .map((key) => JSON.parse(localStorage.getItem(key)!).body), doc.id);
    await editor.fill(stored);
    await expect(local).toBeVisible();
    await expect.poll(savedBodies).toEqual([stored]);

    const restoreWrites = await failWrites(page, doc.id);
    await editor.fill(latest);
    await expect(unsafe).toBeVisible();
    // The network comes back before the document service is reachable.
    let unavailable = true;
    const events: string[] = [];
    const access = path.replace(/\/content$/, "/access");
    page.on("response", response => {
      if (response.request().method() !== "GET" || response.status() !== 200) return;
      const url = new URL(response.url()).pathname;
      if (url === "/api/me") events.push("identity");
      if (url === access) events.push("access");
      if (url === path) events.push("content");
    });
    page.on("request", request => {
      if (request.method() === "GET" && request.url().endsWith(path)) events.push("read");
      if (request.method() === "POST" && request.url().endsWith(path + "/commit")) events.push("write");
    });
    const expectVerifiedRead = () => {
      const identity = events.indexOf("identity");
      const allowed = events.indexOf("access", identity + 1);
      expect(identity).toBeGreaterThanOrEqual(0);
      expect(allowed).toBeGreaterThan(identity);
      expect(events.indexOf("read")).toBeGreaterThan(allowed);
    };
    await page.route("**" + path, (route) =>
      unavailable ? route.abort("internetdisconnected") : route.continue());
    let failedReads = 0;
    page.on("requestfailed", (request) => {
      if (request.method() === "GET" && request.url().endsWith(path)) failedReads++;
    });
    await context.setOffline(false);
    // Include the query client's retry before checking the editor's settled state.
    await expect.poll(() => failedReads, { timeout: 15000 }).toBeGreaterThanOrEqual(2);
    expectVerifiedRead();
    expect(events).not.toContain("content");
    expect(events).not.toContain("write");
    await expect(editor).toHaveText(latest);
    expect(await savedBodies()).toEqual([stored]);
    await expect(unsafe).toBeVisible();
    await expect(local).toHaveCount(0);
    await unsafe.locator("../..").screenshot({ path: test.info().outputPath("unsafe-draft.png") });
    await expectSource(page, latest);
    expect((await api.cortexRequest(path)).body).toMatchObject({ body: "Initial", version: initial.version });

    await restoreWrites.evaluate((restore) => restore());
    events.length = 0;
    const saving = page.waitForResponse((response) =>
      response.request().method() === "POST" && response.url().endsWith(path + "/commit"));
    unavailable = false;
    await page.getByRole("button", { name: "Save draft", exact: true }).click();
    expect((await saving).status()).toBe(200);
    expectVerifiedRead();
    expect(events.indexOf("content")).toBeGreaterThan(events.indexOf("read"));
    expect(events.indexOf("write")).toBeGreaterThan(events.indexOf("content"));
    await expect.poll(savedBodies).toEqual([]);
    await page.reload();
    await expect(editor).toHaveText(latest, { timeout: 30000 });
    expect((await api.cortexRequest(path)).body).toMatchObject({
      body: latest, version: initial.version + 1, document_revision: initial.document_revision + 1,
    });
  } finally {
    try { await context.close(); } finally { await api.cleanup(); }
  }
});

test("a late conflict keeps the storage warning and manual merge for newer typing", async ({ page, context }) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Draft conflict", { kind: "doc", description: "Initial" });
    const path = "/api/documents/" + doc.id + "/content";
    const initial = (await api.cortexRequest(path)).body;
    await page.goto(`/${slug}/documents/${doc.id}`);
    const editor = page.locator(`[data-document-owner="${doc.id}"] .tiptap`).first();
    await expect(editor).toHaveText("Initial", { timeout: 30000 });

    // Let another writer win after the page sends its original draft.
    const remote = "Remote change";
    const attempts: string[] = [];
    let status: number | undefined;
    await page.route("**" + path + "/commit", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      attempts.push(route.request().postDataJSON().body);
      if (attempts.length > 1) return route.continue();
      const result = await api.cortexRequest(path + "/commit", "POST", {
        mutation_id: crypto.randomUUID(), body: remote, document_format: 0,
        base_version: initial.version, expected_document_revision: initial.document_revision,
      });
      expect(result.status).toBe(200);
      const response = await route.fetch();
      status = response.status();
      await gate;
      await route.fulfill({ response });
    });
    const first = "Earlier draft";
    const latest = "Newer typing 最新输入";
    await editor.fill(first);
    await expect.poll(() => status, { timeout: 15000 }).toBe(409);
    const restore = await failWrites(page, doc.id);
    const unsafe = page.getByText("Draft is not safely saved on this device", { exact: true });
    await editor.fill(latest);
    await expect(unsafe).toBeVisible();
    release();
    const draft = page.getByLabel("Your draft — edit to merge");
    await expect(draft).toHaveValue(latest);
    await expect(unsafe).toBeVisible();
    await expect(page.getByText("Saved locally · not yet synced", { exact: true })).toHaveCount(0);
    await unsafe.locator("../..").screenshot({ path: test.info().outputPath("storage-conflict.png") });
    const combined = remote + " / " + latest;
    await draft.fill(combined);
    await expect(draft).toHaveValue(combined);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(unsafe).toBeVisible();
    await expect(page.getByRole("button", { name: "Replace with draft", exact: true })).toBeVisible();
    await expectSource(page, combined);
    expect(attempts).toEqual([first]);
    expect((await api.cortexRequest(path)).body).toMatchObject({ version: initial.version + 1, body: remote });
    await restore.evaluate((resume) => resume());
    await page.getByRole("button", { name: "Compare latest version", exact: true }).click();
    await expect(page.locator("details pre").filter({ hasText: remote })).toBeVisible();
    await page.getByRole("button", { name: "Save merged draft", exact: true }).click();
    await expect(draft).toHaveCount(0);
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    await expect(unsafe).toHaveCount(0);
    await page.reload();
    await expect(editor).toHaveText(combined, { timeout: 30000 });
    expect(attempts).toEqual([first, combined]);
    expect((await api.cortexRequest(path)).body).toMatchObject({
      version: initial.version + 2, document_revision: initial.document_revision + 2, body: combined,
    });
  } finally {
    release();
    try { await context.close(); } finally { await api.cleanup(); }
  }
});

for (const refused of [true, false]) {
  test(`private copy ${refused ? "refusal" : "lost response"} with full draft storage protects newer typing`, async ({ page, context }) => {
    test.setTimeout(180000);
    const api = await createTestApi();
    const copies = new Set<string>();
    const requests: { mutation_id: string; body: string }[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    try {
      const slug = await loginAsDefault(page);
      const doc = await api.createIssue("Private draft", { kind: "doc", description: "Initial" });
      const path = "/api/documents/" + doc.id;
      const current = async () => (await api.cortexRequest(path + "/content")).body;
      const initial = await current();
      await page.goto(`/${slug}/documents/${doc.id}`);
      const editor = page.locator(`[data-document-owner="${doc.id}"] .tiptap`).first();
      await expect(editor).toHaveText("Initial", { timeout: 60000 });
      await context.setOffline(true);
      const first = "First draft";
      const latest = "Latest changes 最新输入";
      await editor.fill(first);
      await editor.press("Tab");
      await expect(page.getByText("Saved locally · not yet synced")).toBeVisible();
      expect((await api.cortexRequest(path + "/content/commit", "POST", {
        mutation_id: crypto.randomUUID(), body: "Remote", document_format: 0,
        base_version: initial.version, expected_document_revision: initial.document_revision,
      })).status).toBe(200);
      const { version, document_revision } = await current();
      await context.setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      const draft = page.getByLabel("Your draft — edit to merge");
      await expect(draft).toHaveValue(first);
      await page.route("**" + path + "/copies", async (route) => {
        requests.push(route.request().postDataJSON());
        // Delay a definite refusal or lose a real success after the server creates the copy.
        if (refused && requests.length === 1) {
          await gate;
          return route.fulfill({ status: 422, json: { code: "document_resource_unavailable", error: "resource bytes do not match the saved version" } });
        }
        const response = await route.fetch();
        expect(response.status()).toBe(201);
        copies.add((await response.json()).id);
        if (!refused && requests.length === 1) {
          await gate;
          return route.abort("failed");
        }
        await route.fulfill({ response });
      });
      const save = page.getByRole("button", { name: "Save private copy" });
      const retry = page.getByRole("button", { name: "Retry private copy" });
      await save.click();
      await expect.poll(() => refused ? requests.length : copies.size).toBe(1);
      const restore = await failWrites(page, doc.id);
      await draft.fill(latest);
      const unsafe = page.getByText("Draft is not safely saved on this device");
      await expect(unsafe).toBeVisible();
      release();
      const action = refused ? save : retry;
      await expect(action).toBeEnabled();
      await expect(unsafe).toBeVisible();
      await expect(draft).toHaveValue(latest);
      await expectSource(page, latest);
      const savedBodies = () => page.evaluate((id) => Object.keys(localStorage)
        .filter(key => key.startsWith("document-draft:1:") && key.includes(id))
        .map(key => JSON.parse(localStorage.getItem(key)!).body), doc.id);
      expect(await savedBodies()).toEqual([first]);
      const result = refused ? "Copy refused." : "Copy not confirmed.";
      await expect(page.getByText(result + " Download the source before closing this page.")).toBeVisible();
      await expect(page.getByText(/Your (complete )?draft is preserved/)).toHaveCount(0);
      await unsafe.locator("../..").screenshot({ path: test.info().outputPath("copy-quota.png") });
      expect(requests).toHaveLength(1);
      await restore.evaluate((restore) => restore());
      await action.click();
      if (refused) {
        await expect.poll(() => copies.size).toBe(1);
        expect(requests.map((r) => r.body)).toEqual([first, latest]);
        expect(requests[1].mutation_id).not.toBe(requests[0].mutation_id);
      } else {
        const open = page.getByRole("button", { name: "Open copy" });
        await expect(open).toBeVisible();
        await expect(unsafe).toBeHidden();
        await expect(draft).toHaveValue(latest);
        expect(requests).toHaveLength(2);
        expect(requests[1]).toEqual(requests[0]);
        await open.click();
      }
      expect(copies.size).toBe(1);
      const [id] = copies;
      await expect(page).toHaveURL(new RegExp(`/documents/${id}$`), { timeout: 20000 });
      expect(await savedBodies()).toEqual(refused ? [] : [latest]);
      expect((await api.cortexRequest("/api/documents/" + id + "/access")).body.scope).toBe("private");
      expect((await api.cortexRequest("/api/documents/" + id + "/content")).body.body).toBe(refused ? latest : first);
      expect(await current()).toMatchObject({ version, document_revision, body: "Remote" });
    } finally {
      release();
      for (const id of copies) await api.deleteIssue(id);
      await api.cleanup();
    }
  });
}

test("download-only edits block a restore across focus and refresh until explicitly discarded", async ({ page }) => {
  test.setTimeout(100000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Memory draft", { kind: "doc", description: "Original" });
    const path = "/api/documents/" + doc.id;
    const base = (await api.cortexRequest(path + "/content")).body;
    expect((await api.cortexRequest(path + "/content/commit", "POST", {
      mutation_id: crypto.randomUUID(), body: "Saved", document_format: 0,
      base_version: base.version, expected_document_revision: base.document_revision,
    })).status).toBe(200);
    await page.goto(`/${slug}/documents/${doc.id}`, { waitUntil: "domcontentloaded" });
    const editor = page.locator('[data-document-body] .tiptap[contenteditable="true"]').first();
    await expect(editor).toHaveText("Saved", { timeout: 30000 });
    const restoreWrites = await failWrites(page, doc.id);
    const input = "Unsaved text only";
    await editor.fill(input);
    await expect(page.getByText("Draft is not safely saved on this device", { exact: true })).toBeVisible();
    await page.route("**" + path + "/access", route => route.fulfill({ status: 404, json: { error: "Not available" } }), { times: 1 });
    const discard = page.getByRole("button", { name: "Discard unsaved edits" });
    await expect(discard).toBeVisible({ timeout: 20000 });
    await restoreWrites.evaluate(restore => restore());
    await expect(editor).toHaveText("Saved", { timeout: 20000 });
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    await page.getByRole("button", { name: /^v1 ·/ }).click();
    await page.getByRole("switch", { name: "Compare saved versions" }).click();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    const restore = page.getByRole("button", { name: "Restore this version" });
    await expect(restore).toBeDisabled();
    await expectSource(page, input);
    await expect(restore).toBeDisabled();
    await discard.click();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(restore).toBeDisabled();
    await page.locator("main").filter({ has: discard }).first().screenshot({ path: test.info().outputPath("memory-draft.png") });
    await discard.click();
    await page.getByRole("button", { name: "Discard permanently" }).click();
    await expect(restore).toBeEnabled();
    expect((await api.cortexRequest(path + "/content")).body).toMatchObject({ version: 2, body: "Saved" });
  } finally {
    await api.cleanup();
  }
});
