import { expect, test } from "./fixtures";
import { TestApiClient } from "../fixtures";

test("keeps drafts through edit downgrade, revoked copy and reload, then saves a private copy", async ({
  desktop,
}, info) => {
  const { page: viewer, app, api: owner, slug } = desktop;
  const context = app.context();
  test.setTimeout(180000);
  const reader = new TestApiClient();
  const identity = await reader.login(
    `readonly-draft-${Date.now()}@multica.ai`,
    "Draft collaborator",
  );
  let copyId: string | undefined;
  try {
    const doc = await owner.createIssue("Draft permission change", {
      kind: "doc",
      description: "Saved source",
    });
    await owner.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
    reader.setWorkspaceId(doc.workspace_id);
    reader.setWorkspaceSlug(slug);
    await reader.markUserOnboarded();
    let revision = 1;
    const share = async (role: "edit" | "view" | null) => {
      const response = await owner.cortexRequest(
        `/api/documents/${doc.id}/access`,
        "PUT",
        {
          scope: "private",
          scope_role: "view",
          expected_revision: revision++,
          collaborators: role ? [{ user_id: identity.user.id, role }] : [],
        },
      );
      expect(response.status).toBe(200);
    };
    await share("edit");
    await viewer.evaluate((token) => {
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, reader.getToken());
    const errors: string[] = [];
    viewer.on("pageerror", (error) => errors.push(error.message));
    await viewer.reload();
    await expect(
      viewer.getByRole("button", { name: "New Issue", exact: true }).first(),
    ).toBeVisible();
    await desktop.openDocument(doc.id);
    const reloadDocument = async () => {
      await viewer.reload();
      await expect(viewer.locator(`[data-document-owner="${doc.id}"]`)).toBeVisible();
    };
    const editor = viewer
      .locator('[data-document-body] [contenteditable="true"]')
      .first();
    await expect(editor).toContainText("Saved source", { timeout: 60000 });
    await context.setOffline(true);
    await editor.fill("Offline retained text");
    await editor.press("Tab");
    await expect(
      viewer.getByText("Saved locally · not yet synced", { exact: true }),
    ).toBeVisible();
    await share("view");
    await context.setOffline(false);
    await reloadDocument();
    expect(
      await viewer.evaluate(
        (token) => localStorage.getItem("multica_token") === token,
        reader.getToken(),
      ),
    ).toBe(true);
    await expect(
      viewer.locator('[data-document-body] [contenteditable="true"]'),
    ).toHaveCount(0);
    await viewer
      .getByRole("button", { name: /^Recover local drafts / })
      .first()
      .click();
    await expect(
      viewer.locator("pre").filter({ hasText: "Offline retained text" }),
    ).toBeVisible();
    await expect(
      viewer.getByRole("button", { name: "Save merged draft", exact: true }),
    ).toHaveCount(0);
    await viewer.screenshot({
      path: info.outputPath("desktop-readonly-draft.png"),
    });
    await viewer.route(
      `**/api/documents/${doc.id}/copies`,
      async (route) => {
        await share(null);
        await route.continue();
      },
      { times: 1 },
    );
    const rejected = viewer.waitForResponse((response) =>
      response.url().endsWith(`/documents/${doc.id}/copies`),
    );
    await viewer
      .getByRole("button", { name: "Save private copy", exact: true })
      .click();
    expect((await rejected).status()).toBe(404);
    await share("view");
    await reloadDocument();
    await viewer
      .getByRole("button", { name: /^Recover local drafts / })
      .last()
      .click();
    const copyResponse = viewer.waitForResponse((response) =>
      response.url().endsWith(`/documents/${doc.id}/copies`),
    );
    await viewer
      .getByRole("button", { name: /^(Retry private copy|Save private copy)$/ })
      .click();
    const response = await copyResponse;
    expect(response.status()).toBe(201);
    copyId = (await response.json()).id;
    await expect(
      viewer.locator(`[data-document-owner="${copyId}"]`),
    ).toBeVisible({ timeout: 20000 });
    await expect(viewer.locator("[data-document-body]")).toContainText(
      "Offline retained text",
    );
    expect(
      (await owner.cortexRequest(`/api/documents/${doc.id}/content`)).body.body,
    ).toBe("Saved source");
    expect(
      (await reader.cortexRequest(`/api/documents/${copyId}/access`)).body
        .scope,
    ).toBe("private");
    await viewer.screenshot({
      path: info.outputPath("desktop-readonly-copy.png"),
    });
    expect(errors).toEqual([]);
  } finally {
    await context.setOffline(false);
    if (copyId) await reader.deleteIssue(copyId);
    await reader.cleanup();
  }
});
