import { expect, test } from "@playwright/test";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1600, height: 1100 }, actionTimeout: 15000 });
test("edits whiteboards offline, binds images, reloads and restores historical scenes", async ({ page, context }) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  const externalFonts: string[] = [];
  const errors: string[] = [];
  page.on("request", (request) => { if (request.url().includes("esm.sh")) externalFonts.push(request.url()); });
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Native whiteboard", { kind: "doc", description: "Whiteboard draft" });
    await page.goto(`/${slug}/documents/${doc.id}`);
    await page.getByRole("button", { name: "Insert whiteboard", exact: true }).click();
    const canvas = page.getByRole("region", { name: "Whiteboard", exact: true });
    await expect(canvas.locator("canvas").first()).toBeVisible();
    const draw = async (tool: string, offset: number) => {
      await canvas.getByRole("radio", { name: tool, exact: true }).locator("..").click();
      const bounds = await canvas.locator("canvas").first().boundingBox();
      await page.mouse.move(bounds!.x + 320 + offset, bounds!.y + 220);
      await page.mouse.down();
      await page.mouse.move(bounds!.x + 460 + offset, bounds!.y + 340, { steps: 5 });
      await page.mouse.up();
    };
    await draw("Rectangle", 0);
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    const read = async () => (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    const decode = (body: string) => JSON.parse(body.split("```multica-diagram\n")[1]!.split("\n```")[0]!);
    await expect.poll(async () => decode((await read()).body).elements.length).toBe(1);
    await canvas.getByRole("radio", { name: "Text", exact: true }).locator("..").click();
    const textBounds = await canvas.locator("canvas").first().boundingBox();
    await page.mouse.click(textBounds!.x + 330, textBounds!.y + 160);
    const label = "白板 Hello $$ $&";
    await page.locator("textarea.excalidraw-wysiwyg").fill(label);
    await page.keyboard.press("Escape");
    await expect.poll(async () => decode((await read()).body).elements.some((element: { text?: string }) => element.text === label)).toBe(true);
    const first = await read();
    await context.setOffline(true);
    await draw("Ellipse", 160);
    await expect(page.getByText("Saved locally", { exact: false })).toBeVisible();
    await context.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect.poll(async () => decode((await read()).body).elements.length).toBe(3);
    await canvas.locator('input[type="file"]').setInputFiles({ name: "red.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAAH0lEQVR4nGP47+BAFcQwatCoQaMGjRo0atCoQQNvEAAugV3uHENqYgAAAABJRU5ErkJggg==", "base64") });
    await expect.poll(async () => decode((await read()).body).elements.filter((element: { type: string }) => element.type === "image").length).toBe(1);
    const saved = await read();
    const scene = decode(saved.body);
    expect(scene.elements).toContainEqual(expect.objectContaining({ type: "text", text: label }));
    expect(Object.values(scene.files)[0]).toEqual({ attachmentId: expect.any(String) });
    expect(saved.body).not.toContain("data:image");
    expect(scene.appState).not.toHaveProperty("zoom");
    await page.reload();
    await expect(canvas.locator("canvas").first()).toBeVisible();
    await expect(canvas.getByRole("alert")).toHaveCount(0);
    expect(decode((await read()).body)).toEqual(scene);
    await page.screenshot({ path: test.info().outputPath("excalidraw-editor.png") });
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    const compare = page.getByRole("switch", { name: "Compare saved versions" });
    await compare.click();
    await page.getByLabel("Left version", { exact: true }).selectOption(String(first.version));
    await page.getByLabel("Right version", { exact: true }).selectOption(String(saved.version));
    const comparison = page.getByRole("region", { name: "Version comparison" });
    const images = comparison.locator("[data-native-excalidraw] [data-document-print-graphic] img");
    await expect(images).toHaveCount(2);
    // Only the newer scene includes the solid #ff4040 test attachment.
    const containsImage = await images.evaluateAll(async (nodes) => Promise.all(nodes.map(async (node) => {
      const image = node as HTMLImageElement;
      await image.decode();
      const output = document.createElement("canvas");
      output.width = image.naturalWidth;
      output.height = image.naturalHeight;
      const ctx = output.getContext("2d")!;
      ctx.drawImage(image, 0, 0);
      const pixels = ctx.getImageData(0, 0, output.width, output.height).data;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i] === 255 && pixels[i + 1] === 64 && pixels[i + 2] === 64 && pixels[i + 3] === 255) return true;
      }
      return false;
    })));
    expect(containsImage).toEqual([false, true]);
    await expect(comparison.getByRole("button", { name: "Add image" })).toHaveCount(0);
    expect(await read()).toMatchObject({
      body: saved.body, version: saved.version, document_revision: saved.document_revision,
    });
    await compare.click();
    await page.getByRole("button", { name: new RegExp(`^v${first.version} ·`) }).click();
    await expect(canvas.locator("canvas").first()).toBeVisible();
    await expect(canvas.getByRole("button", { name: "Add image", exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: "Restore this version", exact: true }).click();
    await page.getByRole("button", { name: "Confirm restore", exact: true }).click();
    await expect(page.getByRole("button", { name: "Confirm restore", exact: true })).not.toBeVisible();
    await page.getByRole("button", { name: "Back to document", exact: true }).click();
    expect((await read()).body).toBe(first.body);
    expect(externalFonts).toEqual([]);
    expect(errors).toEqual([]);
  } finally { await context.setOffline(false); await api.cleanup(); }
});

