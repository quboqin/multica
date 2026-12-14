import { selectCodeLine } from "./document-code-selection";
import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1600, height: 1100 }, actionTimeout: 15000 });
test("saves PlantUML before preview, recovers invalid offline source and restores a prior version", async ({ page, context }) => {
  test.setTimeout(150000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Private PlantUML", { kind: "doc", description: "Diagram draft" });
    const path = `/api/documents/${doc.id}`;
    const content = () => api.cortexRequest(path + "/content").then(result => result.body);
    const response = (suffix: string) => page.waitForResponse(r =>
      r.request().method() === "POST" && new URL(r.url()).pathname === path + suffix,
    );
    const writes: string[] = [];
    page.on("request", request => {
      if (request.method() === "POST" && new URL(request.url()).pathname === path + "/content/commit") {
        writes.push(request.postDataJSON().body);
      }
    });
    await page.goto(`/${slug}/documents/${doc.id}`);
    const analyzed = response("/analyze/plantuml");
    const inserted = response("/content/commit");
    await page.getByRole("button", { name: "Insert PlantUML", exact: true }).click();
    const code = page.locator(".code-block-wrapper:visible > pre code");
    const preview = page.getByRole("img", { name: "PlantUML", exact: true });
    expect((await analyzed).status()).toBe(200);
    expect((await inserted).status()).toBe(200);
    await expect(preview).toBeVisible();
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    const saved = await content();
    const savedImage = await preview.getAttribute("src");
    expect(saved.body).toContain("```plantuml");
    expect(saved.body).not.toContain("data:image");
    await page.screenshot({ path: test.info().outputPath("plantuml-editor.png") });
    await context.setOffline(true);
    await selectCodeLine(code, "@enduml");
    await page.keyboard.insertText("this is invalid ??");
    await expect(code).toContainText("this is invalid ??");
    await expect(preview).toHaveCount(0);
    const rejected = response("/analyze/plantuml");
    const rejectedPreview = response("/render/plantuml");
    await context.setOffline(false);
    expect((await rejected).status()).toBe(422);
    expect((await rejectedPreview).status()).toBe(422);
    await expect(page.getByText("Preview unavailable. Check the source or retry when online; your source is preserved.")).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "semantic analysis could not determine" })).toBeVisible();
    await expect(page.getByText("Saved locally · not yet synced", { exact: true })).toBeVisible();
    await page.reload();
    await page.getByRole("button", { name: /^Recover local drafts / }).click();
    await expect(code).toHaveText("@startuml\nAlice -> Bob: Hello\nthis is invalid ??");
    await expect(preview).toHaveCount(0);
    expect(await content()).toMatchObject({ body: saved.body, version: saved.version, document_revision: saved.document_revision });
    expect(writes).toEqual([saved.body]);

    await expect(page.getByText("Preview unavailable. Check the source or retry when online; your source is preserved.")).toBeVisible();
    await selectCodeLine(code, "this is invalid ??");
    const repaired = response("/content/commit");
    await page.keyboard.insertText("Bob -> Alice: Repaired");
    await page.keyboard.press("Enter");
    await page.keyboard.insertText("@enduml");
    await expect(code).toHaveText("@startuml\nAlice -> Bob: Hello\nBob -> Alice: Repaired\n@enduml");
    expect((await repaired).status()).toBe(200);
    const changed = await content();
    expect(changed.body).toBe(saved.body.replace("@enduml", "Bob -> Alice: Repaired\n@enduml"));
    expect(changed.version).toBe(saved.version + 1);
    expect(writes).toEqual([saved.body, changed.body]);
    await expect(preview).toBeVisible();
    await expect(preview).not.toHaveAttribute("src", savedImage!);
    // Recovery forks the draft. The original still protects history restore.
    const recoveries = page.getByRole("region", { name: "Recover local drafts" });
    await expect(recoveries.getByRole("button", { name: /^Recover local drafts / })).toHaveCount(1);
    await recoveries.getByRole("button", { name: "Discard this local draft", exact: true }).click();
    await expect(recoveries).toHaveCount(0);
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    await page.getByRole("button", { name: new RegExp(`^v${saved.version} ·`) }).click();
    await expect(preview).toBeVisible();
    await expect(preview).toHaveAttribute("src", savedImage!);
    await page.getByRole("button", { name: "Restore this version", exact: true }).click();
    await page.getByRole("button", { name: "Confirm restore", exact: true }).click();
    await expect(page.getByRole("button", { name: "Confirm restore", exact: true })).not.toBeVisible();
    await page.getByRole("button", { name: "Back to document", exact: true }).click();
    await expect(preview).toBeVisible();
    expect(await content()).toMatchObject({ body: saved.body, version: changed.version + 1 });
    expect((await api.cortexRequest(path + "/versions/" + changed.version)).body.body).toBe(changed.body);
  } finally {
    await context.setOffline(false);
    await api.cleanup();
  }
});
