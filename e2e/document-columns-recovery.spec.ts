import { expect, test } from "@playwright/test";
import { documentBlock, documentFence, documentSourceHeader, parseDocumentSource } from "../packages/core/documents/source";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1600, height: 1100 } });

test("recovers reordered nested columns after offline editing and leaving the editor", async ({ page, context }) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Nested column recovery", { kind: "doc", description: "Initial" });
    const contentURL = `/api/documents/${doc.id}/content`;
    const base = (await api.cortexRequest(contentURL)).body;
    const ids = Array.from({ length: 10 }, () => crypto.randomUUID());
    const body = (id: string, text: string) => documentSourceHeader + "\n\n" + documentBlock(id, text);
    const nested = JSON.stringify({ schemaVersion: 1, id: ids[1], columns: [
      { id: ids[2], body: body(ids[3]!, "Nested original") },
      { id: ids[4], body: body(ids[5]!, "Nested neighbor") },
    ] });
    const outer = JSON.stringify({ schemaVersion: 1, id: ids[0], future: "EXACT_INTEGER", columns: [
      { id: ids[6], body: body(ids[1]!, documentFence("multica-columns", nested)) },
      { id: ids[7], body: body(ids[8]!, "Outer neighbor") },
    ] }).replace('"EXACT_INTEGER"', "90071992547409931234");
    const opaque = documentBlock(ids[9]!, documentFence("multica-future", '{"keep":90071992547409931235}'));
    const source = body(ids[0]!, documentFence("multica-columns", outer)) + opaque;
    expect((await api.cortexRequest(`${contentURL}/commit`, "POST", {
      mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
      body: source, document_format: 1,
    })).status).toBe(200);
    const original = (await api.cortexRequest(contentURL)).body;
    await page.goto(`/${slug}/documents/${doc.id}`);
    let nestedParagraph = page.locator(`[data-document-body] .tiptap [data-document-column="${ids[2]}"] p`).first();
    await expect(nestedParagraph).toHaveText("Nested original");
    await context.setOffline(true);
    await page.getByRole("button", { name: "Move column 2 left", exact: true }).first().click();
    await nestedParagraph.click();
    await page.keyboard.press("End");
    await page.keyboard.insertText(" 最新离线稿");
    await page.close();
    expect(page.isClosed()).toBe(true);
    const unchanged = (await api.cortexRequest(contentURL)).body;
    expect(unchanged.body).toBe(original.body);
    expect(unchanged.version).toBe(original.version);
    expect(unchanged.document_revision).toBe(original.document_revision);

    await context.setOffline(false);
    page = await context.newPage();
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`/${slug}/documents/${doc.id}`);
    nestedParagraph = page.locator(`[data-document-body] .tiptap [data-document-column="${ids[2]}"] p`).first();
    await page.getByRole("button", { name: /^Recover local drafts / }).first().click();
    await expect(nestedParagraph).toHaveText("Nested original 最新离线稿");
    const committed = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith(`${contentURL}/commit`));
    await page.getByRole("button", { name: "Save draft", exact: true }).click();
    expect((await committed).status()).toBe(200);
    const saved = (await api.cortexRequest(contentURL)).body;
    expect(saved.version).toBe(original.version + 1);
    expect(saved.document_revision).toBeGreaterThan(original.document_revision);
    expect(saved.body).toContain("90071992547409931234");
    expect(saved.body).toContain(opaque);
    const parsed = parseDocumentSource(saved.body);
    const columns = parsed.blocks[0]!.columns!;
    expect(parsed.blocks.map(block => block.id)).toEqual([ids[0], ids[9]]);
    expect(columns.map(column => column.id)).toEqual([ids[7], ids[6]]);
    expect(columns[0]!.body).toContain("Outer neighbor");
    const inner = columns[1]!.source.blocks[0]!;
    expect(inner.id).toBe(ids[1]);
    expect(inner.columns!.map(column => column.id)).toEqual([ids[2], ids[4]]);
    expect(inner.columns![0]!.source.blocks[0]!.id).toBe(ids[3]);
    expect(inner.columns![0]!.body).toContain("Nested original 最新离线稿");
    expect(inner.columns![1]!.body).toContain("Nested neighbor");
    await page.reload();
    await expect(nestedParagraph).toHaveText("Nested original 最新离线稿");
    await expect(page.locator('[data-document-body] .tiptap .document-column').first()).toHaveAttribute("data-document-column", ids[7]!);
    expect((await api.cortexRequest(contentURL)).body.body).toBe(saved.body);
    await page.screenshot({ path: test.info().outputPath("nested-column-recovery.png"), fullPage: true });
    expect(errors).toEqual([]);
  } finally { await context.setOffline(false); await page.close(); await api.cleanup(); }
});
