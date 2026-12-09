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

test("retains an over-limit whiteboard offline and saves only after trimming the live scene", async ({ page, context }) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Whiteboard capacity", { kind: "doc", description: "Capacity" });
    const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    const id = crypto.randomUUID();
    const elements = Array.from({ length: 1000 }, (_, index) => ({
      id: `shape${index}`, type: "rectangle", x: index % 40 * 20, y: Math.floor(index / 40) * 15,
      width: 12, height: 8, angle: 0, strokeColor: "#1b1b1f", backgroundColor: "transparent",
      fillStyle: "solid", strokeWidth: 1, strokeStyle: "solid", roughness: 0, opacity: 100,
      groupIds: [], frameId: null, roundness: null, seed: index + 1, version: 1, versionNonce: index + 1,
      isDeleted: false, boundElements: null, updated: 1, link: null, locked: false,
    }));
    const body = `<!-- multica-document:1 -->\n\n<!-- multica:block ${id} -->\n\`\`\`multica-diagram\n${JSON.stringify({ schemaVersion: 1, id, kind: "excalidraw", elements, files: {}, appState: { viewBackgroundColor: "#ffffff" } })}\n\`\`\`\n`;
    expect((await api.cortexRequest(`/api/documents/${doc.id}/content/commit`, "POST", { mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision, body, document_format: 1 })).status).toBe(200);
    const decode = (value: string) => JSON.parse(value.split("```multica-diagram\n")[1]!.split("\n```")[0]!).elements as { id: string; isDeleted?: boolean }[];
    await page.goto(`/${slug}/documents/${doc.id}`);
    const canvas = page.getByRole("region", { name: "Whiteboard", exact: true });
    await expect(canvas.locator("canvas").first()).toBeVisible({ timeout: 30000 });
    await context.setOffline(true);
    await canvas.getByRole("radio", { name: "Rectangle", exact: true }).locator("..").click();
    const bounds = await canvas.locator("canvas").first().boundingBox();
    expect(bounds).not.toBeNull();
    await page.mouse.move(bounds!.x + 400, bounds!.y + 240);
    await page.mouse.down();
    await page.mouse.move(bounds!.x + 460, bounds!.y + 290, { steps: 5 });
    await page.mouse.up();
    await expect(canvas.getByRole("alert")).toContainText("1,000");
    const draftBody = await page.evaluate((blockId) => Object.entries(localStorage)
      .filter(([key]) => key.startsWith("document-draft:1:"))
      .map(([, value]) => JSON.parse(value).body)
      .find((value: string) => value.includes(blockId)), id);
    const live = decode(draftBody).filter((element) => !element.isDeleted);
    expect(live).toHaveLength(1001);
    expect(live.map((element) => element.id)).toEqual(expect.arrayContaining(elements.map((element) => element.id)));
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.getByText(/the limit is 1000/)).toBeVisible();
    expect((await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body).toBe(body);
    await page.screenshot({ path: test.info().outputPath("whiteboard-over-limit.png") });
    await page.keyboard.press("Delete");
    await expect(canvas.getByRole("alert")).toHaveCount(0);
    await expect(page.getByText("Saved", { exact: true })).toBeVisible({ timeout: 15000 });
    const saved = decode((await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body);
    expect(saved.filter((element) => !element.isDeleted)).toHaveLength(1000);
  } finally { try { if (!page.isClosed()) await context.setOffline(false); } finally { await api.cleanup(); } }
});
