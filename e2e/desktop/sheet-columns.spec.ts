import { expect, test } from "./fixtures";
import { createColumnSheet, editColumnSheetOffline, expectColumnSheet } from "../document-sheet-columns";

test.use({ recordDesktop: false, trace: "off" });

test("desktop reconnects a reordered sheet and keeps the original calculation in history", async ({ desktop }) => {
  const { api, page } = desktop;
  const fixture = await createColumnSheet(api);
  await desktop.openDocument(fixture.doc.id);
  const saved = await editColumnSheetOffline(page, api, fixture);
  await page.getByRole("button", { name: "Restore this version", exact: true }).click();
  await page.getByRole("button", { name: "Confirm restore", exact: true }).click();
  await expect(page.getByRole("button", { name: "Confirm restore", exact: true })).toBeHidden();
  await page.getByRole("button", { name: "Back to document", exact: true }).click();
  await expectColumnSheet(page.locator("[data-document-body] .tiptap"), fixture.sheetId, false);
  const restored = (await api.cortexRequest(fixture.path + "/content")).body;
  expect(restored).toMatchObject({ body: fixture.body, version: saved.version + 1 });
  const intermediate = await api.cortexRequest(fixture.path + "/versions/" + saved.version);
  expect(intermediate.status).toBe(200);
  expect(intermediate.body.body).toBe(saved.body);
  expect(intermediate.body.sheets[fixture.sheetId].cells["row:total"].display).toBe("$9.00");
});
