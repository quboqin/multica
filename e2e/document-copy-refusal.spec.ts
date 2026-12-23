import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off", video: "off", viewport: { width: 1600, height: 1100 }, actionTimeout: 20000 });

test("recovers a refused private copy and preserves edits made before a second refusal arrives", async ({ page, context }) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  const copies = new Set<string>();
  const requests: { mutation_id: string; body: string }[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Copy refusal", { kind: "doc", description: "Original paragraph" });
    const path = `/api/documents/${doc.id}`;
    const current = async () => (await api.cortexRequest(path + "/content")).body;
    const base = await current();
    await page.goto(`/${slug}/documents/${doc.id}`);
    const editor = page.locator('[data-document-body] [contenteditable="true"]').first();
    await expect(editor).toContainText("Original paragraph", { timeout: 60000 });
    await context.setOffline(true);
    await editor.fill("Local changes");
    await editor.press("Tab");
    await expect(page.getByText("Saved locally · not yet synced", { exact: true })).toBeVisible();
    expect((await api.cortexRequest(path + "/content/commit", "POST", {
      mutation_id: crypto.randomUUID(), body: "Remote changes", document_format: 0,
      base_version: base.version, expected_document_revision: base.document_revision,
    })).status).toBe(200);
    const { version, document_revision } = await current();
    const source = { body: "Remote changes", version, document_revision };
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    const draft = page.getByLabel("Your draft — edit to merge");
    await expect(draft).toHaveValue("Local changes");
    const copy = page.getByRole("button", { name: "Save private copy", exact: true });
    const warning = page.getByText("Copy refused. Your complete draft is preserved. Repair the source before saving a new private copy.", { exact: true });
    const first = "第一次复制";
    const second = "第二次复制";
    const latest = "响应返回前的新输入";
    await page.route(`**${path}/copies`, async (route) => {
      expect(route.request().method()).toBe("POST");
      requests.push(route.request().postDataJSON());
      if (requests.length <= 2) {
        if (requests.length === 2) await gate;
        // Model the API refusal after submission, independently of local preflight.
        await route.fulfill({
          status: 422,
          json: { code: "document_resource_unavailable", error: "resource bytes do not match the saved version" },
        });
        return;
      }
      const response = await route.fetch();
      if (response.status() === 201) copies.add((await response.json()).id);
      await route.fulfill({ response });
    });
    await draft.fill(first);
    await copy.click();
    await expect(warning).toBeVisible();
    await expect(copy).toBeDisabled();
    await expect(draft).toHaveValue(first);
    expect(await current()).toMatchObject(source);

    await page.reload();
    await page.getByRole("button", { name: /^Recover local drafts / }).first().click();
    await expect(draft).toHaveValue(first);
    await expect(warning).toBeVisible();
    await expect(copy).toBeDisabled();
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    expect(requests).toHaveLength(1);
    await draft.fill(second);
    await copy.click();
    await expect(page.getByRole("button", { name: "Retry private copy" })).toBeDisabled();
    await expect.poll(() => requests.length).toBe(2);
    await draft.fill(latest);
    release();
    await expect(copy).toBeEnabled();
    await expect(warning).toBeVisible();
    await expect(draft).toHaveValue(latest);
    expect(await current()).toMatchObject(source);
    expect(requests.map((r) => r.body)).toEqual([first, second]);

    await copy.click();
    await expect.poll(() => copies.size, { timeout: 20000 }).toBe(1);
    expect(requests.map((r) => r.body)).toEqual([first, second, latest]);
    for (const request of requests) expect(request.mutation_id).toBeTruthy();
    expect(new Set(requests.map((r) => r.mutation_id)).size).toBe(3);
    const [id] = copies;
    await expect(page).toHaveURL(new RegExp(`/documents/${id}$`), { timeout: 20000 });
    expect((await api.cortexRequest(`/api/documents/${id}/content`)).body.body).toBe(latest);
    expect((await api.cortexRequest(`/api/documents/${id}/access`)).body.scope).toBe("private");
    expect(await current()).toMatchObject(source);
  } finally {
    release();
    for (const id of copies) await api.deleteIssue(id);
    await api.cleanup();
  }
});
