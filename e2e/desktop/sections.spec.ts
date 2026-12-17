import { test, expect } from "./fixtures";
import {
  documentBlock,
  documentSourceHeader,
} from "../../packages/core/documents/source";
import { ensureDocumentHeadingIds } from "../../packages/core/documents/headings";

test("desktop document tabs keep separate folds and searches without changing source", async ({
  desktop,
}, info) => {
  const { page, api } = desktop;
  const source = ensureDocumentHeadingIds(
    documentSourceHeader +
      "\n\n" +
      documentBlock(
        crypto.randomUUID(),
        "# First\n\nFirst body\n\n## Duplicate\n\nNeedle one\n\n# Last\n\n## Duplicate\n\nNeedle two",
      ),
  );
  const first = await api.createIssue("First tab chapters", {
    kind: "doc",
    description: "Initial",
  });
  const second = await api.createIssue("Second tab chapters", {
    kind: "doc",
    description: "Initial",
  });
  for (const doc of [first, second]) {
    const base = (await api.cortexRequest(`/api/documents/${doc.id}/content`))
      .body;
    expect(
      (
        await api.cortexRequest(
          `/api/documents/${doc.id}/content/commit`,
          "POST",
          {
            mutation_id: crypto.randomUUID(),
            body: source,
            document_format: 1,
            base_version: base.version,
            expected_document_revision: base.document_revision,
          },
        )
      ).status,
    ).toBe(200);
  }
  const snapshot = async (id: string) => {
    const response = await api.cortexRequest(`/api/documents/${id}/content`);
    expect(response.status).toBe(200);
    const { body, version, document_revision } = response.body;
    return { body, version, document_revision };
  };
  const beforeFirst = await snapshot(first.id);
  const beforeSecond = await snapshot(second.id);
  const body = page.locator("[data-document-reading-content]");
  await desktop.openDocument(first.id);
  await page
    .getByRole("button", { name: "Collapse Duplicate", exact: true })
    .first()
    .click();
  await expect(body.getByText("Needle one", { exact: true })).toBeHidden();
  await expect(body.getByText("Needle two", { exact: true })).toBeVisible();
  await page
    .getByRole("button", { name: "Collapse all sections", exact: true })
    .click();
  await expect(body.getByText("Needle two", { exact: true })).toBeHidden();
  await desktop.openDocument(second.id);
  await expect(
    page.locator(`[data-document-owner="${second.id}"]`),
  ).toBeVisible();
  await expect(body.getByText("Needle one", { exact: true })).toBeVisible();
  const find = page.getByRole("textbox", { name: "Find in document" });
  await find.fill("First body");
  await desktop.openDocument(first.id);
  await expect(
    page.locator(`[data-document-owner="${first.id}"]`),
  ).toBeVisible();
  await expect(find).toHaveValue("");
  await expect(body.getByText("Needle one", { exact: true })).toBeHidden();
  await body.getByRole("heading", { name: "First", exact: true }).click();
  await page.keyboard.press("Control+f");
  await expect(find).toBeFocused();
  await find.fill("Needle");
  await expect(body.getByText("Needle one", { exact: true })).toBeVisible();
  await expect(body.getByText("Needle two", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Next match", exact: true }).click();
  await expect(body.locator("[data-document-search-active]")).toHaveText(
    "Needle two",
  );
  await page.screenshot({
    path: info.outputPath("desktop-section-search.png"),
  });
  const active = body.locator("[data-document-search-active]");
  await desktop.openDocument(second.id);
  await expect(find).toHaveValue("First body");
  await expect(active).toHaveText("First body");
  await desktop.openDocument(first.id);
  await expect(find).toHaveValue("Needle");
  await expect(active).toHaveText("Needle two");
  await find.press("Escape");
  await expect(body.getByText("Needle one", { exact: true })).toBeHidden();
  await expect(body.getByText("Needle two", { exact: true })).toBeHidden();
  expect(await body.textContent()).toContain("Needle one");
  await desktop.openDocument(second.id);
  await expect(find).toHaveValue("First body");
  await expect(active).toHaveText("First body");
  await find.press("Escape");
  await expect(body.getByText("Needle one", { exact: true })).toBeVisible();
  await expect(body.getByText("Needle two", { exact: true })).toBeVisible();
  expect(await snapshot(first.id)).toEqual(beforeFirst);
  expect(await snapshot(second.id)).toEqual(beforeSecond);
});
