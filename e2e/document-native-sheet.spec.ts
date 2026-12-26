import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";
import { TestApiClient } from "./fixtures";
import { documentBlock, documentFence, documentSourceHeader, parseDocumentSource } from "../packages/core/documents/source";
import { readSheet } from "../packages/core/documents/sheet";

test.use({ actionTimeout: 15000, viewport: { width: 1600, height: 1100 } });

test("reopens and restores the formal formula, error, Unicode and formatting samples", async ({
  page,
}) => {
  const reloadWarnings: string[] = [];
  page.on("console", (message) => { if (/flushSync was called|TextSelection endpoint/.test(message.text())) reloadWarnings.push(message.text()); });
  test.setTimeout(120000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Calculation samples and history", {
      kind: "doc",
      description: "Samples",
    });
    const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`))
      .body;
    const id = crypto.randomUUID();
    const sample = {
      schemaVersion: 1,
      id,
      rows: ["r1", "r2", "r3", "r4"],
      columns: ["a", "b", "c", "d"],
      cells: {
        "r1:a": { type: "number", value: 2 },
        "r1:b": { type: "number", value: 3 },
        "r1:c": { formula: "=SUM($A$1:B1)", styleId: "money" },
        "r1:d": { formula: "=IF(A1>1,ROUND(2.345,2),0)" },
        "r2:a": { type: "text", value: "中文" },
        "r2:b": {
          type: "date",
          value: "2026-12-07T08:30:00+08:00",
          styleId: "date",
        },
        "r2:c": { type: "number", value: 0.125, styleId: "percent" },
        "r2:d": { type: "boolean", value: true },
        "r3:a": { formula: "=1/0" },
        "r3:b": { formula: "=C3" },
        "r3:c": { formula: "=B3" },
        "r3:d": { formula: '=WEBSERVICE("https://example.com")' },
      },
      styles: {
        money: {
          numberFormat: "$0.00",
          bold: true,
          italic: true,
          color: "006633",
          background: "EEFFEE",
          alignment: "right",
          borders: [{ type: "bottom", style: 1, color: "006633" }],
        },
        percent: { numberFormat: "0.0%" },
        date: { numberFormat: "yyyy-mm-dd" },
      },
      rowHeights: { r1: 30 },
      columnWidths: { b: 20 },
    };
    const source = `<!-- multica-document:1 -->\n\n<!-- multica:block ${id} -->\n\`\`\`multica-sheet\n${JSON.stringify(sample)}\n\`\`\`\n`;
    const commit = await api.cortexRequest(
      `/api/documents/${doc.id}/content/commit`,
      "POST",
      {
        mutation_id: crypto.randomUUID(),
        base_version: base.version,
        expected_document_revision: base.document_revision,
        body: source,
        document_format: 1,
      },
    );
    expect(commit.status).toBe(200);
    await page.goto(`/${slug}/documents/${doc.id}`);
    const sheet = page.locator("[data-native-sheet]:visible");
    await expect(sheet).toBeVisible({ timeout: 15000 });
    const expectSamples = async () => {
      await expect(
        sheet.getByText("Calculated from saved content", { exact: true }),
      ).toBeVisible();
      for (const [address, value] of Object.entries({
        A1: "2",
        B1: "3",
        C1: "$5.00",
        D1: "2.35",
        A2: "中文",
        B2: "2026-12-07",
        C2: "12.5%",
        D2: "TRUE",
        A3: "#DIV/0!",
        B3: "#CYCLE!",
        C3: "#CYCLE!",
        D3: "#UNSUPPORTED!",
      })) {
        await expect(
          sheet.locator(`[data-cell-address="${address}"]`),
        ).toHaveText(value);
      }
      await expect(sheet.locator('[data-cell-address="C1"]')).toHaveCSS(
        "font-weight",
        "700",
      );
      await expect(sheet.locator('[data-cell-address="C1"]')).toHaveCSS(
        "font-style",
        "italic",
      );
    };
    await expectSamples();
    await sheet.getByLabel("Cell A1", { exact: true }).fill("4");
    await expect(sheet.locator('[data-cell-address="C1"]')).toHaveText("$7.00");
    const peer = await page.context().newPage();
    await peer.goto(`/${slug}/documents/${doc.id}`);
    await expect(
      peer.locator('[data-native-sheet] [data-cell-address="C1"]'),
    ).toHaveText("$7.00", { timeout: 15000 });
    await peer.close();
    await page.reload();
    await expect(sheet.locator('[data-cell-address="C1"]')).toHaveText("$7.00");
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    await page
      .getByRole("button", { name: new RegExp(`^v${commit.body.version} ·`) })
      .click();
    await expectSamples();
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
    await expectSamples();
    await page.reload();
    await expectSamples();
    const restored = (
      await api.cortexRequest(`/api/documents/${doc.id}/content`)
    ).body;
    expect(restored.body).toBe(source);
    expect(reloadWarnings).toEqual([]);
    await page.screenshot({
      path: test.info().outputPath("document-sheet-restored-samples.png"),
      fullPage: true,
    });
  } finally {
    await api.cleanup();
  }
});

