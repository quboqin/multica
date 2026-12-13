import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1600, height: 1100 }, actionTimeout: 20000 });
test("virtualizes 10,000 cells and retains an offline draft when adding a cell exceeds the limit", async ({
  page,
  context,
}) => {
  test.setTimeout(150000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Large native sheet", {
      kind: "doc",
      description: "Capacity",
    });
    const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`))
      .body;
    const id = crypto.randomUUID();
    const rows = Array.from({ length: 100 }, (_, i) => `r${i}`),
      columns = Array.from({ length: 100 }, (_, i) => `c${i}`);
    const cells = Object.fromEntries(
      rows.flatMap((row, r) =>
        columns.map((column, c) => [
          row + ":" + column,
          { type: "text", value: `${r + 1}:${c + 1}` },
        ]),
      ),
    );
    const raw = JSON.stringify({ schemaVersion: 1, id, rows, columns, cells });
    const source = `<!-- multica-document:1 -->\n\n<!-- multica:block ${id} -->\n\`\`\`multica-sheet\n${raw}\n\`\`\`\n`;
    expect(
      (
        await api.cortexRequest(
          `/api/documents/${doc.id}/content/commit`,
          "POST",
          {
            mutation_id: crypto.randomUUID(),
            base_version: base.version,
            expected_document_revision: base.document_revision,
            body: source,
            document_format: 1,
          },
        )
      ).status,
    ).toBe(200);
    await page.goto(`/${slug}/documents/${doc.id}`);
    const sheet = page.locator("[data-native-sheet]:visible"),
      grid = sheet.getByRole("grid");
    await expect(grid).toBeVisible({ timeout: 30000 });
    expect(await grid.getByRole("gridcell").count()).toBeLessThan(500);
    const end = async () => {
      await grid.evaluate((element) => {
        const host = element.parentElement!;
        host.scrollTop = host.scrollHeight;
        host.scrollLeft = host.scrollWidth;
      });
    };
    await end();
    const last = sheet.locator('[data-cell-address="CV100"]');
    await expect(last).toHaveText("100:100");
    await context.setOffline(true);
    await last.click();
    await sheet
      .getByLabel("Cell CV100", { exact: true })
      .fill("Keep this offline draft");
    await sheet.getByRole("button", { name: "Row below", exact: true }).click();
    await end();
    await sheet.locator('[data-cell-address="CV101"]').click();
    await sheet
      .getByLabel("Cell CV101", { exact: true })
      .fill("Over the limit");
    await expect(sheet.getByRole("alert")).toContainText("10,000 used cells");
    const drafts = await page.evaluate(() =>
      Object.entries(localStorage)
        .filter(([key]) => key.startsWith("document-draft:1:"))
        .map(([, value]) => JSON.parse(value)),
    );
    expect(
      drafts.some((draft) => draft.body.includes("Keep this offline draft")),
    ).toBe(true);
    expect(
      (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body,
    ).toBe(source);
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.getByText("Saved", { exact: true })).toBeVisible({
      timeout: 15000,
    });
    const saved = (await api.cortexRequest(`/api/documents/${doc.id}/content`))
      .body;
    expect(saved.body).toContain("Keep this offline draft");
    expect(saved.body).not.toContain("Over the limit");
    await page.screenshot({
      path: test.info().outputPath("sheet-capacity.png"),
      fullPage: true,
    });
  } finally {
    await api.cleanup();
  }
});
