import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";
import { TestApiClient } from "./fixtures";

test.use({ viewport: { width: 1600, height: 1100 } });

test("preserves the newest draft when edit access changes before a pending commit arrives", async ({ page, browser }) => {
  test.setTimeout(120000);
  const owner = await createTestApi();
  const reader = new TestApiClient();
  const context = await browser.newContext({ viewport: { width: 1600, height: 1100 } });
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  let started = () => {};
  const pending = new Promise<void>(resolve => { started = resolve; });
  let copyId: string | undefined;
  try {
    const slug = await loginAsDefault(page);
    const identity = await reader.login(`pending-permission-${Date.now()}@multica.ai`, "Pending collaborator");
    const doc = await owner.createIssue("Permission changes during save", { kind: "doc", description: "Original source" });
    await owner.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
    reader.setWorkspaceId(doc.workspace_id); reader.setWorkspaceSlug(slug); await reader.markUserOnboarded();
    const access = `/api/documents/${doc.id}/access`, content = `/api/documents/${doc.id}/content`;
    const share = async (role: "edit" | "view", revision: number) => {
      expect((await owner.cortexRequest(access, "PUT", {
        scope: "private", scope_role: "view", expected_revision: revision,
        collaborators: [{ user_id: identity.user.id, role }],
      })).status).toBe(200);
    };
    await share("edit", 1);
    await context.addInitScript(token => {
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, reader.getToken());
    const viewer = await context.newPage();
    const errors: string[] = [];
    viewer.on("pageerror", error => errors.push(error.message));
    await viewer.goto(`/${slug}/documents/${doc.id}`);
    const editor = viewer.locator('[data-document-body] .tiptap[contenteditable="true"]').first();
    await expect(editor).toContainText("Original source");
    let submittedBody = "";
    await viewer.route(`**${content}/commit`, async route => {
      submittedBody = route.request().postDataJSON().body;
      started();
      await gate;
      await route.continue();
    }, { times: 1 });
    await editor.click(); await viewer.keyboard.press("End"); await viewer.keyboard.insertText(" first draft");
    await pending;
    expect(submittedBody).toContain("Original source first draft");
    await editor.click(); await viewer.keyboard.press("End"); await viewer.keyboard.insertText(" 最新保留稿");
    const latestText = "Original source first draft 最新保留稿";
    await expect(editor).toContainText(latestText);
    const base = (await owner.cortexRequest(content)).body;
    const ownerSave = await owner.cortexRequest(`${content}/commit`, "POST", {
      mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
      body: "Owner independent version", document_format: 0,
    });
    expect(ownerSave.status).toBe(200);
    await share("view", 2);
    const protectedVersion = (await owner.cortexRequest(content)).body;
    const rejected = viewer.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith(`${content}/commit`));
    release();
    expect((await rejected).status()).toBe(403);
    const afterRejected = (await owner.cortexRequest(content)).body;
    expect(afterRejected.body).toBe(protectedVersion.body);
    expect(afterRejected.version).toBe(protectedVersion.version);
    expect(afterRejected.document_revision).toBe(protectedVersion.document_revision);
    expect(afterRejected.version).toBe(base.version + 1);
    await viewer.reload();
    await expect(viewer.locator('[data-document-body] [contenteditable="true"]')).toHaveCount(0);
    await viewer.getByRole("button", { name: /^Recover local drafts / }).first().click();
    await expect(viewer.locator("pre").filter({ hasText: latestText })).toBeVisible();
    await expect(viewer.getByRole("button", { name: "Save merged draft", exact: true })).toHaveCount(0);
    const copied = viewer.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith(`/documents/${doc.id}/copies`));
    await viewer.getByRole("button", { name: "Save private copy", exact: true }).click();
    const response = await copied;
    expect(response.status()).toBe(201);
    copyId = (await response.json()).id;
    await expect(viewer).toHaveURL(new RegExp(`/documents/${copyId}$`));
    await expect(viewer.locator('[data-document-body] .tiptap')).toContainText(latestText);
    const copy = (await reader.cortexRequest(`/api/documents/${copyId}/content`)).body;
    expect(copy.body).toContain(latestText);
    expect(copy.body).not.toContain("Owner independent version");
    expect((await reader.cortexRequest(`/api/documents/${copyId}/access`)).body.scope).toBe("private");
    const original = (await owner.cortexRequest(content)).body;
    expect(original.body).toBe(protectedVersion.body);
    expect(original.version).toBe(protectedVersion.version);
    expect(original.document_revision).toBe(protectedVersion.document_revision);
    await viewer.screenshot({ path: test.info().outputPath("pending-permission-copy.png"), fullPage: true });
    expect(errors).toEqual([]);
  } finally {
    release(); await context.unrouteAll({ behavior: "wait" });
    await context.close();
    if (copyId) await reader.deleteIssue(copyId);
    await reader.cleanup(); await owner.cleanup();
  }
});
