import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { textSelectionAnchor } from "../packages/core/documents/anchors";
import { parseDocumentSource } from "../packages/core/documents/source";
import { TestApiClient } from "./fixtures";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off" });

test("a live reader follows the original comment block across replacement, restore and revocation", async ({ page, browser }) => {
  test.setTimeout(180000);
  const owner = await createTestApi();
  const reader = new TestApiClient();
  const context = await browser.newContext({ viewport: { width: 1600, height: 1100 } });
  try {
    const slug = await loginAsDefault(page);
    const identity = await reader.login(`anchor-live-${randomUUID()}@multica.ai`, "Live reader");
    const doc = await owner.createIssue("Reviewing a restored document", { kind: "doc", description: "Before review" });
    await owner.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
    reader.setWorkspaceId(doc.workspace_id);
    reader.setWorkspaceSlug(slug);
    await reader.markUserOnboarded();
    const path = `/api/documents/${doc.id}`;
    const issue = `/api/issues/${doc.id}`;
    const comments = issue + "/comments";
    const quote = "同文不同块";
    const source = (id: string) => `<!-- multica-document:1 -->\n\n<!-- multica:block ${id} -->\nReview **${quote}** here.\n`;
    const original = randomUUID();
    const replacement = randomUUID();
    const commit = async (id: string): Promise<number> => {
      const base = (await owner.cortexRequest(path + "/content")).body;
      const saved = await owner.cortexRequest(path + "/content/commit", "POST", {
        document_format: 1, body: source(id), mutation_id: randomUUID(),
        base_version: base.version, expected_document_revision: base.document_revision,
      });
      expect(saved.status).toBe(200);
      expect(saved.body.body).toBe(source(id));
      expect(saved.body.version).toBe(base.version + 1);
      return saved.body.version;
    };
    const version = await commit(original);
    const anchor = textSelectionAnchor(parseDocumentSource(source(original)), version, original, quote);
    expect(anchor).not.toBeNull();
    const thread = await owner.cortexRequest(comments, "POST", { content: "Original review", document_anchor: anchor });
    expect(thread.status).toBe(201);
    const reply = "Keep this discussion";
    expect((await owner.cortexRequest(comments, "POST", { content: reply, parent_id: thread.body.id })).status).toBe(201);
    const access = await owner.cortexRequest(path + "/access", "PUT", {
      scope: "private", scope_role: "view", expected_revision: 1,
      collaborators: [{ user_id: identity.user.id, role: "view" }],
    });
    expect(access.status).toBe(200);
    expect((await reader.cortexRequest(comments, "POST", {
      content: "Denied review", document_anchor: anchor,
    })).status).toBe(403);
    const restore = path + `/versions/${version}/restore`;
    expect((await reader.cortexRequest(path + "/versions")).status).toBe(403);
    expect((await reader.cortexRequest(restore, "POST", { document_format: 1, expected_revision: 1 })).status).toBe(403);
    await context.addInitScript((token) => {
      if (window.top !== window) return;
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, reader.getToken());
    const viewer = await context.newPage();
    const errors: string[] = [];
    viewer.on("pageerror", error => errors.push(error.message));
    await viewer.goto(`/${slug}/documents/${doc.id}`);
    const surface = viewer.locator(`[data-document-owner="${doc.id}"]`);
    const block = (id: string) => surface.locator(`[data-document-block-id="${id}"]`);
    const badge = viewer.locator('[data-document-comment-anchor="text"]');
    const locate = badge.getByRole("button", { name: "Locate source", exact: true });
    const checkThread = async (valid: boolean) => {
      const expected = expect.objectContaining({
        id: thread.body.id,
        document_anchor: expect.objectContaining({
          block_id: original, base_version: version, quote, location: expect.objectContaining({ valid }),
        }),
      });
      for (const endpoint of [comments, issue + "/timeline"]) {
        const listed = await reader.cortexRequest(endpoint);
        expect(listed.status).toBe(200);
        expect(listed.body).toContainEqual(expected);
      }
      await expect(viewer.getByText(reply, { exact: true })).toBeVisible();
      await expect(surface.locator('[contenteditable="true"]')).toHaveCount(0);
    };
    await expect(block(original)).toContainText(quote, { timeout: 60000 });
    await checkThread(true);
    await expect(locate).toBeEnabled();
    // Only the block ID changes. Keep the same reader page open throughout.
    expect(await commit(replacement)).toBe(version + 1);
    await expect(block(replacement)).toContainText(quote, { timeout: 15000 });
    await expect(block(original)).toHaveCount(0);
    await checkThread(false);
    await expect(locate).toBeDisabled();
    const current = await owner.cortexRequest(issue);
    expect(current.status).toBe(200);
    expect((await owner.cortexRequest(restore, "POST", {
      document_format: 1, expected_revision: current.body.revision,
    })).status).toBe(200);
    await expect(block(original)).toContainText(quote, { timeout: 15000 });
    await expect(block(replacement)).toHaveCount(0);
    await checkThread(true);
    await locate.click();
    await expect.poll(() => viewer.evaluate(() => window.getSelection()?.toString())).toBe(quote);
    const revoked = await owner.cortexRequest(path + "/access", "PUT", {
      scope: "private", scope_role: "view", expected_revision: access.body.revision, collaborators: [],
    });
    expect(revoked.status).toBe(200);
    await expect(viewer.getByText("This document is unavailable or you no longer have access.", { exact: true })).toBeVisible();
    await expect(surface).toHaveCount(0);
    await expect(badge).toHaveCount(0);
    await expect(viewer.getByText(reply, { exact: true })).toHaveCount(0);
    for (const endpoint of [comments, issue + "/timeline", path + "/content"]) {
      const denied = await reader.cortexRequest(endpoint);
      expect(denied.status).toBe(404);
      expect(JSON.stringify(denied.body)).not.toContain(quote);
      expect(JSON.stringify(denied.body)).not.toContain(reply);
    }
    expect((await owner.cortexRequest(path + "/content")).body).toMatchObject({ version: version + 2, body: source(original) });
    expect((await owner.cortexRequest(path + `/versions/${version + 1}`)).body.body).toBe(source(replacement));
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    await reader.cleanup();
    await owner.cleanup();
  }
});
