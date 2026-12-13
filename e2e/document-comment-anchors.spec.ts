import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1600, height: 1100 }, actionTimeout: 15000 });
test("creates four anchored root comments, inherits replies, and disables deleted targets", async ({ page }) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Document anchor review", { kind: "doc", description: "Initial" });
    const image = await api.uploadOfficeAttachment(doc.id, "anchor.png", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAAH0lEQVR4nGP47+BAFcQwatCoQaMGjRo0atCoQQNvEAAugV3uHENqYgAAAABJRU5ErkJggg==", "base64"));
    const textID = crypto.randomUUID(), imageID = crypto.randomUUID(), sheetID = crypto.randomUUID(), diagramID = crypto.randomUUID();
    const block = (id: string, value: string) => `<!-- multica:block ${id} -->\n${value}\n\n`;
    const diagram = { schemaVersion: 1, id: diagramID, kind: "flowchart", nodes: [{ id: "start", type: "rectangle", label: "Review node", position: { x: 20, y: 20 }, width: 180, height: 100 }], edges: [] };
    const sheet = { schemaVersion: 1, id: sheetID, rows: ["row"], columns: ["col"], cells: { "row:col": { type: "text", value: "Review cell" } } };
    const textBlock = block(textID, "A unique **review phrase** ends here.");
    const body = "<!-- multica-document:1 -->\n\n" + textBlock + block(imageID, `![Review image](/api/attachments/${image.id}/download)`) + block(sheetID, "```multica-sheet\n" + JSON.stringify(sheet) + "\n```") + block(diagramID, "```multica-diagram\n" + JSON.stringify(diagram) + "\n```");
    const commit = async (body: string) => {
      const current = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
      const result = await api.cortexRequest(`/api/documents/${doc.id}/content/commit`, "POST", { body, document_format: 1, mutation_id: crypto.randomUUID(), base_version: current.version, expected_document_revision: current.document_revision });
      expect(result.status).toBe(200);
    };
    await commit(body);
    await page.goto(`/${slug}/documents/${doc.id}`);
    const text = page.locator(`[data-document-block-id="${textID}"] strong`);
    await expect(text).toBeVisible({ timeout: 30000 });
    await text.evaluate((el) => { const range = document.createRange(); range.selectNodeContents(el); window.getSelection()?.removeAllRanges(); window.getSelection()?.addRange(range); el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true })); });
    const send = async (kind: string) => {
      await page.getByRole("button", { name: "Comment on selection", exact: true }).click();
      await expect(page.locator(`[data-document-anchor-draft="${kind}"]`)).toBeVisible();
      const shell = page.getByTestId("comment-composer-shell");
      if (await shell.isVisible()) await shell.click();
      const composer = page.locator('[data-mc="comment-composer"] .ProseMirror');
      await composer.fill(`Review ${kind} target`);
      await composer.press("ControlOrMeta+Enter");
      await expect(page.locator(`[data-document-comment-anchor="${kind}"]`)).toHaveCount(1);
      await expect(page.locator("[data-document-anchor-draft]")).toHaveCount(0);
    };
    await send("text");
    await page.locator(`[data-document-block-id="${imageID}"] [data-document-attachment]`).click();
    await page.keyboard.press("Escape");
    await send("image");
    await page.locator(`[data-document-block-id="${sheetID}"] [role="gridcell"]`).click();
    await send("cell");
    await page.locator(`[data-document-block-id="${diagramID}"] .react-flow__node`).click();
    await send("diagram");
    const comments = (await api.cortexRequest(`/api/issues/${doc.id}/comments`)).body;
    const root = comments.find((c: { document_anchor?: { kind: string } }) => c.document_anchor?.kind === "text");
    expect(root.document_anchor.location.valid).toBe(true);
    const reply = await api.cortexRequest(`/api/issues/${doc.id}/comments`, "POST", { content: "Inherited reply", parent_id: root.id });
    expect(reply.status).toBe(201);
    expect(reply.body.document_anchor).toBeUndefined();
    expect((await api.cortexRequest(`/api/issues/${doc.id}/comments`, "POST", { content: "Cannot retarget a reply", parent_id: root.id, document_anchor: root.document_anchor })).status).toBe(400);
    await page.screenshot({ path: test.info().outputPath("document-anchors.png"), fullPage: true });
    await commit(body.replace(textBlock, ""));
    await page.reload();
    await expect(page.locator('[data-document-comment-anchor="text"]').getByRole("button", { name: "Locate source" })).toBeDisabled();
    await expect(page.getByText("Inherited reply", { exact: true })).toBeVisible();
    await commit(body);
    await page.reload();
    const locate = page.locator('[data-document-comment-anchor="text"]').getByRole("button", { name: "Locate source" });
    await expect(locate).toBeEnabled();
    await locate.click();
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe("review phrase");
    expect(errors).toEqual([]);
  } finally { await api.cleanup(); }
});

