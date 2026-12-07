import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";
import { TestApiClient } from "./fixtures";

test.use({ viewport: { width: 1600, height: 1100 }, actionTimeout: 20000 });
test("retains section identity after rename and locates duplicate titles in editor and reader", async ({ page, browser }) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  const reader = new TestApiClient();
  const context = await browser.newContext({ viewport: { width: 1600, height: 1100 } });
  try {
    const slug = await loginAsDefault(page);
    const identity = await reader.login(`heading-reader-${Date.now()}@multica.ai`, "Section reader");
    const doc = await api.createIssue("Stable sections", { kind: "doc", description: "# Introduction\n\n## Repeated title\n\nFirst section.\n\n# Conclusion\n\n## Repeated title\n\nSecond section." });
    await api.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
    reader.setWorkspaceId(doc.workspace_id); reader.setWorkspaceSlug(slug); await reader.markUserOnboarded();
    expect((await api.cortexRequest(`/api/documents/${doc.id}/access`, "PUT", {
      scope: "private", scope_role: "view", expected_revision: 1, collaborators: [{ user_id: identity.user.id, role: "view" }],
    })).status).toBe(200);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`/${slug}/documents/${doc.id}`);
    await page.getByRole("button", { name: "Enable stable section links", exact: true }).click({ timeout: 60000 });
    const headings = page.locator('[data-document-body] [data-document-heading-id]');
    await expect(headings).toHaveCount(4);
    const ids = await headings.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-document-heading-id")));
    expect(new Set(ids).size).toBe(4);
    await headings.first().fill("Renamed introduction");
    await headings.first().press("Tab");
    await expect.poll(async () => (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body).toContain("# Renamed introduction");
    await page.reload();
    await expect(headings.first()).toHaveText("Renamed introduction", { timeout: 20000 });
    expect(await headings.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-document-heading-id")))).toEqual(ids);
    const locate = async (target: typeof page) => {
      await target.evaluate(() => {
        const original = Element.prototype.scrollIntoView;
        Element.prototype.scrollIntoView = function (options) {
          document.body.dataset.lastSection = this.getAttribute("data-document-heading-id") ?? "";
          original.call(this, options);
        };
      });
      await target.getByRole("navigation", { name: "Outline", exact: true }).getByRole("button", { name: "Repeated title", exact: true }).nth(1).click();
      await expect(target.locator("body")).toHaveAttribute("data-last-section", ids[3]!);
    };
    await locate(page);
    await context.addInitScript((token) => { localStorage.setItem("multica_token", token!); localStorage.setItem("multica:chat:isOpen", "false"); }, reader.getToken());
    const viewer = await context.newPage();
    viewer.on("pageerror", (error) => errors.push(error.message));
    await viewer.goto(`/${slug}/documents/${doc.id}`);
    await expect(viewer.locator('[data-document-body] [data-document-heading-id]')).toHaveCount(4, { timeout: 60000 });
    await expect(viewer.locator('[data-document-body] [contenteditable="true"]')).toHaveCount(0);
    await locate(viewer);
    await viewer.screenshot({ path: ".artifacts/MAGI-77/document-stable-headings.png", fullPage: true });
    expect(errors).toEqual([]);
  } finally { await context.close(); await reader.cleanup(); await api.cleanup(); }
});
