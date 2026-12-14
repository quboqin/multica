import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";
import { TestApiClient } from "./fixtures";

test.use({ viewport: { width: 1600, height: 1100 }, actionTimeout: 20000 });
test("assigns section links without modifying formula text or hiding an unfinished delimiter", async ({ page }) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const formula = "$$ x + y\n\n# formula text\n\nz $$";
    const body = ["# Before", formula, "## After", "$$", "## Unclosed is text"].join("\n\n");
    const doc = await api.createIssue("Formula and section identities", { kind: "doc", description: body });
    const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    await page.goto(`/${slug}/documents/${doc.id}`);
    const outline = page.getByRole("navigation", { name: "Outline", exact: true });
    await expect(outline.getByRole("button", { name: "Unclosed is text", exact: true })).toHaveCount(1);
    await expect(outline.getByRole("button", { name: "formula text", exact: true })).toHaveCount(0);
    const math = page.locator('[data-document-body] [data-type="block-math"]');
    await expect(math).toHaveCount(1);
    const expression = await math.getAttribute("data-expression");
    expect(expression).toContain("# formula text");
    const saved = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith(`/api/documents/${doc.id}/content/commit`));
    await page.getByRole("button", { name: "Enable stable section links", exact: true }).click();
    expect((await saved).status()).toBe(200);
    const current = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    expect(current.version).toBeGreaterThan(base.version);
    expect(current.body).toContain(formula);
    expect(current.body.match(/<!-- multica:heading /g)).toHaveLength(3);
    const headings = page.locator('[data-document-body] [data-document-heading-id]');
    await expect(headings).toHaveCount(3);
    const ids = await headings.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-document-heading-id")));
    expect(new Set(ids).size).toBe(3);
    await page.reload();
    await expect(math).toHaveAttribute("data-expression", expression!);
    await expect(headings).toHaveCount(3);
    expect(await headings.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-document-heading-id")))).toEqual(ids);
    await expect(outline.getByRole("button", { name: "Unclosed is text", exact: true })).toHaveCount(1);
    await expect(outline.getByRole("button", { name: "formula text", exact: true })).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath("formula-outline-identities.png") });
  } finally { await api.cleanup(); }
});

test("retains section identity after rename and locates duplicate titles in editor and reader", async ({ page, browser }) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  const reader = new TestApiClient();
  const context = await browser.newContext({ viewport: { width: 1600, height: 1100 } });
  try {
    const slug = await loginAsDefault(page);
    const identity = await reader.login(`heading-reader-${Date.now()}@multica.ai`, "Section reader");
    const spacing = Array.from({ length: 36 }, (_, n) => `Paragraph ${n + 1}`).join("\n\n");
    const doc = await api.createIssue("Stable sections", {
      kind: "doc",
      description: `# Introduction\n\n${spacing}\n\n## Repeated title\n\nFirst section.\n\n# Conclusion\n\n${spacing}\n\n## Repeated title\n\nSecond section.`,
    });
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
      const outline = target.getByRole("navigation", { name: "Outline", exact: true });
      const duplicates = outline.getByRole("button", { name: "Repeated title", exact: true });
      const sections = target.locator("[data-document-body] h2[data-document-heading-id]");
      const repeatedIds = [ids[1]!, ids[3]!];
      await expect(duplicates).toHaveCount(2);
      await expect(outline.getByRole("button", { name: "Renamed introduction", exact: true })).toHaveCount(1);
      for (const index of [0, 1]) {
        await target.getByRole("button", { name: "Collapse all sections", exact: true }).click();
        await expect(sections.first()).toBeHidden();
        await expect(sections.last()).toBeHidden();
        await duplicates.nth(index).click();
        const heading = sections.nth(index);
        await expect(heading).toHaveAttribute("data-document-heading-id", repeatedIds[index]!);
        await expect(heading).toBeInViewport();
        await expect(sections.nth(1 - index)).toBeHidden();
      }
    };
    const renamed = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    await locate(page);
    await context.addInitScript((token) => { localStorage.setItem("multica_token", token!); localStorage.setItem("multica:chat:isOpen", "false"); }, reader.getToken());
    const viewer = await context.newPage();
    viewer.on("pageerror", (error) => errors.push(error.message));
    await viewer.goto(`/${slug}/documents/${doc.id}`);
    await expect(viewer.locator('[data-document-body] [data-document-heading-id]')).toHaveCount(4, { timeout: 60000 });
    await expect(viewer.locator('[data-document-body] [contenteditable="true"]')).toHaveCount(0);
    await locate(viewer);
    await viewer.screenshot({ path: test.info().outputPath("document-stable-headings.png"), fullPage: true });
    const after = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    expect(after).toMatchObject({ body: renamed.body, version: renamed.version, document_revision: renamed.document_revision });
    expect(errors).toEqual([]);
  } finally { await context.close(); await reader.cleanup(); await api.cleanup(); }
});