test("locates a stable cell outside the virtual viewport after row insertion and disables it after deletion", async ({ page }) => {
  test.setTimeout(150000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Virtual review target", { kind: "doc" });
    const id = crypto.randomUUID();
    const columns = Array.from({ length: 100 }, (_, i) => `c${i}`);
    const originalRows = Array.from({ length: 100 }, (_, i) => `r${i}`);
    const commit = async (rows: string[]) => {
      const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
      const sheet = { schemaVersion: 1, id, rows, columns, cells: rows.includes("r99") ? { "r99:c99": { type: "text", value: "Stable review target" } } : {} };
      const body = `<!-- multica-document:1 -->\n\n<!-- multica:block ${id} -->\n\`\`\`multica-sheet\n${JSON.stringify(sheet)}\n\`\`\`\n`;
      const response = await api.cortexRequest(`/api/documents/${doc.id}/content/commit`, "POST", { mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision, document_format: 1, body });
      expect(response.status).toBe(200);
      return response.body;
    };
    const saved = await commit(originalRows);
    expect((await api.cortexRequest(`/api/issues/${doc.id}/comments`, "POST", { content: "Review last cell", document_anchor: { kind: "cell", block_id: id, base_version: saved.version, quote: "CV100", target: { sheet_id: id, row_id: "r99", column_id: "c99" } } })).status).toBe(201);
    await commit(["inserted", ...originalRows]);
    await page.goto(`/${slug}/documents/${doc.id}`);
    const sheet = page.locator("[data-native-sheet]");
    await expect(sheet.getByRole("grid")).toBeVisible();
    const target = sheet.locator('[data-document-row="r99"][data-document-column="c99"]');
    await expect(target).toHaveCount(0);
    await page.locator('[data-document-comment-anchor="cell"]').getByRole("button", { name: "Locate source" }).click();
    await expect(target).toHaveText("Stable review target");
    await expect(target).toHaveAttribute("data-cell-address", "CV101");
    await commit(originalRows.filter((row) => row !== "r99"));
    await page.reload();
    await expect(page.locator('[data-document-comment-anchor="cell"]').getByRole("button", { name: "Locate source" })).toBeDisabled();
    await expect(page.getByText("Review last cell", { exact: true })).toBeVisible();
  } finally { await api.cleanup(); }
});

test("anchors the selected repeated phrase at the acknowledged edit version", async ({ page }) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  let accepted = () => {};
  const committed = new Promise<void>(resolve => { accepted = resolve; });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Repeated phrase review", { kind: "doc", description: "Initial" });
    const id = crypto.randomUUID();
    const url = `/api/documents/${doc.id}/content`;
    const base = (await api.cortexRequest(url)).body;
    const seed = await api.cortexRequest(`${url}/commit`, "POST", {
      mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
      document_format: 1, body: `<!-- multica-document:1 -->\n\n<!-- multica:block ${id} -->\n😀 first same last **same** end\n`,
    });
    expect(seed.status).toBe(200);
    const initial = (await api.cortexRequest(url)).body;
    await page.goto(`/${slug}/documents/${doc.id}`);
    const paragraph = page.locator(`[data-document-body] .tiptap [data-document-block-id="${id}"] p`).first();
    await expect(paragraph).toHaveText("😀 first same last same end");
    await page.route(`**${url}/commit`, async route => {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      accepted();
      await gate;
      await route.fulfill({ response });
    }, { times: 1 });
    await paragraph.click();
    await page.keyboard.press("Home");
    await page.keyboard.insertText("新增 ");
    await committed;
    const saved = (await api.cortexRequest(url)).body;
    expect(saved.version).toBe(initial.version + 1);
    expect(saved.body).toContain("新增 😀 first same last **same** end");
    const phrase = paragraph.locator("strong");
    await phrase.evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      el.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }));
    });
    const add = page.getByRole("button", { name: "Comment on selection", exact: true });
    await add.click();
    await expect(add).toBeDisabled();
    const draft = page.locator('[data-document-anchor-draft="text"]');
    await expect(draft).toHaveCount(0);
    release();
    await expect(draft).toBeVisible();
    const shell = page.getByTestId("comment-composer-shell");
    if (await shell.isVisible()) await shell.click();
    const composer = page.locator('[data-mc="comment-composer"] .ProseMirror');
    await composer.fill("Review second occurrence");
    await composer.press("ControlOrMeta+Enter");
    await expect(draft).toHaveCount(0);
    const comments = (await api.cortexRequest(`/api/issues/${doc.id}/comments`)).body;
    expect(comments).toHaveLength(1);
    const prefix = "新增 😀 first same last ";
    expect(comments[0].document_anchor).toMatchObject({
      kind: "text", block_id: id, base_version: saved.version, quote: "same",
      target: { start: prefix.length, end: prefix.length + 4, prefix, suffix: " end" },
      location: { valid: true, start: prefix.length, end: prefix.length + 4 },
    });
    await page.reload();
    await page.locator('[data-document-comment-anchor="text"]').getByRole("button", { name: "Locate source" }).click();
    await expect.poll(() => phrase.evaluate(el => {
      const selection = window.getSelection();
      return selection?.toString() === "same" && el.contains(selection.anchorNode) && el.contains(selection.focusNode);
    })).toBe(true);
    const after = (await api.cortexRequest(url)).body;
    expect(after.body).toBe(saved.body);
    expect(after.version).toBe(saved.version);
    expect(after.document_revision).toBe(saved.document_revision);
    expect(errors).toEqual([]);
  } finally {
    release();
    await api.cleanup();
  }
});