test("edits a native sheet, recalculates after reconnect, and preserves shifted references", async ({
  page,
  context,
}) => {
  test.setTimeout(180000);
  const api: TestApiClient = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Native calculation sheet", {
      kind: "doc",
      description: "Quarterly plan",
    });
    await page.goto(`/${slug}/documents/${doc.id}`);
    await page
      .getByRole("button", { name: "Insert calculation sheet", exact: true })
      .click();
    const sheet = page.locator("[data-native-sheet]:visible");
    const calculated = sheet.getByText("Calculated from saved content", {
      exact: true,
    });
    await expect(sheet).toBeVisible();
    await sheet.getByLabel("Cell A1", { exact: true }).fill("2");
    await sheet.locator('[data-cell-address="B1"]').click();
    await sheet.getByLabel("Cell B1", { exact: true }).fill("=A1+3");
    await expect(calculated).toBeVisible();
    await expect(sheet.locator('[data-cell-address="B1"]')).toHaveText("5");
    await sheet.getByRole("button", { name: "Format", exact: true }).click();
    await page.getByLabel("Number format", { exact: true }).fill("$0.00");
    await page.getByRole("button", { name: "Bold", exact: true }).click();
    await page.getByLabel("Row height (pt)", { exact: true }).fill("30");
    await page.screenshot({
      path: test.info().outputPath("document-sheet-format.png"),
      fullPage: true,
    });
    await sheet.getByRole("button", { name: "Format", exact: true }).click();
    await expect(calculated).toBeVisible();
    await expect(sheet.locator('[data-cell-address="B1"]')).toHaveText("$5.00");
    const before = (await api.cortexRequest(`/api/documents/${doc.id}/content`))
      .body;
    const id = await sheet.getAttribute("data-native-sheet");

    await context.setOffline(true);
    await sheet.locator('[data-cell-address="A1"]').click();
    await sheet.getByLabel("Cell A1", { exact: true }).fill("4");
    await expect(sheet.getByRole("status")).toContainText(
      "Pending calculation",
    );
    await expect(sheet.locator('[data-cell-address="B1"]')).toHaveText("$5.00");
    await expect(
      page.getByText("Saved locally · not yet synced", { exact: true }),
    ).toBeVisible();
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(calculated).toBeVisible();
    await expect(sheet.locator('[data-cell-address="B1"]')).toHaveText("$7.00");
    await sheet.getByRole("button", { name: "Row above", exact: true }).click();
    await sheet.locator('[data-cell-address="B2"]').click();
    await expect(sheet.getByLabel("Cell B2", { exact: true })).toHaveValue(
      "=A2+3",
    );
    await expect(calculated).toBeVisible();
    await page.reload();
    await expect(sheet).toHaveAttribute("data-native-sheet", id!);
    await expect(sheet.locator('[data-cell-address="B2"]')).toHaveText("$7.00");
    await page.screenshot({
      path: test.info().outputPath("document-native-sheet.png"),
      fullPage: true,
    });

    const old = await api.cortexRequest(
      `/api/documents/${doc.id}/versions/${before.version}`,
    );
    expect(old.status).toBe(200);
    expect(Object.values(old.body.sheets[id!].cells)).toContainEqual({
      display: "$5.00",
    });
    await sheet.locator('[data-cell-address="A2"]').click();
    await sheet
      .getByRole("button", { name: "Delete column", exact: true })
      .click();
    await expect(calculated).toBeVisible();
    await expect(sheet.locator('[data-cell-address="A2"]')).toHaveText("#REF!");
    await sheet.locator('[data-cell-address="A2"]').click();
    await expect(sheet.getByLabel("Cell A2", { exact: true })).toHaveValue(
      "=#REF!+3",
    );
  } finally {
    await api.cleanup();
  }
});

