import { expect, test, type Response } from "@playwright/test";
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
    const threads = new Map<string, DocumentAnchor>();
    for (const anchor of anchors) {
      const response = await api.cortexRequest(`/api/issues/${doc.id}/comments`, "POST", {
        content: `Review ${anchor.quote}`, document_anchor: anchor,
      });
      expect(response.status).toBe(201);
      expect(response.body.document_anchor.location.valid).toBe(true);
      expect(response.body.id).toBeTruthy();
      threads.set(response.body.id, anchor);
    }
    expect(threads.size).toBe(8);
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
    // The timeline mounts only the visible threads. Follow the navigation
    // for each original comment even when other comments have the same kind.
    const visitThreads = async (available: boolean) => {
      await viewer.getByRole("tab", { name: /^Comments/ }).click();
      await viewer.getByRole("button", { name: "Go to discussion", exact: true }).click();
      for (const [id, anchor] of threads) {
        if (available) {
          await viewer.getByRole("button", { name: "More actions", exact: true }).click();
          await viewer.getByRole("menuitem", { name: "Collapse all sections", exact: true }).click();
        }
        await viewer.getByRole("button", { name: "Review " + anchor.quote, exact: true })
          .and(viewer.locator(`[data-item-id="${id}"]`)).click();
        const thread = viewer.locator(`[id="comment-${id}"]`);
        await expect(thread).toContainText("Review " + anchor.quote);
        const badge = thread.locator(`[data-document-comment-anchor="${anchor.kind}"]`).filter({ hasText: anchor.quote });
        const locate = badge.getByRole("button", { name: "Locate source", exact: true });
        if (!available) {
          await expect(locate).toBeDisabled();
          await expect(owner.locator(`[data-document-block-id="${anchor.block_id}"]`)).toHaveCount(0);
          continue;
        }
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
    };
    await visitThreads(true);
    const after = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    expect(after.body).toBe(saved.body);
    expect(after.version).toBe(saved.version);
    await viewer.screenshot({ path: test.info().outputPath("document-readonly-anchors.png"), fullPage: true });
    await commit("<!-- multica-document:1 -->\n");
    await viewer.reload();
    await visitThreads(false);
    const recovered = await commit(saved.body);
    await viewer.reload();
    await expect(owner.getByRole("img", { name: "PlantUML", exact: true })).toBeVisible({ timeout: 60000 });
    await expect(owner.locator("[data-native-excalidraw] canvas").first()).toBeVisible();
    await visitThreads(true);
    expect((await api.cortexRequest(`/api/documents/${doc.id}/content`)).body)
      .toMatchObject({ body: saved.body, version: recovered.version, document_revision: recovered.document_revision });

    const revoked = await api.cortexRequest(`/api/documents/${doc.id}/access`, "PUT", {
      scope: "private", scope_role: "view", expected_revision: access.body.revision, collaborators: [],
    });
    expect(revoked.status).toBe(200);
    expect((await reader.cortexRequest(`/api/documents/${doc.id}/content`)).status).toBe(404);
    await expect(viewer.getByText("This document is unavailable or you no longer have access.", { exact: true })).toBeVisible();
    await expect(viewer.locator("[data-document-comment-anchor]")).toHaveCount(0);
    await expect(owner).toHaveCount(0);
    await viewer.screenshot({ path: test.info().outputPath("reader-revoked.png"), fullPage: true });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    await reader.cleanup();
    await api.cleanup();
  }
});

