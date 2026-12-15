import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1440, height: 1000 } });
test("keeps oversized Mermaid source offline, refuses the save online, and previews a repaired source", async ({ page, context }) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const source = "flowchart LR\nA --> B";
    const id = crypto.randomUUID();
    const body = `<!-- multica-document:1 -->\n\n<!-- multica:block ${id} -->\n\`\`\`mermaid\n${source}\n\`\`\`\n`;
    const doc = await api.createIssue("Mermaid preview capacity", { kind: "doc", description: "Capacity" });
    const initial = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    expect((await api.cortexRequest(`/api/documents/${doc.id}/content/commit`, "POST", {
      mutation_id: crypto.randomUUID(), base_version: initial.version,
      expected_document_revision: initial.document_revision, body, document_format: 1,
    })).status).toBe(200);
    const baseline = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    await page.goto(`/${slug}/documents/${doc.id}`);
    const block = page.locator(".code-block-wrapper:visible");
    const code = block.locator(":scope > pre code");
    const preview = block.locator(".mermaid-diagram-preview");
    await expect(preview.locator("iframe")).toBeVisible({ timeout: 30000 });
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await code.click();
    const replace = async (value: string) => {
      await expect(page.locator('[data-document-body] [contenteditable="true"]').first()).toBeFocused();
      await code.selectText();
      await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe(source);
      await page.evaluate((text) => navigator.clipboard.writeText(text), value);
      await page.keyboard.press("ControlOrMeta+v");
      await expect(code).toHaveText(value);
    };
    await context.setOffline(true);
    const oversized = "flowchart LR\n" + Array.from({ length: 1001 }, (_, i) => `n${i}`).join("\n");
    await replace(oversized);
    await expect(preview).toContainText("exceeds 1,000 elements");
    expect(await code.textContent()).toBe(oversized);
    await expect(preview.locator("iframe")).toHaveCount(0);
    const draft = await page.evaluate((blockId) => Object.entries(localStorage)
      .filter(([key]) => key.startsWith("document-draft:1:"))
      .map(([, value]) => JSON.parse(value).body as string)
      .find((value) => value.includes(blockId)), id);
    expect(draft).toContain(oversized);
    await preview.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath("mermaid-capacity-source-retained.png") });
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.getByRole("alert").filter({ hasText: "exceeds 1,000 elements" })).toBeVisible();
    const rejected = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    expect(rejected.body).toBe(baseline.body);
    expect(rejected.version).toBe(baseline.version);
    await context.setOffline(true);
    await page.keyboard.press("ControlOrMeta+z");
    await expect(code).toHaveText(source);
    await code.click();
    await replace(`${source}\nB --> C`);
    await expect(preview.locator("iframe")).toBeVisible();
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 15000 });
    const repaired = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    expect(repaired.body).toContain(`${source}\nB --> C`);
    expect(repaired.body).not.toContain("n1000");
    expect(repaired.version).toBeGreaterThan(baseline.version);
  } finally {
    try { if (!page.isClosed()) await context.setOffline(false); }
    finally { await api.cleanup(); }
  }
});
