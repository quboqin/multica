import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Locator } from "@playwright/test";
import { TestApiClient } from "../fixtures";
import { expect, test } from "./fixtures";

// The test switches credentials and downloads through a temporary capability.
test.use({ recordDesktop: false, trace: "off" });

type SavedFile = { name: string; state: string };
type DownloadAudit = { files: SavedFile[] };

test("desktop saves the correct retained bytes from current and historical cards and respects revocation", async ({ desktop }, info) => {
  const { api, app, page, slug } = desktop;
  const reader = new TestApiClient();
  try {
    const identity = await reader.login(`file-reader-${randomUUID()}@e2e.test`, "File reader");
    const doc = await api.createIssue("Retained desktop files", { kind: "doc" });
    const origin = await api.createIssue("Desktop file origin");
    await api.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
    reader.setWorkspaceId(doc.workspace_id);
    reader.setWorkspaceSlug(slug);
    await reader.markUserOnboarded();
    const name = "预算 归档.txt";
    const previous = Buffer.from("Previous file\r\n原件\n");
    const current = Buffer.alloc(1024 * 1024, "x");
    current.write("Current file\r\n修订\n");
    const url = `/api/documents/${doc.id}`;
    const save = async (bytes: Buffer) => {
      const attachment = await api.uploadOfficeAttachment(origin.id, name, bytes);
      const metadata = `/api/attachments/${attachment.id}`;
      const body = `!file[${name}](${metadata}/download)`;
      const base = (await api.cortexRequest(url + "/content")).body;
      const result = await api.cortexRequest(url + "/content/commit", "POST", {
        mutation_id: randomUUID(), base_version: base.version,
        expected_document_revision: base.document_revision, document_format: 0, body,
      });
      expect(result.status).toBe(200);
      expect(result.body.version).toBe(base.version + 1);
      return { metadata, body, version: result.body.version, document_revision: result.body.document_revision };
    };
    const old = await save(previous);
    const saved = await save(current);
    expect(old.metadata).not.toBe(saved.metadata);
    const access = await api.cortexRequest(url + "/access", "PUT", {
      scope: "private", scope_role: "view", expected_revision: 1,
      collaborators: [{ user_id: identity.user.id, role: "view" }],
    });
    expect(access.status).toBe(200);

    // Keep each download separate even though every card has the same name.
    const folders = ["live", "retained", "history", "viewer"].map(stage => info.outputPath(stage));
    for (const dir of folders) await mkdir(dir, { recursive: true });
    await app.evaluate(({ app, BrowserWindow }, paths) => {
      const audit = app as typeof app & DownloadAudit;
      audit.files = [];
      BrowserWindow.getAllWindows()[0].webContents.session.on("will-download", (event, item) => {
        const dir = paths[audit.files.length];
        const record = { name: item.getFilename(), state: "started" };
        audit.files.push(record);
        if (!dir || /[\\/]/.test(record.name)) {
          event.preventDefault();
          return;
        }
        item.setSavePath(dir + "/" + record.name);
        item.once("done", (_event, state) => { record.state = state; });
      });
    }, folders);
    const downloads = () => app.evaluate(({ app }) => (app as typeof app & DownloadAudit).files);
    const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
    const clickDownload = async (area: Locator) => {
      await area.getByText(name, { exact: true }).hover();
      await area.getByRole("button", { name: "Download", exact: true }).click();
    };
    const download = async (index: number, area: Locator, bytes: Buffer) => {
      await clickDownload(area);
      await expect.poll(async () => (await downloads())[index]?.state, { timeout: 15000 }).toBe("completed");
      expect((await downloads())[index].name).toBe(name);
      expect(digest(await readFile(join(folders[index], name)))).toBe(digest(bytes));
    };
    const content = page.locator("[data-document-reading-content]");
    await desktop.openDocument(doc.id);
    await download(0, content, current);
    expect((await api.cortexRequest("/api/issues/" + origin.id, "DELETE")).status).toBe(204);
    await download(1, content, current);
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    await page.getByRole("button", { name: new RegExp(`^v${old.version} ·`) }).click();
    const preview = page.getByRole("region", { name: "Version preview", exact: true });
    await download(2, preview.locator("article"), previous);
    await page.getByRole("button", { name: "Back to document", exact: true }).click();

    await page.evaluate(token => localStorage.setItem("multica_token", token!), reader.getToken());
    await page.reload();
    await expect(page.getByRole("button", { name: "New Issue", exact: true }).first()).toBeVisible();
    await desktop.openDocument(doc.id);
    await expect(content.getByText(name, { exact: true })).toBeVisible();
    await expect(content.locator('[contenteditable="true"]')).toHaveCount(0);
    await download(3, content, current);
    // Let metadata resolve, then revoke access before the server receives the byte request.
    const bytesPath = saved.metadata + "/download";
    let revokeStatus = 0;
    await page.route(target => target.pathname === bytesPath, async route => {
      const revoked = await api.cortexRequest(url + "/access", "PUT", {
        scope: "private", scope_role: "view", expected_revision: access.body.revision, collaborators: [],
      });
      revokeStatus = revoked.status;
      await route.continue();
    }, { times: 1 });
    const denied = page.waitForResponse(response =>
      response.request().method() === "GET" && new URL(response.url()).pathname === bytesPath,
    );
    await clickDownload(content);
    expect((await denied).status()).toBe(404);
    expect(revokeStatus).toBe(200);
    await expect(content.getByText(name, { exact: true })).toHaveCount(0);
    for (const file of [old, saved]) {
      expect((await reader.cortexRequest(file.metadata)).status).toBe(404);
      expect((await reader.cortexRequest(file.metadata + "/download")).status).toBe(404);
    }
    expect(await downloads()).toHaveLength(4);
    const after = await api.cortexRequest(url + "/content");
    expect(after.status).toBe(200);
    expect(after.body).toMatchObject({
      body: saved.body, version: saved.version, document_revision: saved.document_revision,
    });
  } finally {
    await reader.cleanup();
  }
});
