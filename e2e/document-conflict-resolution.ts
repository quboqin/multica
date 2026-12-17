import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { TestApiClient } from "./fixtures";

export const resolutions = ["compare", "merge", "copy", "replace"] as const;

// Recreate the same conflicting revisions for every action. The two authors
// have distinct logins. Only the local editor goes offline.
export async function resolveConflict(
  action: typeof resolutions[number], page: Page, api: TestApiClient, slug: string,
  open: (id: string) => Promise<unknown>,
) {
  const local = "Local paragraph", remote = "Remote paragraph";
  const other = new TestApiClient();
  let copyID: string | undefined;
  try {
    const doc = await api.createIssue("Review conflict", { kind: "doc", description: "Original paragraph" });
    const author = await other.login(`author-${randomUUID()}@e2e.test`, "Second editor");
    await api.addTestWorkspaceMember(doc.workspace_id, author.user.id);
    other.setWorkspaceId(doc.workspace_id);
    other.setWorkspaceSlug(slug);
    const path = "/api/documents/" + doc.id;
    expect((await api.cortexRequest(path + "/access", "PUT", {
      scope: "private", scope_role: "view", expected_revision: 1,
      collaborators: [{ user_id: author.user.id, role: "edit" }],
    })).status).toBe(200);
    const read = async (suffix = "/content") => {
      const response = await api.cortexRequest(path + suffix);
      expect(response.status).toBe(200);
      return response.body;
    };
    const base = await read();
    await open(doc.id);
    const editor = page.locator('[data-document-body] [contenteditable="true"]').first();
    await expect(editor).toContainText("Original paragraph", { timeout: 30000 });
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const endpoint = path + "/content/commit";
    const draftBodies = () => page.evaluate(id => Object.entries(localStorage)
      .filter(([key]) => key.startsWith("document-draft:1:") && key.includes(id))
      .map(([, value]) => JSON.parse(value).body), doc.id);
    await page.context().setOffline(true);
    try {
      await editor.fill(local);
      await editor.press("Tab");
      await expect.poll(draftBodies).toEqual([local]);
      const update = await other.cortexRequest(endpoint, "POST", {
        document_format: 0, body: remote, mutation_id: randomUUID(),
        base_version: base.version, expected_document_revision: base.document_revision,
      });
      expect(update.status).toBe(200);
    } finally {
      await page.context().setOffline(false);
    }
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    const draft = page.getByRole("textbox", { name: "Your draft — edit to merge", exact: true });
    await expect(draft).toHaveValue(local, { timeout: 20000 });
    const baseline = await read();
    expect(baseline).toMatchObject({ body: remote, version: base.version + 1 });
    const writes: string[] = [];
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.pathname.startsWith(path + "/") && request.method() === "POST") writes.push(url.pathname);
    });

    if (action === "compare") {
      const refresh = page.waitForResponse("**" + path + "/content");
      await button("Compare latest version").click();
      expect((await refresh).status()).toBe(200);
      await expect(page.locator("pre").filter({ hasText: remote })).toBeVisible();
      await expect(draft).toHaveValue(local);
      expect(await draftBodies()).toEqual([local]);
      expect(await read()).toEqual(baseline);
      expect(writes).toEqual([]);
    } else if (action === "copy") {
      const response = page.waitForResponse("**" + path + "/copies");
      await button("Save private copy").click();
      const created = await response;
      expect(created.status()).toBe(201);
      copyID = (await created.json()).id;
      expect(copyID).toBeTruthy();
      expect(copyID).not.toBe(doc.id);
      await expect(page.locator(`[data-document-owner="${copyID}"]`)).toBeVisible();
      await page.reload();
      await expect(editor).toContainText(local);
      const copyPath = "/api/documents/" + copyID;
      expect((await api.cortexRequest(copyPath + "/content")).body.body).toBe(local);
      expect((await other.cortexRequest(copyPath + "/content")).status).toBe(404);
      expect(await read()).toEqual(baseline);
      expect(writes).toEqual([path + "/copies"]);
    } else {
      const value = action === "merge" ? local + "\n\n" + remote : local;
      if (action === "merge") {
        await draft.fill(value);
        // Drop the first merge in transit. Never manufacture a successful receipt.
        await page.route("**" + endpoint, route => route.abort(), { times: 1 });
        const failed = page.waitForEvent("requestfailed", r => new URL(r.url()).pathname === endpoint);
        await button("Save merged draft").click();
        const input = (await failed).postDataJSON();
        expect(input.body).toBe(value);
        await expect(button("Save draft")).toBeVisible();
        expect(await draftBodies()).toEqual([value]);
        await expect(editor).toContainText(local);
        await expect(editor).toContainText(remote);
        expect(await read()).toEqual(baseline);
        await page.locator("[data-document-body]").first().screenshot({ path: test.info().outputPath("retained-merge.png") });
        const retry = page.waitForResponse("**" + endpoint);
        await button("Save draft").click();
        const response = await retry;
        expect(response.status()).toBe(200);
        expect(response.request().postDataJSON()).toEqual(input);
        expect(writes).toEqual([endpoint, endpoint]);
      } else {
        const replace = button("Replace with draft");
        const dialog = page.getByRole("alertdialog");
        await replace.click();
        await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(dialog).toHaveCount(0);
        expect(writes).toEqual([]);
        expect(await draftBodies()).toEqual([local]);
        expect(await read()).toEqual(baseline);
        await replace.click();
        await expect(dialog).toContainText("v" + baseline.version);
        const save = page.waitForResponse("**" + endpoint);
        await dialog.getByRole("button", { name: "Confirm replacement", exact: true }).click();
        const response = await save;
        expect(response.status()).toBe(200);
        expect(response.request().postDataJSON()).toMatchObject({ require_current_version: true, base_version: baseline.version });
        expect(writes).toEqual([endpoint]);
      }
      await expect.poll(draftBodies).toEqual([]);
      expect(await read()).toMatchObject({ body: value, version: baseline.version + 1 });
      await page.reload();
      await expect(editor.locator("p")).toHaveText(value.split("\n\n"));
    }
    expect(await read("/versions/" + baseline.version)).toMatchObject({ actor_id: author.user.id, body: remote });
  } finally {
    if (copyID) await api.deleteIssue(copyID);
    await other.cleanup();
  }
}
