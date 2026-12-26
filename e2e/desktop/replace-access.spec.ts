import { randomUUID } from "node:crypto";
import { TestApiClient } from "../fixtures";
import { expect, test } from "./fixtures";

test.use({ recordDesktop: false, trace: "off" });

for (const renamed of [false, true]) {
  const outcome = renamed ? "requires confirmation after a rename" : "retries the confirmed version";
  test(`replacement survives an edit downgrade and ${outcome}`, async ({ desktop }) => {
    const { api: owner, app, page, slug } = desktop;
    const collaborator = new TestApiClient();
    const local = "协作者草稿";
    try {
      const identity = await collaborator.login(`replace-${randomUUID()}@multica.ai`, "Editor");
      const doc = await owner.createIssue("Original title", { kind: "doc", description: "Original" });
      await owner.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
      collaborator.setWorkspaceId(doc.workspace_id);
      collaborator.setWorkspaceSlug(slug);
      await collaborator.markUserOnboarded();
      const path = "/api/documents/" + doc.id;
      const commit = path + "/content/commit";
      const read = async (suffix = "/content") => {
        const response = await owner.cortexRequest(path + suffix);
        expect(response.status).toBe(200);
        return response.body;
      };
      let revision = 1;
      const share = async (role: "edit" | "view") => {
        const response = await owner.cortexRequest(path + "/access", "PUT", {
          expected_revision: revision, scope: "private", scope_role: "view",
          collaborators: [{ user_id: identity.user.id, role }],
        });
        expect(response.status).toBe(200);
        revision = response.body.revision;
        expect(await collaborator.cortexRequest(path + "/access")).toMatchObject({
          status: 200, body: { can_edit: role === "edit", can_manage: false },
        });
      };
      await share("edit");
      await page.evaluate(token => localStorage.setItem("multica_token", token!), collaborator.getToken());
      await page.reload();
      await expect(page.getByRole("button", { name: "New Issue", exact: true }).first()).toBeVisible();
      await desktop.openDocument(doc.id);
      const editor = page.locator('[data-document-body] [contenteditable="true"]').first();
      await expect(editor).toContainText("Original", { timeout: 60000 });
      const base = await read();
      await app.context().setOffline(true);
      await editor.fill(local);
      await editor.press("Tab");
      await expect(page.getByText("Saved locally · not yet synced", { exact: true })).toBeVisible();
      const saved = await owner.cortexRequest(commit, "POST", {
        mutation_id: randomUUID(), body: "Owner changes", document_format: 0,
        base_version: base.version, expected_document_revision: base.document_revision,
      });
      expect(saved.status).toBe(200);
      const remote = await read();
      expect(remote).toMatchObject({ body: "Owner changes", title: "Original title", version: base.version + 1 });
      const history = await read("/versions");
      const nextCommit = () => page.waitForResponse(response =>
        response.request().method() === "POST" && new URL(response.url()).pathname === commit,
      );
      const conflict = nextCommit();
      await app.context().setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      expect((await conflict).status()).toBe(409);

      const replace = page.getByRole("button", { name: "Replace with draft", exact: true });
      const dialog = page.getByRole("alertdialog");
      const confirm = async (version: number) => {
        await replace.click();
        await expect(dialog).toContainText(`v${version}`);
        await dialog.getByRole("button", { name: "Confirm replacement", exact: true }).click();
      };
      // Change the actual grant after confirmation but before the API sees the request.
      const requests: unknown[] = [];
      await page.route(url => url.pathname === commit, async route => {
        if (route.request().method() === "POST") {
          requests.push(route.request().postDataJSON());
          if (requests.length === 1) await share("view");
        }
        await route.continue();
      });
      const denied = nextCommit();
      await confirm(remote.version);
      const rejection = await denied;
      expect(rejection.status()).toBe(403);
      const confirmed = rejection.request().postDataJSON();
      expect(confirmed).toMatchObject({
        body: local, require_current_version: true, base_version: remote.version,
        expected_document_revision: remote.document_revision, mutation_id: expect.any(String),
      });
      expect(await read()).toEqual(remote);
      expect(await read("/versions")).toEqual(history);

      await page.reload();
      const recover = page.getByRole("button", { name: /^Recover local drafts / });
      await recover.click();
      await expect(page.locator("pre").filter({ hasText: local })).toBeVisible();
      await expect(editor).toHaveCount(0);
      await expect(replace).toHaveCount(0);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      if (renamed) {
        const rename = await owner.cortexRequest("/api/issues/" + doc.id, "PUT", {
          title: "Revised title", expected_document_revision: remote.document_revision,
        });
        expect(rename.status).toBe(200);
      }
      const current = await read();
      expect(current).toEqual(renamed
        ? { ...remote, title: "Revised title", version: remote.version + 1 }
        : remote);
      expect(requests).toEqual([confirmed]);

      await share("edit");
      await page.reload();
      await expect(editor).toContainText(remote.body);
      const retry = nextCommit();
      await recover.first().click();
      await expect(editor).toContainText(local);
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      expect((await retry).status()).toBe(renamed ? 409 : 200);
      expect(requests[1]).toEqual(confirmed);
      if (renamed) {
        await expect(replace).toBeVisible();
        expect(await read()).toEqual(current);
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
        await expect(replace).toBeEnabled();
        expect(requests).toHaveLength(2);
        const approved = nextCommit();
        await confirm(current.version);
        expect((await approved).status()).toBe(200);
        expect(requests[2]).toMatchObject({
          body: local, require_current_version: true, base_version: current.version,
          expected_document_revision: current.document_revision, mutation_id: expect.any(String),
        });
        expect(requests[2]).not.toMatchObject({ mutation_id: confirmed.mutation_id });
      }
      await expect(page.getByText("Saved", { exact: true })).toBeVisible();
      expect(requests).toHaveLength(renamed ? 3 : 2);
      expect(await read()).toMatchObject({
        body: local, title: current.title, version: current.version + 1,
        document_revision: current.document_revision + 1,
      });
      for (const snapshot of renamed ? [remote, current] : [remote]) {
        expect(await read("/versions/" + snapshot.version)).toMatchObject({
          title: snapshot.title, body: snapshot.body, source_hash: snapshot.source_hash,
        });
      }
    } finally {
      await app.context().setOffline(false);
      await collaborator.cleanup();
    }
  });
}
