import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1600, height: 1100 }, actionTimeout: 20000 });
test("repairs a preflight-refused private copy without changing the source or sending the refused body", async ({ page, context }) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  const copies = new Set<string>();
  const refused = `\`\`\`mermaid\nflowchart TD\n${Array.from({ length: 1001 }, (_, index) => `n${index}[Node ${index}]`).join("\n")}\n\`\`\``;
  const repaired = "Repaired private copy";
  const requests: { mutation_id: string; body: string }[] = [];
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Refused private copy", { kind: "doc", description: "Original paragraph" });
    const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    await page.goto(`/${slug}/documents/${doc.id}`);
    const editor = page.locator('[data-document-body] [contenteditable="true"]').first();
    await expect(editor).toContainText("Original paragraph", { timeout: 60000 });
    await context.setOffline(true);
    await editor.fill("Retained local paragraph");
    await editor.press("Tab");
    await expect(page.getByText("Saved locally · not yet synced", { exact: true })).toBeVisible();
    expect((await api.cortexRequest(`/api/documents/${doc.id}/content/commit`, "POST", {
      mutation_id: crypto.randomUUID(), body: "Remote paragraph", document_format: 0,
      base_version: base.version, expected_document_revision: base.document_revision,
    })).status).toBe(200);
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    const draft = page.getByLabel("Your draft — edit to merge");
    await draft.fill(refused);
    await page.route(`**/api/documents/${doc.id}/copies`, async (route) => {
      requests.push(route.request().postDataJSON());
      const response = await route.fetch();
      expect(response.status()).toBe(201);
      if (response.status() === 201) copies.add((await response.json()).id);
      await route.fulfill({ response });
    });
    const copy = page.getByRole("button", { name: "Save private copy", exact: true });
    await copy.click();
    await expect(page.getByText("Copy refused. Your complete draft is preserved. Repair the source before saving a new private copy.", { exact: true })).toBeVisible({ timeout: 15000 });
    await expect(copy).toBeDisabled();
    await expect(draft).toHaveValue(refused);
    expect(requests).toHaveLength(0);
    const refusedMutation = await page.evaluate(documentId => Object.entries(localStorage)
      .filter(([key]) => key.startsWith("document-draft:1:"))
      .map(([, value]) => JSON.parse(value))
      .find(value => value.scope.documentId === documentId)?.copyOperation?.input.mutation_id, doc.id);
    expect(refusedMutation).toBeTruthy();
    const unchanged = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    expect(unchanged.body).toBe("Remote paragraph");
    await page.screenshot({ path: test.info().outputPath("preflight-refused-copy.png"), fullPage: true });
    await draft.fill(repaired);
    await expect(copy).toBeEnabled();
    await copy.click();
    await expect(page).not.toHaveURL(new RegExp(`/documents/${doc.id}$`), { timeout: 20000 });
    expect(requests).toHaveLength(1);
    expect(requests[0].body).toBe(repaired);
    expect(requests[0].mutation_id).not.toBe(refusedMutation);
    expect(copies.size).toBe(1);
    const copyId = [...copies][0];
    await expect(page).toHaveURL(new RegExp(`/documents/${copyId}$`));
    expect((await api.cortexRequest(`/api/documents/${copyId}/content`)).body.body).toBe(repaired);
    expect((await api.cortexRequest(`/api/documents/${copyId}/access`)).body.scope).toBe("private");
    const source = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    expect(source.body).toBe(unchanged.body);
    expect(source.version).toBe(unchanged.version);
  } finally {
    await context.setOffline(false);
    for (const id of copies) await api.deleteIssue(id);
    await api.cleanup();
  }
});

for (const lostResponse of [false, true]) {
  test(`saves a private conflict copy${lostResponse ? " after a lost response without discarding new input" : " before navigating"}`, async ({ page, context }) => {
    test.setTimeout(180000);
    const api = await createTestApi();
    const copies = new Set<string>();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    try {
      const slug = await loginAsDefault(page);
      const doc = await api.createIssue("Private conflict copy", { kind: "doc", description: "Original paragraph" });
      const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
      await page.goto(`/${slug}/documents/${doc.id}`);
      const editor = page.locator('[data-document-body] [contenteditable="true"]').first();
      await expect(editor).toContainText("Original paragraph", { timeout: 60000 });
      await context.setOffline(true);
      await editor.fill("Retained local paragraph");
      await editor.press("Tab");
      await expect(page.getByText("Saved locally · not yet synced", { exact: true })).toBeVisible();
      expect((await api.cortexRequest(`/api/documents/${doc.id}/content/commit`, "POST", {
        mutation_id: crypto.randomUUID(), body: "Remote paragraph", document_format: 0,
        base_version: base.version, expected_document_revision: base.document_revision,
      })).status).toBe(200);
      await context.setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      const requests: unknown[] = [];
      await page.route(`**/api/documents/${doc.id}/copies`, async (route) => {
        requests.push(route.request().postDataJSON());
        const response = await route.fetch();
        expect(response.status()).toBe(201);
        copies.add((await response.json()).id);
        if (lostResponse && requests.length === 1) await route.abort("failed");
        else await route.fulfill({ response });
      });
      await page.getByRole("button", { name: "Save private copy", exact: true }).click();
      if (lostResponse) {
        await expect(page.getByText("Copy failed. Your draft is preserved. Retry the same copy.", { exact: true })).toBeVisible();
        await editor.fill("Newer input after the copy");
        await editor.press("Tab");
        await page.getByRole("button", { name: "Retry private copy", exact: true }).click();
        await expect(page.getByRole("button", { name: "Open copy", exact: true })).toBeVisible();
        await expect(editor).toContainText("Newer input after the copy");
        expect(requests).toHaveLength(2);
        expect(requests[1]).toEqual(requests[0]);
        await page.screenshot({ path: test.info().outputPath("document-copy-retained.png"), fullPage: true });
        await page.getByRole("button", { name: "Open copy", exact: true }).click();
      }
      await expect(page).not.toHaveURL(new RegExp(`/documents/${doc.id}$`), { timeout: 20000 });
      expect(copies.size).toBe(1);
      const copyId = [...copies][0];
      await expect(page).toHaveURL(new RegExp(`/documents/${copyId}$`));
      await expect(editor).toContainText("Retained local paragraph");
      const access = (await api.cortexRequest(`/api/documents/${copyId}/access`)).body;
      expect(access.scope).toBe("private");
      expect((await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body).toBe("Remote paragraph");
      if (!lostResponse) await page.screenshot({ path: test.info().outputPath("document-private-copy.png"), fullPage: true });
      expect(errors).toEqual([]);
    } finally {
      await context.setOffline(false);
      for (const id of copies) await api.deleteIssue(id);
      await api.cleanup();
    }
  });
}
