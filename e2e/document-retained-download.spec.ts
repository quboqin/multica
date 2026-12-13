import { expect, test, type Locator, type Page } from "@playwright/test";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { TestApiClient } from "./fixtures";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off" });

test("downloads a document file after its source task is deleted and checks reader access", async ({ page, browser }) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  const reader = new TestApiClient();
  const context = await browser.newContext();
  const viewer = await context.newPage();
  try {
    const slug = await loginAsDefault(page);
    const identity = await reader.login(`downloads-${randomUUID()}@e2e.test`, "File reader");
    const doc = await api.createIssue("Retained file card", { kind: "doc" });
    const origin = await api.createIssue("Retained file origin");
    await api.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
    reader.setWorkspaceId(doc.workspace_id);
    reader.setWorkspaceSlug(slug);
    await reader.markUserOnboarded();
    const name = "notes.txt";
    const bytes = Buffer.alloc(8 * 1024 * 1024, "a");
    bytes.write("Retained document file\r\n版本 1\n");
    const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
    const file = await api.uploadOfficeAttachment(origin.id, name, bytes);
    const metadata = `/api/attachments/${file.id}`;
    const url = `/api/documents/${doc.id}`;
    const base = (await api.cortexRequest(url + "/content")).body;
    const saved = await api.cortexRequest(url + "/content/commit", "POST", {
      body: `!file[${name}](${metadata}/download)`, mutation_id: randomUUID(), document_format: 0,
      base_version: base.version, expected_document_revision: base.document_revision,
    });
    expect(saved.status).toBe(200);
    const access = await api.cortexRequest(url + "/access", "PUT", {
      scope: "private", scope_role: "view", expected_revision: 1,
      collaborators: [{ user_id: identity.user.id, role: "view" }],
    });
    expect(access.status).toBe(200);
    const path = `/${slug}/documents/${doc.id}`;
    const download = async (target: Page, scope: Locator | Page = target) => {
      const card = scope.getByText(name, { exact: true });
      await expect(card).toBeVisible();
      await card.hover();
      const button = scope.getByRole("button", { name: "Download", exact: true });
      await expect(button).toBeVisible();
      const [result] = await Promise.all([
        target.waitForEvent("download", { timeout: 5000 }),
        button.click(),
      ]);
      expect(result.suggestedFilename()).toBe(name);
      expect(digest(await readFile(await result.path()))).toBe(digest(bytes));
    };
    await page.goto(path);
    await download(page);
    expect((await api.cortexRequest("/api/issues/" + origin.id, "DELETE")).status).toBe(204);
    expect((await api.cortexRequest(metadata)).status).toBe(200);
    await download(page);
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    await page.getByRole("button", { name: new RegExp(`^v${saved.body.version} ·`) }).click();
    const preview = page.getByRole("region", { name: "Version preview", exact: true });
    await download(page, preview.locator("article"));
    await page.getByRole("button", { name: "Back to document", exact: true }).click();
    await viewer.addInitScript(token => {
      if (window.top !== window) return;
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, reader.getToken());
    await viewer.goto(path);
    await download(viewer);
    const revoked = await api.cortexRequest(url + "/access", "PUT", {
      scope: "private", scope_role: "view", expected_revision: access.body.revision, collaborators: [],
    });
    expect(revoked.status).toBe(200);
    await expect(viewer.getByText(name, { exact: true })).toHaveCount(0);
    expect((await reader.cortexRequest(metadata)).status).toBe(404);
    expect((await reader.cortexRequest(metadata + "/download")).status).toBe(404);
    await download(page);
    expect((await api.cortexRequest(url + "/content")).body).toMatchObject({
      body: saved.body.body, version: saved.body.version, document_revision: saved.body.document_revision,
    });
  } finally {
    await context.close();
    await reader.cleanup();
    await api.cleanup();
  }
});
