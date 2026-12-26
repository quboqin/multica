import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";
import { TestApiClient } from "./fixtures";
import { createColumnSheet, editColumnSheetOffline, expectColumnSheet } from "./document-sheet-columns";

test.use({ viewport: { width: 1600, height: 1100 }, trace: "off", actionTimeout: 20000 });

test("a reader sees the confirmed calculation after offline row insertion and column reordering", async ({ page, browser }) => {
  test.setTimeout(150000);
  const api = await createTestApi();
  const reader = new TestApiClient();
  const context = await browser.newContext({ viewport: { width: 1600, height: 1100 } });
  try {
    const slug = await loginAsDefault(page);
    const fixture = await createColumnSheet(api);
    const { doc, path, sheetId } = fixture;
    const identity = await reader.login(`sheet-reader-${randomUUID()}@e2e.test`, "Sheet reader");
    await api.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
    reader.setWorkspaceId(doc.workspace_id);
    reader.setWorkspaceSlug(slug);
    await reader.markUserOnboarded();
    const access = await api.cortexRequest(path + "/access", "PUT", {
      scope: "private", scope_role: "view", expected_revision: 1,
      collaborators: [{ user_id: identity.user.id, role: "view" }],
    });
    expect(access.status).toBe(200);
    const route = `/${slug}/documents/${doc.id}`;
    await page.goto(route);
    const saved = await editColumnSheetOffline(page, api, fixture);
    await context.addInitScript(token => localStorage.setItem("multica_token", token!), reader.getToken());
    const viewer = await context.newPage();
    await viewer.goto(route);
    const area = viewer.locator("[data-document-body]");
    await expectColumnSheet(area, sheetId, true);
    await expect(area.locator('[contenteditable="true"]')).toHaveCount(0);
    await expect(area.getByLabel("Cell B2", { exact: true })).toHaveCount(0);
    expect((await reader.cortexRequest(path + "/content")).body).toMatchObject(saved);
  } finally {
    await context.close();
    await reader.cleanup();
    await api.cleanup();
  }
});
