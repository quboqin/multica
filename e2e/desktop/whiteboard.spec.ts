import { test, expect } from "./fixtures";

test("desktop edits whiteboards offline, binds images, reloads and restores historical scenes", async ({
  desktop,
}, info) => {
  const { page, api, app } = desktop;
  const context = app.context();
  test.setTimeout(180000);
  const externalFonts: string[] = [];
  const errors: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("esm.sh")) externalFonts.push(request.url());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const doc = await api.createIssue("Native whiteboard", {
      kind: "doc",
      description: "Whiteboard draft",
    });
    await desktop.openDocument(doc.id);
    await page
      .getByRole("button", { name: "Insert whiteboard", exact: true })
      .click();
    const canvas = page.getByRole("region", {
      name: "Whiteboard",
      exact: true,
    });
    await expect(canvas.locator("canvas").first()).toBeVisible();
    const draw = async (tool: string, offset: number) => {
      await canvas
        .getByRole("radio", { name: tool, exact: true })
        .locator("..")
        .click();
      const bounds = await canvas.locator("canvas").first().boundingBox();
      await page.mouse.move(
        bounds!.x + bounds!.width * (offset ? 0.35 : 0.25),
        bounds!.y + bounds!.height * 0.45,
      );
      await page.mouse.down();
      await page.mouse.move(
        bounds!.x + bounds!.width * (offset ? 0.75 : 0.65),
        bounds!.y + bounds!.height * 0.65,
        {
          steps: 5,
        },
      );
      await page.mouse.up();
    };
    await canvas.locator("canvas").first().scrollIntoViewIfNeeded();
    await draw("Rectangle", 0);
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    const read = async () =>
      (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    const decode = (body: string) =>
      JSON.parse(body.split("```multica-diagram\n")[1]!.split("\n```")[0]!);
    await expect
      .poll(async () => decode((await read()).body).elements.length)
      .toBe(1);
    await canvas
      .getByRole("radio", { name: "Text", exact: true })
      .locator("..")
      .click();
    const textBounds = await canvas.locator("canvas").first().boundingBox();
    await page.mouse.click(
      textBounds!.x + textBounds!.width * 0.45,
      textBounds!.y + textBounds!.height * 0.25,
    );
    await page.locator("textarea.excalidraw-wysiwyg").fill("白板 Hello");
    await page.keyboard.press("Escape");
    await expect
      .poll(async () =>
        decode((await read()).body).elements.some(
          (element: { text?: string }) => element.text === "白板 Hello",
        ),
      )
      .toBe(true);
    const first = await read();
    await context.setOffline(true);
    await draw("Ellipse", 160);
    await expect(
      page.getByText("Saved locally", { exact: false }),
    ).toBeVisible();
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect
      .poll(async () => decode((await read()).body).elements.length)
      .toBe(3);
    await canvas.locator('input[type="file"]').setInputFiles({
      name: "red.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAAH0lEQVR4nGP47+BAFcQwatCoQaMGjRo0atCoQQNvEAAugV3uHENqYgAAAABJRU5ErkJggg==",
        "base64",
      ),
    });
    await expect
      .poll(
        async () =>
          decode((await read()).body).elements.filter(
            (element: { type: string }) => element.type === "image",
          ).length,
      )
      .toBe(1);
    const saved = await read();
    const scene = decode(saved.body);
    expect(Object.values(scene.files)[0]).toEqual({
      attachmentId: expect.any(String),
    });
    expect(saved.body).not.toContain("data:image");
    expect(scene.appState).not.toHaveProperty("zoom");
    await page.reload();
    await expect(canvas.locator("canvas").first()).toBeVisible();
    await expect(canvas.getByRole("alert")).toHaveCount(0);
    await canvas.locator("canvas").first().scrollIntoViewIfNeeded();
    await page.screenshot({ path: info.outputPath("desktop-whiteboard.png") });
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    await page
      .getByRole("button", { name: new RegExp(`^v${first.version} ·`) })
      .click();
    await expect(canvas.locator("canvas").first()).toBeVisible();
    await expect(
      canvas.getByRole("button", { name: "Add image", exact: true }),
    ).toHaveCount(0);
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
    expect((await read()).body).toBe(first.body);
    expect(externalFonts).toEqual([]);
    expect(errors).toEqual([]);
  } finally {
    await context.setOffline(false);
  }
});