test("keeps a continuous stroke and connected shapes across saves and reopening", async ({ page }) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Continuous whiteboard strokes", { kind: "doc", description: "Original" });
    await page.goto(`/${slug}/documents/${doc.id}`);
    await page.getByRole("button", { name: "Insert whiteboard", exact: true }).click();
    const region = page.getByRole("region", { name: "Whiteboard", exact: true });
    const canvas = region.locator("canvas").first();
    await expect(canvas).toBeVisible();
    const draw = async (tool: string, from: number, to: number, top: number, bottom: number, steps: number) => {
      await region.getByRole("radio", { name: tool, exact: true }).locator("..").click();
      const bounds = await canvas.boundingBox();
      if (!bounds) throw new Error("Missing whiteboard canvas");
      await page.mouse.move(bounds.x + from, bounds.y + top);
      await page.mouse.down();
      await page.mouse.move(bounds.x + to, bounds.y + bottom, { steps });
      await page.mouse.up();
    };
    const read = async () => (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    type Shape = { id: string; type: string; points?: number[][] };
    const decode = (body: string): { id: string; elements: Shape[] } => JSON.parse(body.split("```multica-diagram\n")[1]!.split("\n```")[0]!);
    await draw("Rectangle", 300, 400, 160, 260, 6);
    await draw("Rectangle", 590, 690, 160, 260, 6);
    await draw("Arrow", 405, 585, 210, 210, 10);
    await draw("Line", 340, 630, 305, 310, 10);
    await draw("Draw", 300, 640, 370, 420, 48);
    await expect(page.getByText("Saved", { exact: true })).toBeVisible();
    await expect.poll(async () => decode((await read()).body).elements.length).toBe(5);
    const saved = await read();
    const scene = decode(saved.body);
    const [left, right, arrow, line, stroke] = scene.elements;
    expect(left).toMatchObject({ type: "rectangle", boundElements: [{ id: arrow!.id, type: "arrow" }] });
    expect(right).toMatchObject({ type: "rectangle", boundElements: [{ id: arrow!.id, type: "arrow" }] });
    expect(arrow).toMatchObject({ type: "arrow", startBinding: { elementId: left!.id }, endBinding: { elementId: right!.id } });
    expect(line?.type).toBe("line");
    expect(stroke?.type).toBe("freedraw");
    expect(stroke?.points?.length).toBeGreaterThan(40);
    await page.reload();
    await expect(canvas).toBeVisible();
    expect(decode((await read()).body)).toEqual(scene);
    await draw("Draw", 315, 570, 440, 470, 12);
    await expect.poll(async () => decode((await read()).body).elements.length).toBe(6);
    const updated = await read();
    expect(updated.version).toBe(saved.version + 1);
    const reopened = decode(updated.body);
    expect(reopened.id).toBe(scene.id);
    expect(reopened.elements).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: stroke!.id, points: stroke!.points }),
      expect.objectContaining({ id: arrow!.id, startBinding: expect.objectContaining({ elementId: left!.id }), endBinding: expect.objectContaining({ elementId: right!.id }) }),
    ]));
    expect(errors).toEqual([]);
  } finally {
    await api.cleanup();
  }
});

