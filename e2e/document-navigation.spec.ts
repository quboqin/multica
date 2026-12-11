import { expect, test } from "@playwright/test";
import { documentBlock, documentSourceHeader, parseDocumentSource } from "../packages/core/documents/source";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1600, height: 1100 } });

test("keeps pending document saves scoped across sidebar navigation", async ({ page }) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  let accepted = () => {};
  const firstAccepted = new Promise<void>(resolve => { accepted = resolve; });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    const slug = await loginAsDefault(page);
    const firstID = crypto.randomUUID(), secondID = crypto.randomUUID();
    const first = await api.createIssue("Pending navigation A", { kind: "doc", description: "Initial A" });
    const second = await api.createIssue("Independent navigation B", { kind: "doc", description: "Initial B" });
    const urlA = `/api/documents/${first.id}/content`, urlB = `/api/documents/${second.id}/content`;
    for (const [url, id, text] of [[urlA, firstID, "First document"], [urlB, secondID, "Second document"]] as const) {
      const base = (await api.cortexRequest(url)).body;
      expect((await api.cortexRequest(`${url}/commit`, "POST", {
        mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
        body: documentSourceHeader + "\n\n" + documentBlock(id, text), document_format: 1,
      })).status).toBe(200);
    }
    const beforeA = (await api.cortexRequest(urlA)).body;
    const beforeB = (await api.cortexRequest(urlB)).body;
    await page.goto(`/${slug}/documents/${first.id}`);
    const paragraphA = page.locator(`[data-document-body] .tiptap [data-document-block-id="${firstID}"] p`).first();
    await expect(paragraphA).toHaveText("First document");
    const oldEditor = await page.locator('[data-document-body] .tiptap[contenteditable="true"]').elementHandle();
    expect(oldEditor).not.toBeNull();
    const origin = await page.evaluate(() => performance.timeOrigin);
    await page.route(`**${urlA}/commit`, async route => {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      accepted();
      await gate;
      await route.fulfill({ response });
    }, { times: 1 });
    await paragraphA.click();
    await page.keyboard.press("End");
    await page.keyboard.insertText(" first save");
    await firstAccepted;
    const intermediate = (await api.cortexRequest(urlA)).body;
    expect(intermediate.body).toContain("First document first save");
    expect(intermediate.version).toBe(beforeA.version + 1);
    await paragraphA.click();
    await page.keyboard.press("End");
    await page.keyboard.insertText(" 最新后续稿");
    await page.getByRole("link", { name: "Independent navigation B", exact: true }).click();
    const paragraphB = page.locator(`[data-document-body] .tiptap [data-document-block-id="${secondID}"] p`).first();
    await expect(paragraphB).toHaveText("Second document");
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(origin);
    expect(await oldEditor!.evaluate(element => element.isConnected)).toBe(false);
    await expect(page.locator('[data-document-body]')).not.toContainText("First document");
    const savedB = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith(`${urlB}/commit`));
    await paragraphB.click();
    await page.keyboard.press("End");
    await page.keyboard.insertText(" B独立稿");
    expect((await savedB).status()).toBe(200);
    const latestA = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith(`${urlA}/commit`) && response.request().postDataJSON().body.includes("最新后续稿"));
    release();
    expect((await latestA).status()).toBe(200);
    await expect(paragraphB).toHaveText("Second document B独立稿");
    const afterA = (await api.cortexRequest(urlA)).body;
    const afterB = (await api.cortexRequest(urlB)).body;
    expect(afterA.version).toBe(beforeA.version + 2);
    expect(afterB.version).toBe(beforeB.version + 1);
    expect(afterA.body).toContain("First document first save 最新后续稿");
    expect(afterA.body).not.toContain("B独立稿");
    expect(afterB.body).toContain("Second document B独立稿");
    expect(afterB.body).not.toContain("First document");
    expect(parseDocumentSource(afterA.body).blocks.map(block => block.id)).toEqual([firstID]);
    expect(parseDocumentSource(afterB.body).blocks.map(block => block.id)).toEqual([secondID]);
    await page.getByRole("link", { name: "Pending navigation A", exact: true }).click();
    await expect(paragraphA).toHaveText("First document first save 最新后续稿");
    expect(await page.evaluate(() => performance.timeOrigin)).toBe(origin);
    await page.reload();
    await expect(paragraphA).toHaveText("First document first save 最新后续稿");
    await page.screenshot({ path: test.info().outputPath("navigation-save-isolation.png"), fullPage: true });
    expect(errors).toEqual([]);
  } finally { release(); await page.unrouteAll({ behavior: "wait" }); await api.cleanup(); }
});