test("keeps both sheets pending when the first commit acknowledges only one edit", async ({ page }) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  let sendFirst = () => {}, sendSecond = () => {};
  const firstGate = new Promise<void>(resolve => { sendFirst = resolve; });
  const secondGate = new Promise<void>(resolve => { sendSecond = resolve; });
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Two sheet snapshots", { kind: "doc", description: "Before" });
    const path = `/api/documents/${doc.id}/content`;
    const base = (await api.cortexRequest(path)).body;
    const root = documentSourceHeader + "\n\n";
    const first = crypto.randomUUID(), nested = crypto.randomUUID(), columns = crypto.randomUUID();
    const sheetBlock = (id: string, value: number) => documentBlock(id, documentFence("multica-sheet", JSON.stringify({
      schemaVersion: 1, id, rows: ["r"], columns: ["a", "b"],
      cells: { "r:a": { type: "number", value }, "r:b": { formula: "=A1+3" } },
    })));
    const body = root + sheetBlock(first, 2) + documentBlock(columns, documentFence("multica-columns", JSON.stringify({
      schemaVersion: 1, id: columns, columns: [{ id: crypto.randomUUID(), body: root + sheetBlock(nested, 8) }],
    })));
    const seed = await api.cortexRequest(`${path}/commit`, "POST", {
      mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
      document_format: 1, body,
    });
    expect(seed.status).toBe(200);
    await page.goto(`/${slug}/documents/${doc.id}`);
    const outer = page.locator(`[data-document-body] [data-native-sheet="${first}"]`);
    const inner = page.locator(`[data-document-body] .document-column [data-native-sheet="${nested}"]`);
    const check = async (pending: boolean, left: string, right: string) => {
      for (const [sheet, result] of [[outer, left], [inner, right]] as const) {
        await expect(sheet.getByRole("status")).toHaveText(pending ? "Pending calculation · showing last saved values" : "Calculated from saved content");
        await expect(sheet.locator('[data-cell-address="B1"]')).toHaveText(result);
      }
    };
    await expect(outer).toBeVisible({ timeout: 15000 });
    await check(false, "5", "11");
    let submissions = 0;
    const endpoint = `**${path}/commit`;
    await page.route(endpoint, async route => {
      if (route.request().method() === "POST") {
        submissions++;
        if (submissions === 1) await firstGate;
        if (submissions === 2) await secondGate;
      }
      await route.continue();
    });
    const firstSent = page.waitForRequest(endpoint);
    await outer.getByLabel("Cell A1", { exact: true }).fill("4");
    await firstSent;
    await inner.getByLabel("Cell A1", { exact: true }).fill("9");
    await check(true, "5", "11");
    const secondSent = page.waitForRequest(endpoint);
    const firstResponse = page.waitForResponse(endpoint);
    sendFirst();
    expect((await firstResponse).status()).toBe(200);
    await secondSent;
    await check(true, "7", "11");
    await expect(inner.getByLabel("Cell A1", { exact: true })).toHaveValue("9");
    const intermediate = (await api.cortexRequest(path)).body;
    expect(intermediate.version).toBe(seed.body.version + 1);
    expect(intermediate.sheets[nested].cells["r:b"].display).toBe("11");
    const secondResponse = page.waitForResponse(endpoint);
    sendSecond();
    expect((await secondResponse).status()).toBe(200);
    await check(false, "7", "12");
    await page.reload();
    await check(false, "7", "12");
    const saved = (await api.cortexRequest(path)).body;
    expect(saved.version).toBe(seed.body.version + 2);
    expect(saved.sheets[first].cells["r:b"].display).toBe("7");
    expect(saved.sheets[nested].cells["r:b"].display).toBe("12");
    expect(submissions).toBe(2);
    expect(errors).toEqual([]);
  } finally {
    sendFirst();
    sendSecond();
    await api.cleanup();
  }
});

