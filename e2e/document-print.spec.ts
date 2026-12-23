import { test, expect, type Page, type BrowserContext } from "@playwright/test";
import { createTestApi } from "./helpers";
import { createMixedExportFixture } from "./document-export-fixture";
import {
  documentBlock,
  documentFence,
  documentSourceHeader,
} from "../packages/core/documents/source";
import { TestApiClient } from "./fixtures";
import { ensureDocumentHeadingIds } from "../packages/core/documents/headings";
import { writeFile } from "node:fs/promises";

test.use({
  viewport: { width: 1440, height: 1000 },
  screenshot: "only-on-failure",
});

async function openDocument(
  page: Page,
  api: TestApiClient,
  id: string,
  body: string,
) {
  const workspace = (await api.getWorkspaces())[0]!;
  const current = (await api.cortexRequest(`/api/documents/${id}/content`))
    .body;
  const saved = await api.cortexRequest(
    `/api/documents/${id}/content/commit`,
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
  await page.addInitScript((token) => {
    if (window.top !== window) return;
    localStorage.setItem("multica_token", token!);
    localStorage.setItem("multica:chat:isOpen", "false");
  }, api.getToken());
  await page.goto(`/${workspace.slug}/documents/${id}`);
  await expect(page.locator("[data-document-body]").first()).toBeVisible({
    timeout: 60000,
  });
  return saved.body.version;
}

test("browser print includes every virtual cell and keeps chapter folds and the saved source", async ({
  page,
}) => {
  test.setTimeout(240000);
  const api = await createTestApi();
  try {
    const id = crypto.randomUUID();
    const rows = Array.from({ length: 100 }, (_, i) => "r" + i),
      columns = Array.from({ length: 100 }, (_, i) => "c" + i);
    const cells = Object.fromEntries(
      rows.flatMap((row, ri) =>
        columns.map((column, ci) => [
          row + ":" + column,
          {
            type: "text",
            value: `V${ri.toString().padStart(2, "0")}_${ci.toString().padStart(2, "0")}END`,
          },
        ]),
      ),
    );
    const body = ensureDocumentHeadingIds(
      documentSourceHeader +
        "\n\n" +
        documentBlock(crypto.randomUUID(), "# Complete sheet\n\nPrint start") +
        "\n" +
        documentBlock(
          id,
          documentFence(
            "multica-sheet",
            JSON.stringify({
              schemaVersion: 1,
              id,
              rows,
              columns,
              cells,
              styles: {},
            }),
          ),
        ) +
        "\n" +
        documentBlock(crypto.randomUUID(), "Print end"),
    );
    const doc = await api.createIssue("Browser print large sheet", {
      kind: "doc",
      description: "Initial",
    });
    const version = await openDocument(page, api, doc.id, body);
    await expect(page.locator("[data-native-sheet]")).toBeVisible();
    expect(await page.locator("[data-cell-address]").count()).toBeLessThan(
      10000,
    );
    await page.context().setOffline(true);
    await page
      .getByLabel("Cell A1", { exact: true })
      .fill("unsaved-local-value");
    await page
      .getByRole("button", { name: "Collapse all sections", exact: true })
      .click();
    const folded = await page.locator("[data-document-section-hidden]").count();
    expect(folded).toBeGreaterThan(0);
    await page.evaluate(() =>
      window.addEventListener("beforeprint", () => {
        Reflect.set(
          window,
          "printCells",
          [...document.querySelectorAll("[data-document-print-sheet] td")].map(
            (cell) => cell.textContent,
          ),
        );
      }),
    );
    await page.pdf({
      path: ".artifacts/MAGI-77/browser-print-large.pdf",
      format: "A4",
      printBackground: true,
    });
    const printed = await page.evaluate(
      () => Reflect.get(window, "printCells") as string[],
    );
    expect(printed).toHaveLength(10000);
    expect(new Set(printed).size).toBe(10000);
    expect(printed).toContain("V99_99END");
    await expect(page.locator("[data-document-print-sheet]")).toHaveCount(0);
    await expect(page.getByLabel("Cell A1", { exact: true })).toHaveValue(
      "unsaved-local-value",
    );
    expect(await page.locator("[data-cell-address]").count()).toBeLessThan(
      10000,
    );
    expect(await page.locator("[data-document-section-hidden]").count()).toBe(
      folded,
    );
    const after = (await api.cortexRequest(`/api/documents/${doc.id}/content`))
      .body;
    expect(after.body).toBe(body);
    expect(after.version).toBe(version);
  } finally {
    await page.goto("about:blank");
    await page.context().setOffline(false);
    await api.cleanup();
  }
});

for (const readOnly of [false, true])
  test(`browser print uses complete diagrams inside folded nested columns (${readOnly ? "viewer" : "editor"})`, async ({
    page,
    browser,
  }) => {
    test.setTimeout(240000);
    test.skip(
      !process.env.PLANTUML_URL,
      "Five diagram print requires private PlantUML",
    );
    const api = await createTestApi();
    const reader = new TestApiClient();
    let readerContext: BrowserContext | undefined;
    try {
      const { doc, body: initialBody } = await createMixedExportFixture(api);
      const body = ensureDocumentHeadingIds(initialBody);
      const version = await openDocument(page, api, doc.id, body);
      if (readOnly) {
        const workspace = (await api.getWorkspaces())[0]!;
        const identity = await reader.login(
          `print-reader-${Date.now()}@multica.ai`,
          "Print reader",
        );
        await api.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
        reader.setWorkspaceId(doc.workspace_id);
        reader.setWorkspaceSlug(workspace.slug);
        await reader.markUserOnboarded();
        expect(
          (
            await api.cortexRequest(`/api/documents/${doc.id}/access`, "PUT", {
              scope: "private",
              scope_role: "view",
              expected_revision: 1,
              collaborators: [{ user_id: identity.user.id, role: "view" }],
            })
          ).status,
        ).toBe(200);
        readerContext = await browser.newContext({
          viewport: { width: 1440, height: 1000 },
        });
        await readerContext.addInitScript((token) => {
          if (window.top !== window) return;
          localStorage.setItem("multica_token", token!);
          localStorage.setItem("multica:chat:isOpen", "false");
        }, reader.getToken());
        await page.goto("about:blank");
        page = await readerContext.newPage();
        await page.goto(`/${workspace.slug}/documents/${doc.id}`);
        await expect(
          page.locator('[data-document-body] [contenteditable="true"]'),
        ).toHaveCount(0);
      }
      await expect(
        page.getByRole("img", { name: "PlantUML", exact: true }).first(),
      ).toBeVisible({ timeout: 30000 });
      await page.waitForFunction(
        () => {
          const images = [
            ...document.querySelectorAll<HTMLImageElement>(
              "[data-document-print-graphic] img",
            ),
          ];
          return (
            images.length === 4 &&
            images.every((image) => image.complete && image.naturalWidth > 0)
          );
        },
        undefined,
        { timeout: 30000 },
      );
      const diagram = page.locator(".react-flow__pane").first();
      await diagram.scrollIntoViewIfNeeded();
      const box = (await diagram.boundingBox())!;
      await page.mouse.move(box.x + box.width - 10, box.y + box.height - 10);
      await page.mouse.down();
      await page.mouse.move(box.x + 20, box.y + 20, { steps: 10 });
      await page.mouse.up();
      await page
        .getByRole("button", { name: "Collapse all sections", exact: true })
        .click();
      const folded = await page
        .locator("[data-document-section-hidden]")
        .count();
      expect(folded).toBeGreaterThan(0);
      const mermaidImage = page.locator(
        ".mermaid-diagram [data-document-print-graphic] img",
      );
      const beforeTheme = await mermaidImage.getAttribute("src");
      await page.emulateMedia({ media: "print" });
      const tableTools = page.locator("[data-document-reading-content] .rich-table-toolbar");
      if (readOnly) expect(await tableTools.count()).toBeGreaterThan(0);
      for (const toolbar of await tableTools.all()) await expect(toolbar).toHaveCSS("display", "none");
      await page.evaluate(() =>
        document.documentElement.style.setProperty(
          "--muted",
          "rgb(245, 245, 245)",
        ),
      );
      await expect(mermaidImage).not.toHaveAttribute("src", beforeTheme!);
      await writeFile(
        `.artifacts/MAGI-77/print-mermaid-${readOnly ? "viewer" : "editor"}.svg`,
        decodeURIComponent(
          (await mermaidImage.getAttribute("src"))!
            .split(",")
            .slice(1)
            .join(","),
        ),
      );
      await expect
        .poll(() =>
          mermaidImage.evaluate(
            (image: HTMLImageElement) =>
              image.complete &&
              image.naturalWidth > 100 &&
              image.naturalHeight > 30,
          ),
        )
        .toBe(true);
      await page.evaluate(() =>
        window.addEventListener("beforeprint", () => {
          Reflect.set(
            window,
            "printGraphicSources",
            [
              ...document.querySelectorAll<HTMLImageElement>(
                "[data-document-print-graphic] img",
              ),
            ].map((image) => ({
              src: image.src,
              width: image.naturalWidth,
              height: image.naturalHeight,
            })),
          );
          Reflect.set(
            window,
            "printGraphics",
            [...document.querySelectorAll("[data-document-print-graphic]")].map(
              (node) => {
                const image = node.querySelector("img");
                return {
                  ready: !!image?.complete && image.naturalWidth > 0,
                  text: node.textContent,
                };
              },
            ),
          );
        }),
      );
      await page.pdf({
        path: `.artifacts/MAGI-77/browser-print-mixed-${readOnly ? "viewer" : "editor"}.pdf`,
        format: "A4",
        printBackground: true,
      });
      expect(
        await page.evaluate(() => Reflect.get(window, "printGraphics")),
      ).toEqual(Array.from({ length: 4 }, () => ({ ready: true, text: "" })));
      await writeFile(
        `.artifacts/MAGI-77/print-graphics-${readOnly ? "viewer" : "editor"}.json`,
        JSON.stringify(
          await page.evaluate(() => Reflect.get(window, "printGraphicSources")),
          null,
          2,
        ),
      );
      await page.emulateMedia({ media: "screen" });
      await expect(page.locator("[data-document-print-graphic]").first()).toBeHidden();
      expect(await page.locator("[data-document-section-hidden]").count()).toBe(
        folded,
      );
      await expect(page.locator("[data-document-print-sheet]")).toHaveCount(0);
      const after = (
        await api.cortexRequest(`/api/documents/${doc.id}/content`)
      ).body;
      expect(after.body).toBe(body);
      expect(after.version).toBe(version);
    } finally {
      await page.goto("about:blank");
      await readerContext?.close();
      await reader.cleanup();
      await api.cleanup();
    }
  });
