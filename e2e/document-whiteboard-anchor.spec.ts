import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1600, height: 1100 }, actionTimeout: 20000 });
test("comments on a whiteboard element and locates it without changing scene source", async ({ page }) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Whiteboard element review", { kind: "doc" });
    await page.goto(`/${slug}/documents/${doc.id}`);
    await page.getByRole("button", { name: "Insert whiteboard", exact: true }).click();
    const board = page.getByRole("region", { name: "Whiteboard", exact: true });
    const canvas = board.locator("canvas").first();
    await expect(canvas).toBeVisible({ timeout: 30000 });
    await board.getByRole("radio", { name: "Rectangle", exact: true }).locator("..").click();
    const bounds = await canvas.boundingBox();
    await page.mouse.move(bounds!.x + 320, bounds!.y + 220);
    await page.mouse.down();
    await page.mouse.move(bounds!.x + 460, bounds!.y + 340, { steps: 5 });
    await page.mouse.up();
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    const read = async () => (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    const decode = (body: string) => JSON.parse(body.split("```multica-diagram\n")[1]!.split("\n```")[0]!);
    await expect.poll(async () => decode((await read()).body).elements.length).toBe(1);
    const saved = await read(), elementId = decode(saved.body).elements[0].id;
    await expect(board).toHaveAttribute("data-excalidraw-selected", elementId);
    await page.getByRole("button", { name: "Comment on selection", exact: true }).click();
    await expect(page.locator('[data-document-anchor-draft="diagram"]')).toBeVisible();
    const shell = page.getByTestId("comment-composer-shell");
    if (await shell.isVisible()) await shell.click();
    const composer = page.locator('[data-mc="comment-composer"] .ProseMirror');
    await composer.fill("Review rectangle");
    await composer.press("ControlOrMeta+Enter");
    await expect(page.locator('[data-document-comment-anchor="diagram"]')).toHaveCount(1);
    const comments = (await api.cortexRequest(`/api/issues/${doc.id}/comments`)).body;
    expect(comments[0].document_anchor.target.element_id).toBe(elementId);
    await page.reload();
    await expect(board.locator("canvas").first()).toBeVisible({ timeout: 30000 });
    await page.locator('[data-document-comment-anchor="diagram"]').getByRole("button", { name: "Locate source" }).click();
    await expect(board).toHaveAttribute("data-excalidraw-selected", elementId);
    expect((await read()).body).toBe(saved.body);
    await page.screenshot({ path: ".artifacts/MAGI-77/document-whiteboard-anchor.png", fullPage: true });
  } finally { await api.cleanup(); }
});
