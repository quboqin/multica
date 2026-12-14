import { expect, test, type Page } from "@playwright/test";
import { documentBlock, documentSourceHeader } from "../packages/core/documents/source";
import type { TestApiClient } from "./fixtures";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off", video: "off", viewport: { width: 1600, height: 1100 } });

function documentReader(api: TestApiClient, path: string) {
  return async (suffix = "/content") => {
    const response = await api.cortexRequest(path + suffix);
    expect(response.status).toBe(200);
    return response.body;
  };
}

function localDrafts(page: Page, documentId: string) {
  return page.evaluate((id) => Object.keys(localStorage)
    .filter((key) => key.startsWith("document-draft:1:") && key.includes(id))
    .sort().map((key) => {
      const { id, scope, generation, body, base } = JSON.parse(localStorage.getItem(key)!);
      return { id, scope, generation, body, base };
    }), documentId);
}

test("reconnect saves only this tab and recovery merges a closed tab's offline edit", async ({ page, context }) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const title = "Offline edits from two tabs";
    const doc = await api.createIssue(title, { kind: "doc", description: "Initial" });
    const scope = { actorId: doc.creator_id, workspaceId: doc.workspace_id, documentId: doc.id };
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    const source = (left = "", right = "") => documentSourceHeader + "\n\n"
      + documentBlock(first, "First" + left) + documentBlock(second, "Second" + right);
    const path = "/api/documents/" + doc.id;
    const read = documentReader(api, path);
    const initial = await read();
    const commit = path + "/content/commit";
    const seeded = await api.cortexRequest(commit, "POST", {
      mutation_id: crypto.randomUUID(), base_version: initial.version,
      expected_document_revision: initial.document_revision, body: source(), document_format: 1,
    });
    expect(seeded.status).toBe(200);
    const base = await read();
    const checkServer = async (body: string, offset: number) => {
      expect(await read()).toMatchObject({
        title, body, document_format: 1, version: base.version + offset,
        document_revision: base.document_revision + offset,
      });
    };

    const peer = await context.newPage();
    const paragraph = (tab: Page, id: string) =>
      tab.locator(`[data-document-owner="${doc.id}"] .tiptap [data-document-block-id="${id}"] p`).first();
    const receipts: number[] = [];
    for (const tab of [page, peer]) {
      tab.on("response", (response) => {
        if (response.request().method() === "POST" && response.url().endsWith(commit)) receipts.push(response.status());
      });
      await tab.goto(`/${slug}/documents/${doc.id}`);
      await expect(paragraph(tab, first)).toHaveText("First", { timeout: 30000 });
      await expect(paragraph(tab, second)).toHaveText("Second");
    }
    const drafts = (tab = page) => localDrafts(tab, doc.id);
    const append = async (tab: Page, id: string, suffix: string) => {
      await paragraph(tab, id).click();
      await tab.keyboard.press("End");
      await tab.keyboard.insertText(suffix);
      await expect(tab.getByText("Saved locally · not yet synced", { exact: true })).toBeVisible();
    };
    const left = " 甲页离线";
    const right = " 乙页离线";
    await context.setOffline(true);
    await append(page, first, left);
    await append(peer, second, right);
    const both = await drafts();
    expect(both).toHaveLength(2);
    expect(new Set(both.map((draft) => draft.id)).size).toBe(2);
    for (const draft of both) {
      expect(draft.generation).toBeGreaterThan(0);
      expect(draft).toMatchObject({
        scope, base: { body: source(), version: base.version, documentRevision: base.document_revision },
      });
    }
    expect(both.map((draft) => draft.body).sort()).toEqual([source(left), source("", right)].sort());
    expect(await drafts(peer)).toEqual(both);
    const original = both.find((draft) => draft.body === source("", right))!;
    await peer.close();
    expect(await drafts()).toEqual(both);
    await checkServer(source(), 0);

    await context.setOffline(false);
    await expect.poll(() => drafts(), { timeout: 20000 }).toEqual([original]);
    await checkServer(source(left), 1);
    expect(receipts).toEqual([200]);

    // Recovering borrows a snapshot. Its original key could still belong to a live window.
    const recover = page.getByRole("button", { name: /^Recover local drafts / });
    await recover.click();
    await expect(paragraph(page, second)).toHaveText("Second" + right);
    const recovered = await drafts();
    expect(recovered).toHaveLength(2);
    expect(recovered).toContainEqual(original);
    const copy = recovered.find((draft) => draft.id !== original.id)!;
    expect(copy).toEqual({ ...original, id: expect.any(String) });
    expect(both.map((draft) => draft.id)).not.toContain(copy.id);
    await page.getByRole("button", { name: "Save draft", exact: true }).click();
    await expect.poll(() => drafts(), { timeout: 20000 }).toEqual([original]);
    await checkServer(source(left, right), 2);
    await expect(paragraph(page, first)).toHaveText("First" + left);
    await expect(paragraph(page, second)).toHaveText("Second" + right);

    await page.reload();
    await expect(recover).toBeVisible({ timeout: 30000 });
    await expect(paragraph(page, first)).toHaveText("First" + left);
    await expect(paragraph(page, second)).toHaveText("Second" + right);
    await page.getByRole("button", { name: "Discard this local draft", exact: true }).click();
    await expect(recover).toHaveCount(0);
    expect(await drafts()).toEqual([]);
    await checkServer(source(left, right), 2);
    expect(receipts).toEqual([200, 200]);
    for (const [index, body] of [source(), source(left), source(left, right)].entries()) {
      expect(await read("/versions/" + (base.version + index))).toMatchObject({ title, body });
    }
  } finally {
    try { await context.close(); } finally { await api.cleanup(); }
  }
});

