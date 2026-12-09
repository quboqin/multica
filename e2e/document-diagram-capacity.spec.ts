import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1600, height: 1100 } });
test("retains a complete over-limit native diagram and saves after removing a node", async ({ page, context }) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Diagram capacity", { kind: "doc", description: "Capacity" });
    const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    const id = crypto.randomUUID();
    const nodes = Array.from({ length: 1000 }, (_, index) => ({ id: `n${index}`, type: "rectangle", label: `Node ${index}`, position: { x: index % 40 * 200, y: Math.floor(index / 40) * 100 }, width: 150, height: 70 }));
    const body = `<!-- multica-document:1 -->\n\n<!-- multica:block ${id} -->\n\`\`\`multica-diagram\n${JSON.stringify({ schemaVersion: 1, id, kind: "flowchart", nodes, edges: [] })}\n\`\`\`\n`;
    expect((await api.cortexRequest(`/api/documents/${doc.id}/content/commit`, "POST", { mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision, body, document_format: 1 })).status).toBe(200);
    await page.goto(`/${slug}/documents/${doc.id}`);
    const canvas = page.locator('[data-native-diagram="flowchart"]:visible');
    await expect(canvas).toBeVisible({ timeout: 30000 });
    await context.setOffline(true);
    await canvas.getByRole("button", { name: "Rectangle", exact: true }).click();
    await expect(canvas.getByRole("alert")).toContainText("1,000");
    const draftBody = await page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith("document-draft:1:")).map(([, value]) => JSON.parse(value).body).find((value: string) => value.includes('"kind":"flowchart"')));
    expect(draftBody).toBeTruthy();
    expect(draftBody.match(/"type"\s*:\s*"rectangle"/g)).toHaveLength(1001);
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.getByText(/the limit is 1000/)).toBeVisible();
    expect((await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body).toBe(body);
    await canvas.scrollIntoViewIfNeeded();
    await page.screenshot({ path: ".artifacts/MAGI-77/diagram-capacity/native-over-limit.png", fullPage: true });
    await canvas.locator('.react-flow__node[data-id="n500"]').click();
    await canvas.getByRole("button", { name: "Delete selected", exact: true }).click();
    await expect(canvas.getByRole("alert")).toHaveCount(0);
    await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 15000 });
    expect((await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body.match(/"type"\s*:\s*"rectangle"/g)).toHaveLength(1000);
  } finally { try { if (!page.isClosed()) await context.setOffline(false); } finally { await api.cleanup(); } }
});
