import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { TestApiClient } from "./fixtures";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off" });

test("recovers the last conflict edit as a viewer and replays a lost private copy receipt", async ({ page, browser }) => {
  test.setTimeout(180000);
  const owner = await createTestApi();
  const collaborator = new TestApiClient();
  const context = await browser.newContext({ viewport: { width: 1600, height: 1100 } });
  const copies = new Set<string>();
  try {
    const slug = await loginAsDefault(page);
    const identity = await collaborator.login(`draft-conflict-${randomUUID()}@multica.ai`, "Offline collaborator");
    const doc = await owner.createIssue("Offline conflict and downgrade", { kind: "doc", description: "Original paragraph" });
    const path = `/api/documents/${doc.id}`;
    await owner.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
    collaborator.setWorkspaceId(doc.workspace_id);
    collaborator.setWorkspaceSlug(slug);
    await collaborator.markUserOnboarded();
    const share = async (role: "edit" | "view", revision: number) => {
      const granted = await owner.cortexRequest(path + "/access", "PUT", {
        scope: "private", scope_role: "view", expected_revision: revision,
        collaborators: [{ user_id: identity.user.id, role }],
      });
      expect(granted.status).toBe(200);
    };
    await share("edit", 1);
    const base = (await owner.cortexRequest(path + "/content")).body;
    await context.addInitScript((token) => {
      if (window.top !== window) return;
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, collaborator.getToken());
    const viewer = await context.newPage();
    const errors: string[] = [];
    const commits: number[] = [];
    viewer.on("pageerror", (error) => errors.push(error.message));
    viewer.on("response", (response) => {
      if (response.url().endsWith(path + "/content/commit")) commits.push(response.status());
    });
    await viewer.goto(`/${slug}/documents/${doc.id}`);
    const editor = viewer.locator('[data-document-body] [contenteditable="true"]');
    await expect(editor.first()).toContainText(base.body, { timeout: 60000 });
    await context.setOffline(true);
    await editor.first().fill("Offline paragraph");
    await editor.first().press("Tab");
    await expect(viewer.getByText("Saved locally · not yet synced", { exact: true })).toBeVisible();
    const remote = "Owner's concurrent revision";
    const updated = await owner.cortexRequest(path + "/content/commit", "POST", {
      body: remote, document_format: 0, mutation_id: randomUUID(),
      base_version: base.version, expected_document_revision: base.document_revision,
    });
    expect(updated.status).toBe(200);
    expect(updated.body.version).toBe(base.version + 1);
    await context.setOffline(false);
    await viewer.evaluate(() => window.dispatchEvent(new Event("online")));
    const draft = viewer.getByLabel("Your draft — edit to merge");
    await expect(draft).toHaveValue("Offline paragraph");
    expect(commits).toEqual([409]);
    const local = "Offline paragraph\n\n冲突后补写，保留这段";
    await draft.fill(local);
    await share("view", 2);
    await viewer.reload();
    const recover = viewer.getByRole("button", { name: /^Recover local drafts / }).first();
    await recover.click();
    await expect(editor).toHaveCount(0);
    await expect(viewer.getByRole("button", { name: /^(Save merged draft|Replace with draft)$/ })).toHaveCount(0);
    const retained = viewer.locator("pre").filter({ hasText: "冲突后补写" });
    await expect(retained).toHaveText(local);
    await expect(viewer.locator("[data-document-body]")).toContainText(remote);
    const mutations: string[] = [];
    const receipts: number[] = [];
    // Lose only the acknowledgement after the server has actually created the copy.
    await viewer.route("**" + path + "/copies", async (route) => {
      mutations.push(route.request().postDataJSON().mutation_id);
      const response = await route.fetch();
      receipts.push(response.status());
      if (response.status() === 201) copies.add((await response.json()).id);
      if (mutations.length === 1) await route.abort("failed");
      else await route.fulfill({ response });
    });
    await viewer.getByRole("button", { name: "Save private copy", exact: true }).click();
    const retry = viewer.getByRole("button", { name: "Retry private copy", exact: true });
    await expect(retry).toBeEnabled();
    expect(copies.size).toBe(1);
    await viewer.reload();
    await recover.click();
    await expect(retained).toHaveText(local);
    await retry.click();
    const [copyId] = copies;
    await expect(viewer).toHaveURL(new RegExp(`/documents/${copyId}$`), { timeout: 20000 });
    expect(receipts).toEqual([201, 201]);
    expect(mutations[0]).toBeTruthy();
    expect(mutations).toEqual([mutations[0], mutations[0]]);
    expect(copies.size).toBe(1);
    const copy = `/api/documents/${copyId}`;
    expect((await collaborator.cortexRequest(copy + "/content")).body.body).toBe(local);
    expect((await collaborator.cortexRequest(copy + "/access")).body).toMatchObject({
      scope: "private", owner_id: identity.user.id, collaborators: [],
    });
    expect((await owner.cortexRequest(copy + "/content")).status).toBe(404);
    expect((await owner.cortexRequest(path + "/content")).body).toMatchObject({ body: remote, version: updated.body.version });
    for (const snapshot of [base, updated.body]) {
      const history = await owner.cortexRequest(path + "/versions/" + snapshot.version);
      expect(history.status).toBe(200);
      expect(history.body.body).toBe(snapshot.body);
    }
    expect(commits).toEqual([409]);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    for (const id of copies) await collaborator.deleteIssue(id);
    await collaborator.cleanup();
    await owner.cleanup();
  }
});
