import { expect, test } from "./fixtures";
import { TestApiClient } from "../fixtures";
import { documentBlock, documentFence, documentSourceHeader } from "../../packages/core/documents/source";
import { addDiagramEdge, addDiagramNode, createDiagram, readDiagram, updateDiagramEdge, updateDiagramNode } from "../../packages/core/documents/diagram";

test("a reader inspects complete narrow UML labels and class details by pointer and keyboard without saving", async ({ desktop }, info) => {
  test.setTimeout(120000);
  const { page, api } = desktop;
  const reader = new TestApiClient();
  try {
    const label = "完整窄节点标签 Complete class label with several words\nand a second line beyond the authored node";
    const fields = ["+ completeFirstField: string", "+ 第二个完整字段: number"];
    const methods = ["+ completeMethod(argument: string): void"];
    let raw = addDiagramNode(createDiagram("uml"), "class", label);
    const nodeId = readDiagram(raw).nodes[0]!.id;
    raw = updateDiagramNode(raw, nodeId, { width: 100, height: 70, fields, methods });
    raw = addDiagramEdge(raw, nodeId, nodeId, "inheritance");
    const edgeId = readDiagram(raw).edges[0]!.id;
    const edgeLabel = "Complete relationship label\n第二行连线标签";
    raw = updateDiagramEdge(raw, edgeId, { label: edgeLabel });
    const body = documentSourceHeader + "\n\n" + documentBlock(readDiagram(raw).id, documentFence("multica-diagram", raw));
    const doc = await api.createIssue("Read complete narrow diagrams", { kind: "doc", description: "" });
    const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    const saved = await api.cortexRequest(`/api/documents/${doc.id}/content/commit`, "POST", {
      mutation_id: crypto.randomUUID(), base_version: base.version,
      expected_document_revision: base.document_revision, document_format: 1, body,
    });
    expect(saved.status).toBe(200);
    const identity = await reader.login(`diagram-reader-${crypto.randomUUID()}@multica.ai`, "Diagram reader");
    await api.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
    const workspace = (await api.getWorkspaces()).find((row: { id: string }) => row.id === doc.workspace_id)!;
    reader.setWorkspaceId(doc.workspace_id);
    reader.setWorkspaceSlug(workspace.slug);
    await reader.markUserOnboarded();
    const access = await api.cortexRequest(`/api/documents/${doc.id}/access`, "PUT", {
      scope: "private", scope_role: "view", expected_revision: 1,
      collaborators: [{ user_id: identity.user.id, role: "view" }],
    });
    expect(access.status).toBe(200);
    await page.evaluate((token) => {
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, reader.getToken());
    const writes: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith(`/documents/${doc.id}/content/commit`)) writes.push(request.url());
    });
    await page.reload();
    await expect(page.getByRole("button", { name: "New Issue", exact: true }).first()).toBeVisible();
    await desktop.openDocument(doc.id);
    const canvas = page.locator('[data-native-diagram="uml"]');
    const node = canvas.locator(`.react-flow__node[data-id="${nodeId}"]`);
    await expect(node).toBeVisible({ timeout: 60000 });
    const authoredPosition = await node.getAttribute("style");
    await node.focus();
    await node.press("ArrowRight");
    await expect(node).toHaveAttribute("style", authoredPosition!);
    await node.click();
    for (const [name, value] of [["Label", label], ["Fields", fields.join("\n")], ["Methods", methods.join("\n")]]) {
      const field = canvas.getByRole("textbox", { name, exact: true });
      await expect(field).toHaveValue(value!);
      await expect(field).toHaveAttribute("readonly", "");
    }
    await canvas.getByRole("textbox", { name: "Methods", exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath("readonly-class-details.png") });
    const edge = canvas.locator(`.react-flow__edge[data-id="${edgeId}"]`);
    await edge.focus();
    await edge.press("Enter");
    const complete = canvas.getByRole("textbox", { name: "Label", exact: true });
    await expect(complete).toHaveValue(edgeLabel);
    await expect(canvas.getByText("Relationship: Inheritance", { exact: true })).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Delete selected" })).toHaveCount(0);
    await expect(canvas.locator(".react-flow__resize-control")).toHaveCount(0);
    await complete.scrollIntoViewIfNeeded();
    await expect(complete).toBeInViewport();
    await page.screenshot({ path: info.outputPath("readonly-edge-details.png") });
    const current = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    expect(current.body).toBe(saved.body.body);
    expect(current.version).toBe(saved.body.version);
    expect(writes).toEqual([]);
  } finally {
    await reader.cleanup();
  }
});

