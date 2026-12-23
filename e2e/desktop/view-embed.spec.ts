import { expect, test } from "./fixtures";

test.use({ recordDesktop: false, trace: "off" });

test("desktop drops the live task view after deletion and preserves the document reference", async ({ desktop }) => {
  const { api, page } = desktop;
  const title = "Desktop task overview";
  const task = await api.createIssue("Embedded desktop task");
  const view = await api.cortexRequest("/api/issue-views", "POST", {
    name: title, scope_type: "workspace", visibility: "private",
    definition_version: 1, query: {}, display: { viewMode: "list" },
  });
  expect(view.status).toBe(201);
  const endpoint = "/api/issue-views/" + view.body.id;
  let removed = false;
  try {
    const marker = ":::multica-view " + view.body.id;
    const doc = await api.createIssue("Desktop live reference", {
      kind: "doc", description: "Team notes\n\n" + marker + "\n",
    });
    const path = `/api/documents/${doc.id}/content`;
    const content = async () => (await api.cortexRequest(path)).body;
    const before = await content();
    await desktop.openDocument(doc.id);
    const embed = page.locator('[data-document-body] [data-type="saved-view"]');
    await expect(embed).toContainText(task.title, { timeout: 30000 });
    await expect(embed).toContainText(title);
    await expect(embed.getByText("Live", { exact: true })).toBeVisible();
    expect((await api.cortexRequest(endpoint, "DELETE")).status).toBe(204);
    removed = true;
    await expect(embed).toContainText("View unavailable", { timeout: 15000 });
    await expect(embed).not.toContainText(title);
    await expect(embed).not.toContainText(task.title);
    await expect(embed.getByText("Live", { exact: true })).toHaveCount(0);
    await expect(embed.getByRole("button", { name: "Replace view" })).toBeEnabled();
    await page.reload();
    await expect(embed).toContainText("View unavailable", { timeout: 30000 });
    expect(await content()).toMatchObject({
      body: before.body, version: before.version, document_revision: before.document_revision,
    });
  } finally {
    if (!removed) await api.cortexRequest(endpoint, "DELETE");
  }
});
