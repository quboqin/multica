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
    await page.route("**" + path, (route) =>
      unavailable ? route.abort("internetdisconnected") : route.continue());
    let failedReads = 0;
    page.on("requestfailed", (request) => {
      if (request.method() === "GET" && request.url().endsWith(path)) failedReads++;
    });
    await context.setOffline(false);
    // Include the query client's retry before checking the editor's settled state.
    await expect.poll(() => failedReads, { timeout: 15000 }).toBeGreaterThanOrEqual(2);
    await expect(editor).toHaveText(latest);
    expect(await savedBodies()).toEqual([stored]);
    await expect(unsafe).toBeVisible();
    await expect(local).toHaveCount(0);
    await unsafe.locator("../..").screenshot({ path: test.info().outputPath("unsafe-draft.png") });
    await expectSource(page, latest);
    expect((await api.cortexRequest(path)).body).toMatchObject({ body: "Initial", version: initial.version });

    await restoreWrites.evaluate((restore) => restore());
    const saving = page.waitForResponse((response) =>
      response.request().method() === "POST" && response.url().endsWith(path + "/commit"));
    unavailable = false;
    await page.getByRole("button", { name: "Save draft", exact: true }).click();
    expect((await saving).status()).toBe(200);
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
