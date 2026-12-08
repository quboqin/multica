import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { createTestApi } from "./helpers";
import { createMixedExportFixture } from "./document-export-fixture";

test.use({
  viewport: { width: 1440, height: 1000 },
  actionTimeout: 20000,
  screenshot: "only-on-failure",
});

test("exports five graphic types and nested columns through the product page", async ({
  page,
}, info) => {
  test.setTimeout(240000);
  test.skip(
    !process.env.OFFICE_PREVIEW_URL || !process.env.PLANTUML_URL,
    "Mixed graphics require private Office and PlantUML converters",
  );
  const api = await createTestApi();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const workspace = (await api.getWorkspaces())[0]!;
    await page.addInitScript((token) => {
      if (window.top !== window) return;
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, api.getToken());
    const { doc, body } = await createMixedExportFixture(api);
    const current = (
      await api.cortexRequest(`/api/documents/${doc.id}/content`)
    ).body;
    const saved = await api.cortexRequest(
      `/api/documents/${doc.id}/content/commit`,
      "POST",
      {
        mutation_id: crypto.randomUUID(),
        body,
        document_format: 1,
        base_version: current.version,
        expected_document_revision: current.document_revision,
      },
    );
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    await page.goto(`/${workspace.slug}/documents/${doc.id}`);
    await expect(page.locator("[data-document-body]").first()).toContainText(
      "全部正文",
      { timeout: 60000 },
    );
    await expect(
      page.getByRole("img", { name: "PlantUML", exact: true }).first(),
    ).toBeVisible({ timeout: 30000 });
    for (const [label, extension] of [
      ["DOCX", "docx"],
      ["Markdown ZIP", "zip"],
      ["PDF", "pdf"],
    ]) {
      await page
        .getByRole("button", { name: "Export document", exact: true })
        .click();
      const download = page.waitForEvent("download", { timeout: 120000 });
      await page.getByRole("button", { name: label, exact: true }).click();
      const file = await download;
      const output = info.outputPath("mixed." + extension);
      await file.saveAs(output);
      await file.saveAs(".artifacts/MAGI-77/mixed-product." + extension);
      const bytes = readFileSync(output);
      expect(bytes.subarray(0, extension === "pdf" ? 5 : 2).toString()).toBe(
        extension === "pdf" ? "%PDF-" : "PK",
      );
      expect(bytes.length).toBeGreaterThan(1000);
      await expect(page.getByRole("dialog")).toBeHidden();
    }
    await page.screenshot({
      path: ".artifacts/MAGI-77/mixed-product-page.png",
      animations: "disabled",
    });
    const after = (await api.cortexRequest(`/api/documents/${doc.id}/content`))
      .body;
    expect(after.body).toBe(body);
    expect(after.version).toBe(saved.body.version);
    expect(errors).toEqual([]);
  } finally {
    await api.cleanup();
  }
});
test("downloads fixed DOCX and Markdown ZIP with actual images and private PDF", async ({
  page,
}, info) => {
  test.setTimeout(240000);
  test.skip(
    !process.env.OFFICE_PREVIEW_URL,
    "Mixed export verification requires the private Gotenberg service",
  );
  const api = await createTestApi();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const slug = (await api.getWorkspaces())[0]!.slug;
    await page.addInitScript((token) => {
      if (window.top !== window) return;
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, api.getToken());
    const doc = await api.createIssue("Export 中文 fixture", {
      kind: "doc",
      description: "Initial",
    });
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAAH0lEQVR4nGP47+BAFcQwatCoQaMGjRo0atCoQQNvEAAugV3uHENqYgAAAABJRU5ErkJggg==",
      "base64",
    );
    const a = await api.uploadOfficeAttachment(doc.id, "same.png", png);
    const b = await api.uploadOfficeAttachment(doc.id, "same.png", png);
    const current = (
      await api.cortexRequest(`/api/documents/${doc.id}/content`)
    ).body;
    const body = `# Full heading\n\n完整正文 **Bold** and *italic*.\n\n1. First item\n2. Second item\n\n| Value | Result |\n| --- | --- |\n| 2 + 3 | 5 |\n\n![First image](/api/attachments/${a.id}/download)\n\n![Second image](/api/attachments/${b.id}/download)\n\n\x60\x60\x60mermaid\nflowchart LR\nA[Start] --> B[Finish]\n\x60\x60\x60\n\nLast paragraph.`;
    const saved = await api.cortexRequest(
      `/api/documents/${doc.id}/content/commit`,
      "POST",
      {
        mutation_id: crypto.randomUUID(),
        body,
        document_format: 0,
        base_version: current.version,
        expected_document_revision: current.document_revision,
      },
    );
    expect(saved.status).toBe(200);
    await page.goto(`/${slug}/documents/${doc.id}`);
    await expect(page.locator("[data-document-body]").first()).toContainText(
      "Full heading",
      { timeout: 60000 },
    );
    const formats = [
      { label: "DOCX", extension: "docx" },
      { label: "Markdown ZIP", extension: "zip" },
      { label: "PDF", extension: "pdf" },
    ];
    for (const format of formats) {
      await page
        .getByRole("button", { name: "Export document", exact: true })
        .click();
      await expect(page.getByRole("dialog")).toBeVisible();
      if (format.extension === "docx")
        await page.screenshot({
          path: ".artifacts/MAGI-77/document-export-menu.png",
          animations: "disabled",
        });
      const downloaded = page.waitForEvent("download", { timeout: 120000 });
      await page
        .getByRole("button", { name: format.label, exact: true })
        .click();
      const file = await downloaded;
      expect(file.suggestedFilename()).toBe(
        `Export 中文 fixture-v${saved.body.version}.${format.extension}`,
      );
      const path = info.outputPath("document." + format.extension);
      await file.saveAs(path);
      await file.saveAs(
        ".artifacts/MAGI-77/export-browser." + format.extension,
      );
      const bytes = readFileSync(path);
      expect(
        bytes.subarray(0, format.extension === "pdf" ? 5 : 2).toString(),
      ).toBe(format.extension === "pdf" ? "%PDF-" : "PK");
      expect(bytes.length).toBeGreaterThan(1000);
      await expect(page.getByRole("dialog")).toBeHidden();
    }
    const after = (await api.cortexRequest(`/api/documents/${doc.id}/content`))
      .body;
    expect(after.version).toBe(saved.body.version);
    expect(after.body).toBe(body);
    expect(errors).toEqual([]);
  } finally {
    await api.cleanup();
  }
});
