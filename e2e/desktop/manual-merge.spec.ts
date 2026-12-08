import { test, expect } from "./fixtures";

test("desktop manual merge keeps both writers and survives reopening", async ({
  desktop,
}, info) => {
  const { page, api, app } = desktop;
  const doc = await api.createIssue("Desktop manual merge", {
    kind: "doc",
    description: "Original paragraph",
  });
  const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`))
    .body;
  await desktop.openDocument(doc.id);
  const editor = page
    .locator('[data-document-body] [contenteditable="true"]')
    .first();
  await expect(editor).toContainText(base.body);
  try {
    await app.context().setOffline(true);
    await editor.fill("Local paragraph");
    await editor.press("Tab");
    await expect(
      page.getByText("Saved locally · not yet synced", { exact: true }),
    ).toBeVisible();
    expect(
      (
        await api.cortexRequest(
          `/api/documents/${doc.id}/content/commit`,
          "POST",
          {
            mutation_id: crypto.randomUUID(),
            body: "Remote paragraph",
            document_format: 0,
            base_version: base.version,
            expected_document_revision: base.document_revision,
          },
        )
      ).status,
    ).toBe(200);
  } finally {
    await app.context().setOffline(false);
  }
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  const merge = page.getByRole("textbox", {
    name: "Your draft — edit to merge",
    exact: true,
  });
  await expect(merge).toHaveValue("Local paragraph", { timeout: 20000 });
  await expect(
    page.locator("pre").filter({ hasText: "Remote paragraph" }),
  ).toBeVisible();
  await merge.fill("Local paragraph\n\nRemote paragraph");
  await page
    .getByRole("button", { name: "Save merged draft", exact: true })
    .click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  expect(
    (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body,
  ).toBe("Local paragraph\n\nRemote paragraph");
  await page.reload();
  await expect(editor).toContainText("Local paragraph");
  await expect(editor).toContainText("Remote paragraph");
  await expect(merge).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("desktop-manual-merge.png") });
});
