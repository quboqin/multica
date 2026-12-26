import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { TestApiClient } from "./fixtures";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ trace: "off", viewport: { width: 1600, height: 1100 }, actionTimeout: 15000 });

test("a saved collection view stays a reference across document edits and private access checks", async ({ page, browser }, info) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  const reader = new TestApiClient();
  const context = await browser.newContext({ viewport: { width: 1600, height: 1100 } });
  let cleanupView = "";
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Saved view references", { kind: "doc", description: "Reading notes" });
    const path = `/api/documents/${doc.id}`;
    const source = "Reference " + randomUUID().slice(0, 8);
    const title = "Selected records";
    const record = "Controlled row";
    const collection = await api.createCollection(source);
    expect((await api.cortexRequest(`/api/collections/${collection.id}/records`, "POST", { title: record })).status).toBe(201);
    const view = await api.cortexRequest("/api/issue-views", "POST", {
      name: title, collection_id: collection.id, scope_type: "workspace", visibility: "private",
      definition_version: 1, query: {}, display: {},
    });
    expect(view.status).toBe(201);
    const endpoint = "/api/issue-views/" + view.body.id;
    cleanupView = endpoint;
    const marker = ":::multica-view " + view.body.id;
    const identity = await reader.login(`embed-${randomUUID()}@e2e.test`, "Document collaborator");
    await api.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
    reader.setWorkspaceId(doc.workspace_id);
    reader.setWorkspaceSlug(slug);
    await reader.markUserOnboarded();
    const share = async (revision: number, role: "edit" | "view") => {
      const response = await api.cortexRequest(path + "/access", "PUT", {
        scope: "private", scope_role: "view", expected_revision: revision,
        collaborators: [{ user_id: identity.user.id, role }],
      });
      expect(response.status).toBe(200);
      return response.body.revision;
    };
    const revision = await share(1, "view");
    const route = `/${slug}/documents/${doc.id}`;
    const content = async () => (await api.cortexRequest(path + "/content")).body;
    await page.goto(route);
    const editor = page.locator("[data-document-body] .tiptap").first();
    const embed = editor.locator('[data-type="saved-view"]');
    await expect(editor).toContainText("Reading notes", { timeout: 30000 });
    const order = () => editor.evaluate(el => Array.from(el.children)
      .filter(node => node.textContent || node.querySelector('[data-type="saved-view"]'))
      .map(node => node.querySelector('[data-type="saved-view"]') ? "view" : node.textContent === "Reading notes" ? "initial" : node.textContent === "Reading notes 已核对" ? "edited" : "other"));
    const storedOrder = (body: string) => body.trim().split(/\n\n+/).map(block => {
      if (block === marker) return "view";
      if (block === "Reading notes") return "initial";
      if (block === "Reading notes 已核对") return "edited";
      return "other";
    });
    const submissions: string[] = [];
    page.on("request", r => {
      if (r.url().endsWith(path + "/content/commit") && r.method() === "POST") {
        const body = r.postDataJSON().body;
        submissions.push(body);
        console.log("SUBMIT", JSON.stringify(storedOrder(body)));
      }
    });
    await editor.getByText("Reading notes").click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    // A split at the start also puts the caret at offset zero in the second paragraph.
    const { selection, splitOrder } = await editor.evaluate(el => {
      const cursor = window.getSelection();
      const selection = {
        collapsed: cursor?.isCollapsed,
        offset: cursor?.anchorOffset,
        afterText: el.children[1]?.contains(cursor?.anchorNode ?? null),
      };
      const splitOrder = Array.from(el.children, node => {
        if (node.tagName !== "P") return "other";
        if (node.textContent === "Reading notes") return "initial";
        if (node.textContent === "" && !node.querySelector(":not(br)")) return "empty";
        return "other";
      });
      return { selection, splitOrder };
    });
    console.log("CARET", JSON.stringify(selection));
    console.log("SPLIT", JSON.stringify(splitOrder));
    expect(selection).toEqual({ collapsed: true, offset: 0, afterText: true });
    expect(splitOrder).toEqual(["initial", "empty"]);
    await page.keyboard.type("/view");
    await page.getByRole("button", { name: /^\/view/ }).click();
    const dialog = page.getByRole("dialog", { name: "Choose a view to embed" });
    await dialog.getByText(source, { exact: true }).click();
    await dialog.getByText(title, { exact: true }).click();
    await expect(dialog.getByTestId("insert-view-preview")).toHaveText(marker);
    await dialog.getByRole("button", { name: "Insert", exact: true }).click();
    await expect(embed).toBeVisible();
    const insertedOrder = await order();
    console.log("INSERT", JSON.stringify(insertedOrder));
    expect(insertedOrder).toEqual(["initial", "view"]);
    await expect(embed).toContainText(record, { timeout: 30000 });
    const logReadBack = (phase: string, body: string) => console.log("READBACK", JSON.stringify({
      phase, order: storedOrder(body), matches: submissions.at(-1) === body,
    }));
    await expect.poll(async () => (await content()).body).toContain(marker);
    const inserted = await content();
    logReadBack("insert", inserted.body);
    expect(submissions.at(-1)?.trim()).toBe("Reading notes\n\n" + marker);
    expect(inserted.body).toBe(submissions.at(-1));
    await editor.getByText("Reading notes").click();
    await page.keyboard.press("End");
    await page.keyboard.insertText(" 已核对");
    await expect.poll(async () => (await content()).body).toContain("已核对");
    const saved = await content();
    logReadBack("edit", saved.body);
    expect(saved.version).toBe(inserted.version + 1);
    expect(saved.body.trim()).toBe("Reading notes 已核对\n\n" + marker);
    expect(saved.body).toBe(submissions.at(-1));
    await page.reload();
    await expect(embed).toContainText(record, { timeout: 30000 });
    const reopened = await order();
    console.log("ORDER", JSON.stringify({ insertedOrder, submissionMatches: true, readBack: true, reopened }));
    expect(reopened).toEqual(["edited", "view"]);
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    await page.getByRole("button", { name: new RegExp(`^v${inserted.version} ·`) }).click();
    const history = page.getByRole("region", { name: "Version preview" });
    await expect(history).toContainText("Reading notes");
    await expect(history).not.toContainText(record);
    await expect(history).toContainText(marker);
    await expect(history).not.toContainText("已核对");
    await page.getByRole("button", { name: "Back to document", exact: true }).click();
    await context.addInitScript(token => localStorage.setItem("multica_token", token!), reader.getToken());
    const viewer = await context.newPage();
    await viewer.goto(route);
    const area = viewer.locator("[data-document-body]");
    await expect(area).toContainText("已核对", { timeout: 30000 });
    await expect(area).toContainText(marker);
    await expect(area.locator('[contenteditable="true"]')).toHaveCount(0);
    await expect(area).not.toContainText(record);
    expect((await reader.cortexRequest(endpoint)).status).toBe(404);
    await share(revision, "edit");
    await viewer.reload();
    const shared = area.locator('[data-type="saved-view"]');
    const unavailable = async (node: typeof shared) => {
      await expect(node).toContainText("View unavailable", { timeout: 30000 });
      await expect(node).not.toContainText(title);
      await expect(node).not.toContainText(record);
      await expect(node.getByText("Live", { exact: true })).toHaveCount(0);
    };
    await unavailable(shared);
    let viewRevision = view.body.revision;
    const visibility = async (visibility: "private" | "workspace") => {
      const result = await api.cortexRequest(endpoint, "PATCH", { visibility, expected_revision: viewRevision });
      expect(result.status).toBe(200);
      viewRevision = result.body.revision;
    };
    await visibility("workspace");
    expect((await reader.cortexRequest(endpoint)).status).toBe(404);
    const acl = `/api/collections/${collection.id}/access`;
    const ownerAccess = await api.cortexRequest(acl);
    expect(ownerAccess.status).toBe(200);
    const grant = await api.cortexRequest(acl, "PUT", {
      scope: "private", scope_role: "view", expected_revision: ownerAccess.body.revision,
      collaborators: [{ user_id: identity.user.id, role: "view" }],
    });
    expect(grant.status).toBe(200);
    expect((await reader.cortexRequest(endpoint)).status).toBe(200);
    await viewer.reload();
    const rail = viewer.getByRole("complementary", { name: "Document details" });
    await rail.getByRole("tab", { name: "Backlinks" }).click();
    await expect(rail).toContainText(title);
    await expect(shared).toContainText(record, { timeout: 30000 });
    await expect(shared.getByText("Live", { exact: true })).toBeVisible();
    await visibility("private");
    await expect(rail).toContainText("View unavailable", { timeout: 15000 });
    await expect(rail).not.toContainText(title);
    await expect(rail.getByText("Live view", { exact: true })).toHaveCount(0);
    await unavailable(shared);
    expect((await reader.cortexRequest(endpoint)).status).toBe(404);
    await viewer.screenshot({ path: info.outputPath("view-unavailable.png"), animations: "disabled" });
    await visibility("workspace");
    await expect(shared).toContainText(record, { timeout: 30000 });
    await expect(rail).toContainText(title);
    expect((await api.cortexRequest(endpoint, "DELETE")).status).toBe(204);
    cleanupView = "";
    await unavailable(embed);
    await expect(rail).toContainText("View unavailable", { timeout: 15000 });
    await unavailable(shared);
    expect(await content()).toMatchObject({ body: saved.body, version: saved.version });
  } finally {
    await context.close();
    if (cleanupView) await api.cortexRequest(cleanupView, "DELETE");
    await reader.cleanup();
    await api.cleanup();
  }
});