test("a narrow desktop document keeps its parent menu and switches an image anchor to a cell", async ({ desktop }, info) => {
  const { page, app, api } = desktop;
  const parent = await api.createIssue("Desktop parent", { kind: "doc" });
  const doc = await api.createIssue("Desktop cell review", { kind: "doc", parent_issue_id: parent.id });
  const image = await api.uploadOfficeAttachment(doc.id, "anchor.png", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAAH0lEQVR4nGP47+BAFcQwatCoQaMGjRo0atCoQQNvEAAugV3uHENqYgAAAABJRU5ErkJggg==", "base64"));
  const imageID = crypto.randomUUID(), sheetID = crypto.randomUUID();
  const sheet = { schemaVersion: 1, id: sheetID, rows: ["row"], columns: ["column"], cells: { "row:column": { type: "text", value: "Review cell" } } };
  const body = documentSourceHeader + "\n\n" +
    documentBlock(imageID, `![Review image](/api/attachments/${image.id}/download)`) +
    documentBlock(sheetID, documentFence("multica-sheet", JSON.stringify(sheet)));
  const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
  expect((await api.cortexRequest(`/api/documents/${doc.id}/content/commit`, "POST", {
    body, document_format: 1, mutation_id: crypto.randomUUID(),
    base_version: base.version, expected_document_revision: base.document_revision,
  })).status).toBe(200);
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1000, 760));
  await desktop.openDocument(doc.id);
  const path = page.getByRole("navigation", { name: "Document path" });
  await path.getByRole("button", { name: "Show parent documents" }).click();
  await expect(page.getByRole("menuitem", { name: parent.title, exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("desktop-parent-menu.png") });
  await page.keyboard.press("Escape");
  await page.locator(`[data-document-block-id="${imageID}"] [data-document-attachment]`).click();
  await page.keyboard.press("Escape");
  const cell = page.locator(`[data-document-block-id="${sheetID}"] [role="gridcell"]`);
  await cell.click();
  await page.getByRole("button", { name: "Comment on selection", exact: true }).click();
  await expect(page.locator('[data-document-anchor-draft="cell"]')).toBeVisible();
  await expect(page.locator('[data-document-anchor-draft="image"]')).toHaveCount(0);
  const shell = page.getByTestId("comment-composer-shell");
  if (await shell.isVisible()) await shell.click();
  const composer = page.locator('[data-mc="comment-composer"] .ProseMirror');
  await composer.fill("Review actual cell");
  await composer.press("ControlOrMeta+Enter");
  const badge = page.locator('[data-document-comment-anchor="cell"]');
  await expect(badge).toHaveCount(1);
  const comments = (await api.cortexRequest(`/api/issues/${doc.id}/comments`)).body;
  expect(comments.find((comment: { content: string }) => comment.content === "Review actual cell").document_anchor.target).toEqual({
    sheet_id: sheetID, row_id: "row", column_id: "column",
  });
  await badge.scrollIntoViewIfNeeded();
  await expect(badge).toBeInViewport();
  await page.screenshot({ path: info.outputPath("desktop-cell-anchor.png") });
});

test("a document deleted by another client becomes unavailable in desktop", async ({ desktop }) => {
  const { page, api } = desktop;
  const doc = await api.createIssue("Deleted desktop document", { kind: "doc", description: "Saved content" });
  await desktop.openDocument(doc.id);
  await api.deleteIssue(doc.id);
  await expect(page.getByRole("alert")).toHaveText("This document is unavailable or you no longer have access.");
  await expect(page.locator(`[data-document-owner="${doc.id}"]`)).toHaveCount(0);
  expect((await api.cortexRequest(`/api/documents/${doc.id}/content`)).status).toBe(404);
});

test("confirming desktop document deletion returns to the document list", async ({ desktop }) => {
  const { page, api } = desktop;
  const doc = await api.createIssue("Confirmed desktop deletion", { kind: "doc", description: "Saved content" });
  await desktop.openDocument(doc.id);
  await page.getByRole("button", { name: "More actions", exact: true }).first().click();
  await page.getByRole("menuitem", { name: "Delete document", exact: true }).click();
  const dialog = page.getByRole("alertdialog");
  await expect(dialog).toBeVisible();
  expect((await api.cortexRequest(`/api/documents/${doc.id}/content`)).status).toBe(200);
  const deleted = page.waitForResponse(response => response.request().method() === "DELETE" && response.url().endsWith(`/api/issues/${doc.id}`));
  await dialog.getByRole("button", { name: "Delete", exact: true }).click();
  expect((await deleted).status()).toBe(204);
  await expect(page.getByRole("heading", { name: "Select or create a document", exact: true })).toBeVisible();
  await expect(page.locator(`[data-document-owner="${doc.id}"]`)).toHaveCount(0);
});
