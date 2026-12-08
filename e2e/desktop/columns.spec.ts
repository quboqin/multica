import { expect, test } from "./fixtures";
import { parseDocumentSource } from "../../packages/core/documents/source";

test("edits, reorders and reopens native columns in desktop editor and saved history", async ({
  desktop,
}, info) => {
  const { page, api } = desktop;
  test.setTimeout(180000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  {
    const doc = await api.createIssue("Native columns", {
      kind: "doc",
      description: "Intro paragraph",
    });
    await desktop.openDocument(doc.id);
    await page
      .getByRole("button", { name: "Insert columns", exact: true })
      .click({ timeout: 60000 });
    const columns = page.locator(".tiptap .document-column");
    await expect(columns).toHaveCount(2);
    await columns.nth(0).locator("p").first().fill("Left column original");
    await columns.nth(1).locator("p").first().fill("Right column original");
    await columns.nth(1).locator("p").first().press("Tab");
    await expect
      .poll(
        async () =>
          (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body
            .body,
      )
      .toContain("Right column original");
    const saved = (await api.cortexRequest(`/api/documents/${doc.id}/content`))
      .body;
    const source = parseDocumentSource(saved.body);
    const before = source.blocks.find((b) => b.columns)!.columns!;
    const rects = await columns.evaluateAll((nodes) =>
      nodes.map((n) => {
        const r = n.getBoundingClientRect();
        return { x: r.x, y: r.y, width: r.width };
      }),
    );
    expect(rects.every((rect) => rect.width > 0)).toBe(true);
    expect(
      rects[1]!.x > rects[0]!.x + rects[0]!.width || rects[1]!.y > rects[0]!.y,
    ).toBe(true);
    await page
      .getByRole("button", { name: "Move column 2 left", exact: true })
      .click();
    await expect(columns.nth(0)).toContainText("Right column original");
    await expect
      .poll(
        async () =>
          parseDocumentSource(
            (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body
              .body,
          ).blocks.find((b) => b.columns)!.columns![0]!.id,
      )
      .toBe(before[1]!.id);
    await columns.nth(1).locator("p").first().fill("Left column edited");
    await columns.nth(1).locator("p").first().press("Tab");
    await expect
      .poll(
        async () =>
          (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body
            .body,
      )
      .toContain("Left column edited");
    await page.reload();
    await expect(columns.nth(0)).toContainText("Right column original", {
      timeout: 20000,
    });
    await expect(columns.nth(1)).toContainText("Left column edited");
    await page.screenshot({
      path: info.outputPath("desktop-columns-editor.png"),
    });
    await page.getByRole("tab", { name: /Versions/ }).click();
    await page
      .getByRole("button", { name: new RegExp(`^v${saved.version} ·`) })
      .click();
    await expect(
      page
        .locator(".document-column")
        .filter({ hasText: "Left column original" }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Restore this version", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Confirm restore", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Confirm restore", exact: true }),
    ).not.toBeVisible();
    await page
      .getByRole("button", { name: "Back to document", exact: true })
      .click();
    await expect(columns.nth(0)).toContainText("Left column original");
    await expect(columns.nth(1)).toContainText("Right column original");
    expect(
      (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body,
    ).toBe(saved.body);
    await columns.nth(0).locator("p").first().click();
    await page
      .getByRole("button", { name: "Insert columns", exact: true })
      .click();
    await expect(columns).toHaveCount(4);
    const nested = page.locator(".tiptap .document-column .document-column");
    const nestedBounds = await nested.evaluateAll((nodes) =>
      nodes.map((n) => {
        const r = n.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom };
      }),
    );
    expect(nestedBounds[1]!.top).toBeGreaterThanOrEqual(
      nestedBounds[0]!.bottom,
    );
    await nested.nth(0).locator("p").first().fill("Nested column");
    await nested.nth(0).locator("p").first().click();
    await page
      .getByRole("button", { name: "Insert calculation sheet", exact: true })
      .click();
    const sheet = nested.nth(0).locator("[data-native-sheet]");
    await expect(sheet).toBeVisible();
    await sheet.locator('[data-cell-address="A1"]').click();
    await sheet.getByLabel("Cell A1", { exact: true }).fill("=2+3");
    await sheet.getByLabel("Cell A1", { exact: true }).press("Tab");
    await expect(sheet.locator('[data-cell-address="A1"]')).toHaveText("5");
    await page.reload();
    await expect(nested.nth(0)).toContainText("Nested column");
    await expect(sheet.locator('[data-cell-address="A1"]')).toHaveText("5");
    await page.screenshot({
      path: info.outputPath("desktop-columns-nested-sheet.png"),
    });
    expect(errors).toEqual([]);
  }
});