test("copies a whiteboard through the editor clipboard with fresh element and group identities", async ({ page, context }) => {
  test.setTimeout(180000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Copy a grouped board", { kind: "doc" });
    const read = async () => (await api.cortexRequest(`/api/documents/${doc.id}/content`)).body;
    const base = await read();
    const id = crypto.randomUUID();
    const elements = ["first", "second"].map((name, index) => ({
      id: name, type: "rectangle", groupIds: ["shared"], x: index * 200, y: 20, width: 100, height: 80, future: "large",
    }));
    const raw = JSON.stringify({ schemaVersion: 1, id, kind: "excalidraw", elements, appState: {}, files: {} })
      .replaceAll('"large"', "900719925474099312345");
    const block = (key: string, content: string) => `<!-- multica:block ${key} -->\n${content}\n`;
    const body = "<!-- multica-document:1 -->\n\n" + [
      block(crypto.randomUUID(), "Start here"),
      block(id, "```multica-diagram\n" + raw + "\n```"),
      block(crypto.randomUUID(), "End here"),
    ].join("\n");
    const seeded = await api.cortexRequest(`/api/documents/${doc.id}/content/commit`, "POST", {
      mutation_id: crypto.randomUUID(), base_version: base.version, expected_document_revision: base.document_revision,
      body, document_format: 1,
    });
    expect(seeded.status).toBe(200);
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto(`/${slug}/documents/${doc.id}`);
    const boards = page.getByRole("region", { name: "Whiteboard", exact: true });
    await expect(boards.locator("canvas").first()).toBeVisible();
    const editor = page.locator('[data-document-body] [contenteditable="true"]').first();
    await editor.getByText("Start here", { exact: true }).click();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("ControlOrMeta+c");
    const end = editor.getByText("End here", { exact: true });
    await end.click();
    // ProseMirror may still expose the select-all range when click bubbles.
    await expect.poll(() => end.evaluate(paragraph => {
      const selection = window.getSelection();
      return selection?.isCollapsed && paragraph.contains(selection.anchorNode);
    })).toBe(true);
    await page.keyboard.press("End");
    await page.keyboard.press("ControlOrMeta+v");
    await expect(boards).toHaveCount(2);
    await expect.poll(async () => (await read()).version).toBe(base.version + 2);
    const saved = await read();
    const sources = saved.body.split("```multica-diagram\n").slice(1).map((text: string) => text.split("\n```")[0]!);
    expect(sources).toHaveLength(2);
    expect(sources[0]).toBe(raw);
    expect(sources[1].match(/900719925474099312345/g)).toHaveLength(2);
    const copy = JSON.parse(sources[1]);
    expect(copy.id).not.toBe(id);
    expect(saved.body).toContain(`<!-- multica:block ${copy.id} -->`);
    const [a, b] = copy.elements;
    expect(new Set([a.id, b.id, "first", "second"]).size).toBe(4);
    expect(a.groupIds).toEqual(b.groupIds);
    expect(a.groupIds).toHaveLength(1);
    expect(a.groupIds[0]).not.toBe("shared");
    await page.reload();
    await expect(boards).toHaveCount(2);
    expect((await read()).body).toBe(saved.body);
  } finally {
    await api.cleanup();
  }
});
