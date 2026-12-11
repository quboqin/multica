import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1600, height: 1100 }, actionTimeout: 15000 });
test("edits private PlantUML, keeps offline and failed source, and renders historical source", async ({ page, context }) => {
  test.setTimeout(150000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Private PlantUML", { kind: "doc", description: "Diagram draft" });
    await page.goto(`/${slug}/documents/${doc.id}`);
    await page.getByRole("button", { name: "Insert PlantUML", exact: true }).click();
    const code = page.locator(".code-block-wrapper:visible > pre code");
    const preview = page.getByRole("img", { name: "PlantUML", exact: true });
    await expect(preview).toBeVisible();
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    const saved = (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    const savedImage = await preview.getAttribute("src");
    expect(saved.body).toContain("```plantuml");
    expect(saved.body).not.toContain("data:image");
    await page.screenshot({ path: ".artifacts/MAGI-77/plantuml-editor.png" });
    await context.setOffline(true);
    await code.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.press("Shift+Home");
    await page.keyboard.insertText("this is invalid ??");
    await expect(code).toContainText("this is invalid ??");
    await expect(preview).toHaveCount(0);
    const rejectedPreview = page.waitForResponse((response) =>
      new URL(response.url()).pathname === `/api/documents/${doc.id}/render/plantuml` &&
      response.request().method() === "POST",
    );
    await context.setOffline(false);
    expect((await rejectedPreview).status()).toBe(422);
    await expect(page.getByText("Preview unavailable. Check the source or retry when online; your source is preserved.")).toBeVisible();
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    await page.reload();
    await expect(code).toContainText("this is invalid ??");
    await expect(preview).toHaveCount(0);
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    await page.getByRole("button", { name: new RegExp(`^v${saved.version} ·`) }).click();
    await expect(preview).toBeVisible();
    await expect(preview).toHaveAttribute("src", savedImage!);
    await page.getByRole("button", { name: "Restore this version", exact: true }).click();
    await page.getByRole("button", { name: "Confirm restore", exact: true }).click();
    await expect(page.getByRole("button", { name: "Confirm restore", exact: true })).not.toBeVisible();
    await page.getByRole("button", { name: "Back to document", exact: true }).click();
    await expect(preview).toBeVisible();
    expect((await api.cortexRequest(`/api/documents/${doc.id}/content`)).body.body).toBe(saved.body);
  } finally {
    await api.cleanup();
  }
});
