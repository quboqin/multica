import { test, expect } from "./fixtures";
import { basename, resolve } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createMixedExportFixture } from "../document-export-fixture";

type Download = { name: string; state: string };
type DownloadState = { documentDownloads?: Download[] };

test("desktop exports five diagrams and nested columns and prints the complete source", async ({ desktop }, info) => {
  const { api, page, app } = desktop;
  expect(process.env.OFFICE_PREVIEW_URL, "Private Office converter is required").toBeTruthy();
  expect(process.env.PLANTUML_URL, "Private PlantUML converter is required").toBeTruthy();
  const { doc, body } = await createMixedExportFixture(api);
  const current = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
  const saved = await api.cortexRequest(`/api/documents/${doc.id}/content/commit`, "POST", {
    mutation_id: crypto.randomUUID(), body, document_format: 1,
    base_version: current.version, expected_document_revision: current.document_revision,
  });
  expect(saved.status).toBe(200);
  await desktop.openDocument(doc.id);
  await expect(page.locator("[data-document-body]").first()).toContainText("全部正文");
  await expect(page.getByRole("img", { name: "PlantUML", exact: true }).first()).toBeVisible({ timeout: 30000 });
  await expect(page.locator("[data-native-sheet]").first()).toBeVisible();
  await page.screenshot({ path: info.outputPath("desktop-mixed-document.png") });
  const folder = resolve(info.outputPath("downloads"));
  mkdirSync(folder, { recursive: true });
  await app.evaluate(({ BrowserWindow, app }, folder) => {
    const state = app as typeof app & DownloadState;
    state.documentDownloads = [];
    BrowserWindow.getAllWindows()[0].webContents.session.on("will-download", (_event, item) => {
      const record = { name: item.getFilename(), state: "started" };
      state.documentDownloads!.push(record);
      item.setSavePath(folder + "/" + item.getFilename().split(/[\\/]/).at(-1));
      item.on("done", (_event, state) => { record.state = state; });
    });
  }, folder);
  for (const [label, extension] of [["DOCX", "docx"], ["Markdown ZIP", "zip"], ["PDF", "pdf"]]) {
    await page.getByRole("button", { name: "Export document", exact: true }).click();
    await page.getByRole("button", { name: label, exact: true }).click();
    await expect.poll(() => app.evaluate(({ app }, extension) =>
      (app as typeof app & DownloadState).documentDownloads?.find(d => d.name.endsWith("." + extension))?.state,
    extension), { timeout: 90000 }).toBe("completed");
    const name = await app.evaluate(({ app }, extension) =>
      (app as typeof app & DownloadState).documentDownloads!.find(d => d.name.endsWith("." + extension))!.name,
    extension);
    const bytes = readFileSync(resolve(folder, basename(name)));
    expect(bytes.subarray(0, extension === "pdf" ? 5 : 2).toString()).toBe(extension === "pdf" ? "%PDF-" : "PK");
    expect(bytes.length).toBeGreaterThan(1000);
    writeFileSync(info.outputPath("mixed." + extension), bytes);
    await expect(page.getByRole("dialog")).toBeHidden();
  }
  const pdf = await app.evaluate(async ({ BrowserWindow }) =>
    (await BrowserWindow.getAllWindows()[0].webContents.printToPDF({ printBackground: true })).toString("base64"));
  writeFileSync(info.outputPath("mixed-print.pdf"), Buffer.from(pdf, "base64"));
  await expect(page.locator("[data-native-sheet]").first()).toBeVisible();
  const after = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
  expect(after.body).toBe(body);
  expect(after.version).toBe(saved.body.version);
});
