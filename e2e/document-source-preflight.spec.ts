import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1440, height: 1000 } });
test("retains an offline PlantUML draft, checks it with read permission, and saves only repaired source", async ({ page, context }) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("PlantUML save preflight", { kind: "doc", description: "Draft" });
    const source = "@startuml\nAlice -> Bob: Original\n@enduml";
    const id = crypto.randomUUID();
    const body = `<!-- multica-document:1 -->\n\n<!-- multica:block ${id} -->\n\`\`\`plantuml\n${source}\n\`\`\`\n`;
    const initial = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    expect((await api.cortexRequest(`/api/documents/${doc.id}/content/commit`, "POST", {
      mutation_id: crypto.randomUUID(), base_version: initial.version, expected_document_revision: initial.document_revision,
      body, document_format: 1,
    })).status).toBe(200);
    const baseline = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    await page.goto(`/${slug}/documents/${doc.id}`);
    const code = page.locator(".code-block-wrapper:visible > pre code");
    await expect(page.getByRole("img", { name: "PlantUML", exact: true })).toBeVisible({ timeout: 30000 });
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const replace = async (text: string) => {
      await code.click();
      await expect(page.locator('[data-document-body] [contenteditable="true"]').first()).toBeFocused();
      await code.evaluate(node => {
        const range = document.createRange();
        range.selectNodeContents(node);
        const selection = window.getSelection()!;
        selection.removeAllRanges(); selection.addRange(range);
      });
      expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(await code.textContent());
      await page.evaluate(value => navigator.clipboard.writeText(value), text);
      await page.keyboard.press("Control+V");
      await expect(code).toHaveText(text);
    };
    let writes = 0;
    page.on("request", request => { if (new URL(request.url()).pathname === `/api/documents/${doc.id}/content/commit`) writes++; });
    await context.setOffline(true);
    const invalid = "@startuml\nthis is invalid ??\n@enduml";
    await replace(invalid);
    await expect.poll(() => page.evaluate(blockId => Object.entries(localStorage).filter(([key]) => key.startsWith("document-draft:1:")).map(([, value]) => JSON.parse(value).body as string).find(value => value.includes(blockId)), id)).toContain(invalid);
    const analysis = page.waitForResponse(response => new URL(response.url()).pathname === `/api/documents/${doc.id}/analyze/plantuml`);
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    expect((await analysis).status()).toBe(422);
    await expect(page.getByRole("alert").filter({ hasText: "semantic analysis could not determine" })).toBeVisible();
    expect(writes).toBe(0);
    const unchanged = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    expect(unchanged.body).toBe(baseline.body);
    expect(unchanged.version).toBe(baseline.version);
    await page.screenshot({ path: test.info().outputPath("plantuml-preflight-retained.png") });
    await context.setOffline(true);
    await replace(source.replace("Original", "Repaired"));
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 15000 });
    expect(writes).toBe(1);
    const saved = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    expect(saved.body).toContain("Alice -> Bob: Repaired");
    expect(saved.version).toBeGreaterThan(baseline.version);
  } finally {
    try { if (!page.isClosed()) await context.setOffline(false); }
    finally { await api.cleanup(); }
  }
});