test("forks a shared formula style and restores its original identity on undo", async ({ page }) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Shared sheet formatting", { kind: "doc", description: "Before" });
    const path = `/api/documents/${doc.id}/content`;
    const base = (await api.cortexRequest(path)).body;
    const id = crypto.randomUUID();
    const raw = JSON.stringify({
      schemaVersion: 1, id, rows: ["r"], columns: ["a", "b"],
      cells: {
        "r:a": { type: "number", value: 2, styleId: "shared" },
        "r:b": { formula: "=A1+3", styleId: "shared" },
      },
      styles: { shared: { numberFormat: "0.00", future: "opaque" } },
    }).replace('"opaque"', "90071992547409931234");
    const body = documentSourceHeader + "\n\n" + documentBlock(id, documentFence("multica-sheet", raw))
      + documentBlock(crypto.randomUUID(), "Formatting history");
    const seed = await api.cortexRequest(`${path}/commit`, "POST", {
      mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
      document_format: 1, body,
    });
    expect(seed.status).toBe(200);
    await page.goto(`/${slug}/documents/${doc.id}`);
    const sheet = page.locator(`[data-document-body] [data-native-sheet="${id}"]`);
    const left = sheet.locator('[data-cell-address="A1"]');
    const right = sheet.locator('[data-cell-address="B1"]');
    const menu = sheet.getByRole("button", { name: "Format", exact: true });
    const saved = async (version: number, forked: boolean) => {
      await expect(sheet.getByRole("status")).toHaveText("Calculated from saved content");
      await expect(left).toHaveText("2.00");
      await expect(right).toHaveText("5.00");
      await expect(left).toHaveCSS("border-top-width", "0px");
      await expect(right).toHaveCSS("border-top-width", forked ? "1px" : "0px");
      const current = await api.cortexRequest(path);
      expect(current.status).toBe(200);
      expect(current.body.version).toBe(version);
      const payload = parseDocumentSource(current.body.body).blocks.find(block => block.id === id)!.payload!;
      expect(payload.match(/90071992547409931234/g)).toHaveLength(forked ? 2 : 1);
      const model = readSheet(payload);
      const style = model.cells["r:b"]!.styleId!;
      expect(model.cells["r:b"]?.formula).toBe("=A1+3");
      expect(model.cells["r:a"]?.styleId).toBe("shared");
      expect(model.styles.shared).toEqual({ numberFormat: "0.00" });
      if (forked) {
        expect(style).not.toBe("shared");
        expect(model.styles[style]?.borders).toHaveLength(4);
      } else {
        expect(payload).toBe(raw);
      }
      return style;
    };
    await expect(sheet).toBeVisible({ timeout: 15000 });
    await saved(seed.body.version, false);
    const commit = async (action: () => Promise<void>) => {
      const response = page.waitForResponse(`**${path}/commit`);
      await action();
      expect((await response).status()).toBe(200);
    };
    await right.click();
    await menu.click();
    await commit(() => page.getByRole("button", { name: "Borders", exact: true }).click());
    await menu.click();
    const fork = await saved(seed.body.version + 1, true);
    await page.locator('[data-document-body] .tiptap').getByText("Formatting history", { exact: true }).click();
    await commit(() => page.keyboard.press("ControlOrMeta+z"));
    await saved(seed.body.version + 2, false);
    await commit(() => page.keyboard.press("ControlOrMeta+Shift+z"));
    expect(await saved(seed.body.version + 3, true)).toBe(fork);
    await page.reload();
    await expect(sheet).toBeVisible({ timeout: 15000 });
    expect(await saved(seed.body.version + 3, true)).toBe(fork);
    expect(errors).toEqual([]);
  } finally {
    await api.cleanup();
  }
});