for (const recovery of ["reconnect", "reopen"]) {
  test(`a denied content refresh hides the saved body until authorized after ${recovery}`, async ({ page, browser }) => {
    test.setTimeout(120000);
    const api = await createTestApi();
    const reader = new TestApiClient();
    const context = await browser.newContext({ viewport: { width: 1600, height: 1100 } });
    try {
      const slug = await loginAsDefault(page);
      const identity = await reader.login(`snapshot-viewer-${crypto.randomUUID()}@multica.ai`, "Snapshot reader");
      const text = "Content available to the reader";
      const doc = await api.createIssue("Saved reading snapshot", { kind: "doc", description: text });
      const documentPath = `/api/documents/${doc.id}`;
      const path = documentPath + "/content";
      const blockId = crypto.randomUUID();
      const source = `<!-- multica-document:1 -->\n\n<!-- multica:block ${blockId} -->\n${text}\n`;
      const initial = (await api.cortexRequest(path)).body;
      const saved = await api.cortexRequest(path + "/commit", "POST", {
        mutation_id: crypto.randomUUID(), base_version: initial.version,
        expected_document_revision: initial.document_revision, document_format: 1, body: source,
      });
      expect(saved.status).toBe(200);
      const anchor = textSelectionAnchor(parseDocumentSource(source), saved.body.version, blockId, text);
      expect(anchor).not.toBeNull();
      const comment = await api.cortexRequest(`/api/issues/${doc.id}/comments`, "POST", {
        content: "Reading note", document_anchor: anchor,
      });
      expect(comment.status).toBe(201);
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
      const writes: string[] = [];
      viewer.on("request", request => {
        const pathname = new URL(request.url()).pathname;
        if (pathname.startsWith(documentPath) || pathname.startsWith(`/api/issues/${doc.id}`)) {
          if (!["GET", "HEAD", "OPTIONS"].includes(request.method())) writes.push(request.method());
        }
      });
      const before = await reader.cortexRequest(path);
      expect(before.status).toBe(200);
      await viewer.goto(`/${slug}/documents/${doc.id}`);
      const body = viewer.locator("[data-document-body]");
      const title = viewer.getByText(doc.title, { exact: true });
      const badges = viewer.locator("[data-document-comment-anchor]");
      const checkReadOnly = async () => {
        await expect(body).toContainText(text, { timeout: 60000 });
        await expect(title.filter({ visible: true }).first()).toBeVisible();
        await expect(badges.getByRole("button", { name: "Locate source" })).toBeEnabled();
        await expect(body.locator('[contenteditable="true"]')).toHaveCount(0);
      };
      await checkReadOnly();
      // Isolate the content observer while the page and sharing queries still succeed.
      const response = (status: number) => viewer.waitForResponse(r =>
        new URL(r.url()).pathname === path && r.request().method() === "GET" && r.status() === status);
      await viewer.route(`**${path}`, route => route.request().method() === "GET"
        ? route.fulfill({ status: 403, json: { error: "Read denied" } })
        : route.continue());
      await response(403);
      const unavailable = viewer.getByText("This document is unavailable or you no longer have access.", { exact: true });
      const checkHidden = async () => {
        await expect(unavailable).toBeVisible();
        await expect(viewer.getByText(text, { exact: true })).toHaveCount(0);
        await expect(title).toHaveCount(0);
        await expect(body).toHaveCount(0);
        await expect(badges).toHaveCount(0);
        await expect(viewer.getByRole("button", { name: "Share", exact: true })).toHaveCount(0);
      };
      await checkHidden();
      await viewer.screenshot({ path: test.info().outputPath("reader-denied.png"), fullPage: true });
      if (recovery === "reconnect") {
        await context.setOffline(true);
        await expect.poll(() => viewer.evaluate(() => navigator.onLine)).toBe(false);
        await checkHidden();
      }
      await viewer.unroute(`**${path}`);

      // Observe dispatch as well as responses. A speculative body read must
      // fail even if its response arrives after the permission check.
      const order: string[] = [];
      const accessPath = documentPath + "/access";
      const checks = new Map<string, Response>();
      viewer.on("request", request => {
        const url = new URL(request.url()).pathname;
        if (request.method() === "GET" && ["/api/me", accessPath, path].includes(url)) order.push("send " + url);
      });
      viewer.on("response", result => {
        const url = new URL(result.url()).pathname;
        if (result.request().method() === "GET" && ["/api/me", accessPath, path].includes(url)) {
          order.push("receive " + url);
          if (!checks.has(url)) checks.set(url, result);
        }
      });
      const fresh = response(200);
      if (recovery === "reconnect") await context.setOffline(false);
      else await viewer.reload();
      const content = await fresh;
      const me = checks.get("/api/me")!;
      const permission = checks.get(accessPath)!;
      expect(order.indexOf("receive /api/me")).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("send " + accessPath)).toBeGreaterThan(order.indexOf("receive /api/me"));
      expect(order.indexOf("send " + path)).toBeGreaterThan(order.indexOf("receive " + accessPath));
      expect(me.status()).toBe(200);
      expect((await me.json()).id).toBe(identity.user.id);
      expect(permission.status()).toBe(200);
      expect(await permission.json()).toMatchObject({ revision: access.body.revision, can_edit: false, can_manage: false });
      expect(permission.request().headers()["x-workspace-id"]).toBe(doc.workspace_id);
      expect(content.request().headers()).toMatchObject({
        "x-workspace-id": doc.workspace_id, "x-document-editor-id": identity.user.id,
      });
      const expected = { body: source, version: before.body.version, document_revision: before.body.document_revision };
      expect(await content.json()).toMatchObject(expected);
      await expect(unavailable).toHaveCount(0);
      await checkReadOnly();
      const after = await reader.cortexRequest(path);
      expect(after.status).toBe(200);
      expect(after.body).toMatchObject(expected);
      expect(writes).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
      await reader.cleanup();
      await api.cleanup();
    }
  });
}
