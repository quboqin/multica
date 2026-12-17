import { randomUUID } from "node:crypto";
import { expect, type Locator, type Page } from "@playwright/test";
import { documentBlock, documentFence, documentSourceHeader, parseDocumentSource } from "../packages/core/documents/source";
import { readSheet } from "../packages/core/documents/sheet";
import type { TestApiClient } from "./fixtures";

export async function createColumnSheet(api: TestApiClient) {
  const doc = await api.createIssue("Column calculation", { kind: "doc" });
  const path = `/api/documents/${doc.id}`;
  const base = (await api.cortexRequest(path + "/content")).body;
  const sheetId = randomUUID(), layoutId = randomUUID();
  const left = randomUUID(), right = randomUUID();
  const header = documentSourceHeader + "\n\n";
  const neighbor = header + documentBlock(randomUUID(), "Budget notes");
  const sheet = {
    schemaVersion: 1, id: sheetId, rows: ["row"], columns: ["cost", "total"],
    cells: { "row:cost": { type: "number", value: 2 }, "row:total": { formula: "=A1+3", styleId: "money" } },
    styles: { money: { numberFormat: "$0.00" } },
  };
  const layout = {
    schemaVersion: 1, id: layoutId,
    columns: [
      { id: left, body: neighbor },
      { id: right, body: header + documentBlock(sheetId, documentFence("multica-sheet", JSON.stringify(sheet))) },
    ],
  };
  const body = header + documentBlock(layoutId, documentFence("multica-columns", JSON.stringify(layout)));
  const seed = await api.cortexRequest(path + "/content/commit", "POST", {
    mutation_id: randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
    body, document_format: 1,
  });
  expect(seed.status).toBe(200);
  const version: number = base.version + 1;
  expect(seed.body.version).toBe(version);
  return { doc, path, sheetId, layoutId, left, right, neighbor, body, version };
}

type ColumnSheet = Awaited<ReturnType<typeof createColumnSheet>>;

export async function expectColumnSheet(area: Locator, id: string, moved: boolean) {
  const columns = area.locator(".document-column");
  await expect(columns).toHaveCount(2, { timeout: 30000 });
  await expect(columns.nth(moved ? 1 : 0)).toContainText("Budget notes");
  const sheet = columns.nth(moved ? 0 : 1).locator(`[data-native-sheet="${id}"]`);
  const cell = sheet.locator(`[data-cell-address="${moved ? "B2" : "B1"}"]`);
  await expect(cell).toHaveText(moved ? "$9.00" : "$5.00");
  await expect(cell).toHaveAttribute("data-document-row", "row");
  await expect(cell).toHaveAttribute("data-document-column", "total");
}

export async function editColumnSheetOffline(page: Page, api: TestApiClient, fixture: ColumnSheet) {
  const { path, sheetId, layoutId, left, right, neighbor, body, version } = fixture;
  const editor = page.locator("[data-document-body] .tiptap");
  const sheet = editor.locator(`[data-native-sheet="${sheetId}"]`);
  await expectColumnSheet(editor, sheetId, false);
  const context = page.context();
  function checkSource(source: string) {
    const layout = parseDocumentSource(source).blocks.find(block => block.id === layoutId)!;
    expect(layout.columns!.map(column => column.id)).toEqual([right, left]);
    expect(layout.columns![1]!.body).toBe(neighbor);
    const block = layout.columns![0]!.source.blocks.find(item => item.id === sheetId)!;
    const model = readSheet(block.payload!);
    expect(model.rows).toEqual([expect.any(String), "row"]);
    expect(model.columns).toEqual(["cost", "total"]);
    expect(model.cells["row:total"]).toMatchObject({ formula: "=A2+7", styleId: "money" });
    expect(model.styles.money?.numberFormat).toBe("$0.00");
  }
  await context.setOffline(true);
  try {
    await sheet.locator('[data-cell-address="B1"]').click();
    await sheet.getByLabel("Cell B1", { exact: true }).fill("=A1+7");
    await sheet.getByRole("button", { name: "Row above", exact: true }).click();
    await page.getByRole("button", { name: "Move column 2 left", exact: true }).click();
    await expect(editor.locator(".document-column").first().locator("[data-native-sheet]")).toBeVisible();
    await expect(sheet.getByRole("status")).toContainText("Pending calculation");
    await expect(sheet.locator('[data-cell-address="B2"]')).toHaveText("$5.00");
    await sheet.locator('[data-cell-address="B2"]').click();
    await expect(sheet.getByLabel("Cell B2", { exact: true })).toHaveValue("=A2+7");
    await expect(page.getByText("Saved locally · not yet synced", { exact: true })).toBeVisible();
    await expect(async () => {
      const draft = await page.evaluate(docId => {
        const entry = Object.entries(localStorage).find(([key]) =>
          key.startsWith("document-draft:1:") && key.includes(docId),
        );
        return entry && JSON.parse(entry[1]).body;
      }, fixture.doc.id);
      expect(draft).toBeTruthy();
      checkSource(draft);
    }).toPass({ timeout: 5000 });
    expect((await api.cortexRequest(path + "/content")).body).toMatchObject({ body, version });
  } finally {
    await context.setOffline(false);
  }
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect(sheet.getByRole("status")).toHaveText("Calculated from saved content");
  await expectColumnSheet(editor, sheetId, true);
  const saved = (await api.cortexRequest(path + "/content")).body;
  expect(saved.version).toBe(version + 1);
  expect(saved.sheets[sheetId].cells["row:total"].display).toBe("$9.00");
  checkSource(saved.body);
  await page.reload();
  await expectColumnSheet(editor, sheetId, true);
  await page.getByRole("tab", { name: "Versions", exact: true }).click();
  await page.getByRole("button", { name: new RegExp(`^v${version} ·`) }).click();
  await expectColumnSheet(page.getByRole("region", { name: "Version preview" }), sheetId, false);
  const old = (await api.cortexRequest(path + "/versions/" + version)).body;
  expect(old.body).toBe(body);
  expect(old.sheets[sheetId].cells["row:total"].display).toBe("$5.00");
  return { body: saved.body, version: saved.version, document_revision: saved.document_revision };
}
