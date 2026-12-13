import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";
import { TestApiClient } from "./fixtures";
import { createMixedExportFixture } from "./document-export-fixture";
import { documentBlocks, parseDocumentSource } from "../packages/core/documents/source";
import { textSelectionAnchor, type DocumentAnchor } from "../packages/core/documents/anchors";
import { ensureDocumentHeadingIds } from "../packages/core/documents/headings";

test.use({ viewport: { width: 1600, height: 1100 }, actionTimeout: 20000, screenshot: "only-on-failure", trace: "retain-on-failure" });

test("a viewer locates all anchor types in folded nested columns without modifying source", async ({ page, browser }) => {
  test.setTimeout(240000);
  test.skip(!process.env.PLANTUML_URL, "Requires the private PlantUML renderer");
  const api = await createTestApi();
  const reader = new TestApiClient();
  const context = await browser.newContext({ viewport: { width: 1600, height: 1100 } });
  try {
    const slug = await loginAsDefault(page);
    const identity = await reader.login(`anchor-viewer-${crypto.randomUUID()}@multica.ai`, "Anchor viewer");
    const { doc, body } = await createMixedExportFixture(api);
    const commit = async (source: string) => {
      const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
      const response = await api.cortexRequest(`/api/documents/${doc.id}/content/commit`, "POST", {
        mutation_id: crypto.randomUUID(), base_version: base.version,
        expected_document_revision: base.document_revision, document_format: 1, body: source,
      });
      expect(response.status).toBe(200);
      return response.body;
    };
    const saved = await commit(ensureDocumentHeadingIds(body));
    const parsed = parseDocumentSource(saved.body);
    const blocks = documentBlocks(parsed);
    const blockFor = (kind: string) => {
      const block = blocks.find((candidate) => candidate.kind === kind || candidate.data?.kind === kind);
      if (!block) throw new Error(`Missing fixture block: ${kind}`);
      return block;
    };
    const textBlock = blocks.find((block) => block.content.includes("终点 End"))!;
    const text = textSelectionAnchor(parsed, saved.version, textBlock.id, "终点 End");
    expect(text).not.toBeNull();
    const imageBlock = blocks.find((block) => block.kind === "markdown" && block.content.includes("![one]"))!;
    const attachment = imageBlock.content.match(/\/api\/attachments\/([a-f0-9-]+)\/download/)![1]!;
    const sheet = blockFor("multica-sheet");
    const anchors: DocumentAnchor[] = [
      text!,
      { kind: "image", block_id: imageBlock.id, base_version: saved.version, quote: "Readonly image", target: { attachment_id: attachment } },
      { kind: "cell", block_id: sheet.id, base_version: saved.version, quote: "Readonly cell", target: { sheet_id: sheet.id, row_id: "r", column_id: "a" } },
      ...["flowchart", "uml", "excalidraw", "mermaid", "plantuml"].map((kind): DocumentAnchor => ({
        kind: "diagram", block_id: blockFor(kind).id, base_version: saved.version,
        quote: `Readonly ${kind}`, target: ["flowchart", "uml"].includes(kind)
          ? { element_id: "a" } : kind === "excalidraw" ? { element_id: "label" } : {},
      })),
    ];
    for (const anchor of anchors) {
      const response = await api.cortexRequest(`/api/issues/${doc.id}/comments`, "POST", {
        content: `Review ${anchor.quote}`, document_anchor: anchor,
      });
      expect(response.status).toBe(201);
      expect(response.body.document_anchor.location.valid).toBe(true);
    }
    await api.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
    reader.setWorkspaceId(doc.workspace_id);
    reader.setWorkspaceSlug(slug);
    await reader.markUserOnboarded();
    const access = await api.cortexRequest(`/api/documents/${doc.id}/access`, "PUT", {
      scope: "private", scope_role: "view", expected_revision: 1,
      collaborators: [{ user_id: identity.user.id, role: "view" }],
    });
    expect(access.status, JSON.stringify(access.body)).toBe(200);
    await context.addInitScript((token) => {
      if (window.top !== window) return;
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, reader.getToken());
    const viewer = await context.newPage();
    const errors: string[] = [];
    viewer.on("pageerror", (error) => errors.push(error.message));
    await viewer.goto(`/${slug}/documents/${doc.id}`);
    const owner = viewer.locator(`[data-document-owner="${doc.id}"]`);
    await expect(owner.locator('[data-native-sheet] [role="gridcell"]').first()).toHaveText("20.0%", { timeout: 60000 });
    await expect(owner.locator("[data-native-excalidraw] canvas").first()).toBeVisible();
    await expect(owner.getByRole("img", { name: "PlantUML", exact: true })).toBeVisible();
    await expect(owner.locator(".mermaid-diagram-scroll iframe")).toBeVisible();
    await expect(owner.locator('[contenteditable="true"]')).toHaveCount(0);
    for (const anchor of anchors) {
      await viewer.getByRole("button", { name: "More actions", exact: true }).click();
      await viewer.getByRole("menuitem", { name: "Collapse all sections", exact: true }).click();
      const badge = viewer.locator(`[data-document-comment-anchor="${anchor.kind}"]`).filter({ hasText: anchor.quote });
      const locate = badge.getByRole("button", { name: "Locate source", exact: true });
      await expect(locate).toBeEnabled();
      await locate.click();
      const target = owner.locator(`[data-document-block-id="${anchor.block_id}"]`);
      await expect(target).toBeInViewport();
      await expect(badge.getByRole("status")).toHaveCount(0);
      if (anchor.kind === "text") await expect.poll(() => viewer.evaluate(() => window.getSelection()?.toString())).toBe(anchor.quote);
      if (anchor.kind === "cell") {
        const cell = target.locator('[data-document-row="r"][data-document-column="a"]');
        await expect(cell).toHaveText("20.0%");
        await expect(cell).toBeInViewport();
      }
      if (anchor.kind === "image") await expect(target.locator(`[data-document-attachment="${attachment}"]`)).toBeInViewport();
      if (anchor.kind === "diagram" && anchor.target.element_id === "a") await expect(target.locator('.react-flow__node[data-id="a"]')).toBeInViewport();
      if (anchor.kind === "diagram" && anchor.target.element_id === "label") await expect(target.locator("[data-native-excalidraw]")).toHaveAttribute("data-excalidraw-selected", "label");
    }
    const after = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    expect(after.body).toBe(saved.body);
    expect(after.version).toBe(saved.version);
    await viewer.screenshot({ path: test.info().outputPath("document-readonly-anchors.png"), fullPage: true });
    await commit("<!-- multica-document:1 -->\n");
    await viewer.reload();
    const badges = viewer.locator("[data-document-comment-anchor]");
    await expect(badges).toHaveCount(anchors.length);
    for (const badge of await badges.all()) await expect(badge.getByRole("button", { name: "Locate source" })).toBeDisabled();
    await commit(saved.body);
    await viewer.reload();
    await expect(badges).toHaveCount(anchors.length);
    for (const badge of await badges.all()) await expect(badge.getByRole("button", { name: "Locate source" })).toBeEnabled();

    const revoked = await api.cortexRequest(`/api/documents/${doc.id}/access`, "PUT", {
      scope: "private", scope_role: "view", expected_revision: access.body.revision, collaborators: [],
    });
    expect(revoked.status).toBe(200);
    expect((await reader.cortexRequest(`/api/documents/${doc.id}/content`)).status).toBe(404);
    await expect(viewer.getByText("This document is unavailable or you no longer have access.", { exact: true })).toBeVisible();
    await expect(badges).toHaveCount(0);
    await expect(owner).toHaveCount(0);
    await viewer.screenshot({ path: test.info().outputPath("reader-revoked.png"), fullPage: true });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    await reader.cleanup();
    await api.cleanup();
  }
});

test("a denied content refresh hides the saved body until the reader can fetch it again", async ({ page, browser }) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  const reader = new TestApiClient();
  const context = await browser.newContext({ viewport: { width: 1600, height: 1100 } });
  try {
    const slug = await loginAsDefault(page);
    const identity = await reader.login(`snapshot-viewer-${crypto.randomUUID()}@multica.ai`, "Snapshot reader");
    const text = "Content available to the reader";
    const doc = await api.createIssue("Saved reading snapshot", { kind: "doc", description: text });
    await api.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
    reader.setWorkspaceId(doc.workspace_id);
    reader.setWorkspaceSlug(slug);
    await reader.markUserOnboarded();
    const access = await api.cortexRequest(`/api/documents/${doc.id}/access`, "PUT", {
      scope: "private", scope_role: "view", expected_revision: 1,
      collaborators: [{ user_id: identity.user.id, role: "view" }],
    });
    expect(access.status).toBe(200);
    await context.addInitScript((token) => {
      if (window.top !== window) return;
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, reader.getToken());
    const viewer = await context.newPage();
    const errors: string[] = [];
    viewer.on("pageerror", error => errors.push(error.message));
    const path = `/api/documents/${doc.id}/content`;
    const before = await reader.cortexRequest(path);
    expect(before.status).toBe(200);
    await viewer.goto(`/${slug}/documents/${doc.id}`);
    const body = viewer.locator("[data-document-body]");
    await expect(body).toContainText(text, { timeout: 60000 });
    // Isolate the content observer while the page and sharing queries still succeed.
    const response = (status: number) => viewer.waitForResponse(r =>
      new URL(r.url()).pathname === path && r.request().method() === "GET" && r.status() === status);
    await viewer.route(`**${path}`, route => route.request().method() === "GET"
      ? route.fulfill({ status: 403, json: { error: "Read denied" } })
      : route.continue());
    await response(403);
    const unavailable = viewer.getByText("This document is unavailable or you no longer have access.", { exact: true });
    await expect(unavailable).toBeVisible();
    await expect(viewer.getByText(text, { exact: true })).toHaveCount(0);
    await expect(viewer.getByText(doc.title, { exact: true }).first()).toBeVisible();
    await viewer.screenshot({ path: test.info().outputPath("reader-denied.png"), fullPage: true });
    await viewer.unroute(`**${path}`);
    await response(200);
    await expect(unavailable).toHaveCount(0);
    await expect(body).toContainText(text);
    const after = await reader.cortexRequest(path);
    expect(after.status).toBe(200);
    expect(after.body).toMatchObject({ body: text, version: before.body.version, document_revision: before.body.document_revision });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    await reader.cleanup();
    await api.cleanup();
  }
});