test("choosing between two closed tabs keeps both originals through a same-paragraph conflict", async ({ page, context }) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Two offline alternatives", { kind: "doc", description: "Initial" });
    const path = "/api/documents/" + doc.id;
    const read = documentReader(api, path);
    const base = await read();
    const route = `/${slug}/documents/${doc.id}`;
    const peer = await context.newPage();
    const editor = (tab: Page) => tab.locator(`[data-document-owner="${doc.id}"] .tiptap`).first();
    for (const tab of [page, peer]) {
      await tab.goto(route);
      await expect(editor(tab)).toHaveText("Initial", { timeout: 30000 });
    }
    const first = "甲页提案";
    const second = "乙页提案";
    await context.setOffline(true);
    await editor(page).fill(first);
    await editor(peer).fill(second);
    for (const tab of [page, peer]) {
      await expect(tab.getByText("Saved locally · not yet synced", { exact: true })).toBeVisible();
    }
    const originals = await localDrafts(page, doc.id);
    expect(originals.map((draft) => draft.body).sort()).toEqual([first, second].sort());
    const reopened = await context.newPage();
    await page.close();
    await peer.close();
    await context.setOffline(false);
    await reopened.goto(route);
    const drafts = () => localDrafts(reopened, doc.id);
    const recoveries = reopened.getByRole("region", { name: "Recover local drafts", exact: true });
    const choices = recoveries.getByRole("button", { name: /^Recover local drafts / });
    const row = (text: string) => recoveries.locator("div").filter({ hasText: text });
    const choose = async (text: string) => {
      await expect(choices).toHaveCount(2, { timeout: 30000 });
      expect(await drafts()).toEqual(originals);
      await row(text).getByRole("button", { name: /^Recover local drafts / }).click();
      await expect(editor(reopened)).toHaveText(text);
    };
    const save = async (name: string, status: number) => {
      const receipt = reopened.waitForResponse((response) =>
        response.request().method() === "POST" && response.url().endsWith(path + "/content/commit"));
      await reopened.getByRole("button", { name, exact: true }).click();
      expect((await receipt).status()).toBe(status);
    };

    await choose(first);
    expect(await read()).toMatchObject({ body: "Initial", version: base.version });
    await save("Save draft", 200);
    await choose(second);
    await save("Save draft", 409);
    const conflict = reopened.getByLabel("Your draft — edit to merge");
    await expect(conflict).toHaveValue(second);
    await expect(reopened.locator("details pre").filter({ hasText: first })).toBeVisible();
    expect(await read()).toMatchObject({ body: first, version: base.version + 1 });
    const pending = await drafts();
    expect(pending).toHaveLength(3);
    expect(pending).toEqual(expect.arrayContaining(originals));

    const merged = first + " + " + second;
    await conflict.fill(merged);
    await save("Save merged draft", 200);
    await expect.poll(drafts).toEqual(originals);
    await reopened.reload();
    await expect(editor(reopened)).toHaveText(merged, { timeout: 30000 });
    await expect(choices).toHaveCount(2);
    await row(first).getByRole("button", { name: "Discard this local draft" }).click();
    await expect(choices).toHaveCount(1);
    expect(await drafts()).toEqual(originals.filter((draft) => draft.body === second));
    await recoveries.getByRole("button", { name: "Discard this local draft" }).click();
    await expect(choices).toHaveCount(0);
    expect(await drafts()).toEqual([]);
    expect(await read()).toMatchObject({
      body: merged, version: base.version + 2, document_revision: base.document_revision + 2,
    });
    for (const [index, body] of ["Initial", first, merged].entries()) {
      expect(await read("/versions/" + (base.version + index))).toMatchObject({ body });
    }
  } finally {
    try { await context.close(); } finally { await api.cleanup(); }
  }
});
