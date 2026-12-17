import { test, expect } from "./fixtures";

test("desktop sheet keeps offline edits, recalculates and restores a saved version", async ({
  desktop,
}, info) => {
  const { page, api, app } = desktop;
  const doc = await api.createIssue("Desktop calculation", {
    kind: "doc",
    description: "Quarterly plan",
  });
  await desktop.openDocument(doc.id);
  await page
    .getByRole("button", { name: "Insert calculation sheet", exact: true })
    .click();
  const sheet = page.locator("[data-native-sheet]:visible");
  await sheet.getByLabel("Cell A1", { exact: true }).fill("2");
  await sheet.locator('[data-cell-address="B1"]').click();
  await sheet.getByLabel("Cell B1", { exact: true }).fill("=A1+3");
  const calculated = sheet.getByText("Calculated from saved content", {
    exact: true,
  });
  await expect(sheet.locator('[data-cell-address="B1"]')).toHaveText("5");
  await expect(calculated).toBeVisible();
  const original = (await api.cortexRequest(`/api/documents/${doc.id}/content`))
    .body;
  const id = await sheet.getAttribute("data-native-sheet");
  try {
    await app.context().setOffline(true);
    await sheet.locator('[data-cell-address="A1"]').click();
    await sheet.getByLabel("Cell A1", { exact: true }).fill("4");
    await expect(sheet.getByRole("status")).toContainText(
      "Pending calculation",
    );
    await expect(sheet.locator('[data-cell-address="B1"]')).toHaveText("5");
    await expect(
      page.getByText("Saved locally · not yet synced", { exact: true }),
    ).toBeVisible();
    expect(
      (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body,
    ).toBe(original.body);
  } finally {
    await app.context().setOffline(false);
  }
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(sheet.locator('[data-cell-address="B1"]')).toHaveText("7");
  await sheet.getByRole("button", { name: "Row above", exact: true }).click();
  await sheet.locator('[data-cell-address="B2"]').click();
  await expect(sheet.getByLabel("Cell B2", { exact: true })).toHaveValue(
    "=A2+3",
  );
  await expect(calculated).toBeVisible();
  await page.reload();
  await expect(sheet).toHaveAttribute("data-native-sheet", id!);
  await expect(sheet.locator('[data-cell-address="B2"]')).toHaveText("7");
  await page.getByRole("tab", { name: "Versions", exact: true }).click();
  await page
    .getByRole("button", { name: new RegExp(`^v${original.version} ·`) })
    .click();
  await expect(sheet.locator('[data-cell-address="B1"]')).toHaveText("5");
  await page
    .getByRole("button", { name: "Restore this version", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Confirm restore", exact: true })
    .click();
  await expect(
    page.getByRole("button", { name: "Confirm restore", exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Back to document", exact: true })
    .click();
  await expect(sheet.locator('[data-cell-address="B1"]')).toHaveText("5");
  expect(
    (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body,
  ).toBe(original.body);
  await page.screenshot({ path: info.outputPath("desktop-sheet-history.png") });
});

test("desktop conflict cancellation and replacement preserve the draft across another writer", async ({
  desktop,
}, info) => {
  const { page, api, app } = desktop;
  const doc = await api.createIssue("Desktop conflict", {
    kind: "doc",
    description: "Original paragraph",
  });
  const commit = async (body: string) => {
    const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`))
      .body;
    const response = await api.cortexRequest(
      `/api/documents/${doc.id}/content/commit`,
      "POST",
      {
        mutation_id: crypto.randomUUID(),
        body,
        document_format: 0,
        base_version: base.version,
        expected_document_revision: base.document_revision,
      },
    );
    expect(response.status).toBe(200);
    return response.body;
  };
  await desktop.openDocument(doc.id);
  const editor = page
    .locator('[data-document-body] [contenteditable="true"]')
    .first();
  await expect(editor).toContainText("Original paragraph");
  let firstRemote;
  try {
    await app.context().setOffline(true);
    await editor.fill("Local paragraph");
    await editor.press("Tab");
    await expect(
      page.getByText("Saved locally · not yet synced", { exact: true }),
    ).toBeVisible();
    firstRemote = await commit("Remote paragraph");
  } finally {
    await app.context().setOffline(false);
  }
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  const replace = page.getByRole("button", {
    name: "Replace with draft",
    exact: true,
  });
  await replace.click();
  const dialog = page.getByRole("alertdialog");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(editor).toContainText("Local paragraph");
  await replace.click();
  await expect(dialog).toContainText(`v${firstRemote.version}`);
  const secondRemote = await commit(
    "Remote paragraph\n\nA later independent paragraph",
  );
  await dialog
    .getByRole("button", { name: "Confirm replacement", exact: true })
    .click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  expect(
    (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body,
  ).toBe(secondRemote.body);
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await page
    .getByRole("button", { name: "Compare latest version", exact: true })
    .click();
  await expect(
    page.locator("pre").filter({ hasText: "A later independent paragraph" }),
  ).toBeVisible();
  await replace.click();
  await dialog
    .getByRole("button", { name: "Confirm replacement", exact: true })
    .click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  expect(
    (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body,
  ).toBe("Local paragraph");
  await page.getByRole("tab", { name: "Versions", exact: true }).click();
  await page.getByRole("switch", { name: "Compare saved versions" }).click();
  await page
    .getByLabel("Left version", { exact: true })
    .selectOption(String(firstRemote.version));
  await page
    .getByLabel("Right version", { exact: true })
    .selectOption(String(secondRemote.version));
  const comparison = page.getByRole("region", { name: "Version comparison" });
  await expect(comparison).toContainText("A later independent paragraph");
  await expect(comparison).not.toContainText("Local paragraph");
  await expect(
    comparison.getByText("Not present in this version", { exact: true }),
  ).toBeVisible();
  await comparison
    .getByRole("button", { name: "Next difference", exact: true })
    .click();
  await page.screenshot({
    path: info.outputPath("desktop-conflict-history.png"),
  });
});

for (const kind of ["flowchart", "uml"] as const) {
  test(`desktop ${kind} keeps offline source and stable comment targets`, async ({
    desktop,
  }, info) => {
    const { page, api, app } = desktop;
    const doc = await api.createIssue(`Desktop ${kind}`, {
      kind: "doc",
      description: "Diagram review",
    });
    await desktop.openDocument(doc.id);
    await page
      .getByRole("button", {
        name: kind === "uml" ? "Insert UML diagram" : "Insert flowchart",
        exact: true,
      })
      .click();
    const canvas = page.locator(`[data-native-diagram="${kind}"]:visible`);
    const shape = kind === "uml" ? "Class" : "Rectangle";
    await canvas.getByRole("button", { name: shape, exact: true }).click();
    await expect(canvas.locator(".react-flow__node")).toHaveCount(1);
    await canvas.getByRole("button", { name: shape, exact: true }).click();
    await canvas
      .getByRole("button", { name: "Fit diagram", exact: true })
      .click();
    const first = canvas.locator(".react-flow__node").first();
    await first.click();
    await canvas.getByLabel("Label", { exact: true }).fill("客户 User");
    if (kind === "uml") {
      await canvas.getByLabel("Fields", { exact: true }).fill("+ name: string");
      await canvas.getByLabel("Methods", { exact: true }).fill("+ run(): void");
      await canvas
        .getByLabel("Relationship", { exact: true })
        .selectOption("inheritance");
    }
    await first
      .locator(".react-flow__handle-right")
      .dragTo(
        canvas
          .locator(".react-flow__node")
          .nth(1)
          .locator(".react-flow__handle-left"),
      );
    await expect(canvas.locator(".react-flow__edge")).toHaveCount(1);
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    const original = (
      await api.cortexRequest(`/api/documents/${doc.id}/content`)
    ).body;
    try {
      await app.context().setOffline(true);
      await first.click();
      await canvas
        .getByLabel("Label", { exact: true })
        .fill("Offline review target");
      await expect(
        page.getByText("Saved locally · not yet synced", { exact: true }),
      ).toBeVisible();
      expect(
        (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body,
      ).toBe(original.body);
    } finally {
      await app.context().setOffline(false);
    }
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    await page.reload();
    await expect(first).toContainText("Offline review target");
    await first.click();
    await page
      .getByRole("button", { name: "Comment on selection", exact: true })
      .click();
    await expect(
      page.locator('[data-document-anchor-draft="diagram"]'),
    ).toBeVisible();
    const shell = page.getByTestId("comment-composer-shell");
    if (await shell.isVisible()) await shell.click();
    const composer = page.locator('[data-mc="comment-composer"] .ProseMirror');
    await composer.fill("Desktop diagram review");
    await composer.press("ControlOrMeta+Enter");
    const anchor = page.locator('[data-document-comment-anchor="diagram"]');
    await expect(anchor).toHaveCount(1);
    await anchor
      .getByRole("button", { name: "Locate source", exact: true })
      .click();
    const roots = (await api.cortexRequest(`/api/issues/${doc.id}/comments`))
      .body;
    const root = roots.find(
      (c: { document_anchor?: { kind: string } }) =>
        c.document_anchor?.kind === "diagram",
    );
    expect(root.document_anchor.location.valid).toBe(true);
    expect(root.document_anchor.target.element_id).toBeTruthy();
    const reply = await api.cortexRequest(
      `/api/issues/${doc.id}/comments`,
      "POST",
      { parent_id: root.id, content: "Desktop inherited reply" },
    );
    expect(reply.status).toBe(201);
    await page.screenshot({
      path: info.outputPath(`desktop-${kind}-anchor.png`),
    });
    await first.click();
    await canvas
      .getByRole("button", { name: "Delete selected", exact: true })
      .click();
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    await page.reload();
    await expect(
      anchor.getByRole("button", { name: "Locate source", exact: true }),
    ).toBeDisabled();
    await expect(
      page.getByText("Desktop inherited reply", { exact: true }),
    ).toBeVisible();
  });
}
