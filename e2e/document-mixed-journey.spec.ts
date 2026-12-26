import { test } from "@playwright/test";
import { createTestApi } from "./helpers";
import { mixedDocumentJourney } from "./document-mixed-journey";

test.use({ trace: "off", actionTimeout: 20000, video: "off", viewport: { width: 1600, height: 1100 } });

test("mixed document journey preserves review anchors and exports the restored version", async ({ page }, info) => {
  test.setTimeout(240000);
  test.skip(
    !process.env.OFFICE_PREVIEW_URL || !process.env.PLANTUML_URL || !process.env.MERMAID_ANALYSIS_URL,
    "Mixed export requires private Office, PlantUML and Mermaid services",
  );
  const api = await createTestApi();
  try {
    const [{ slug }] = await api.getWorkspaces();
    await page.addInitScript(token => {
      if (window.top !== window) return;
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, api.getToken());
    await mixedDocumentJourney({
      api, page, slug,
      openDocument: async id => { await page.goto(`/${slug}/documents/${id}`); },
      download: async (label, destination) => {
        const pending = page.waitForEvent("download", { timeout: 120000 });
        await page.getByRole("button", { name: label, exact: true }).click();
        await (await pending).saveAs(destination);
      },
    }, info);
  } finally {
    await api.cleanup();
  }
});
