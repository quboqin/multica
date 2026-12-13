import { expect, test, type Locator } from "@playwright/test";
import { documentBlock, documentFence, documentSourceHeader } from "../packages/core/documents/source";
import { createTestApi, loginAsDefault } from "./helpers";

test.use({ viewport: { width: 1600, height: 1100 } });

// Read the scene and its print image independently. The print image has no camera offset.
async function colors(board: Locator, print: boolean) {
  return board.evaluate(async (root, print) => {
    const pixels = new Set<string>();
    const targets = print
      ? root.querySelectorAll<HTMLImageElement>("[data-document-print-graphic] img")
      : root.querySelectorAll("canvas");
    for (const target of targets) {
      const canvas = target instanceof HTMLCanvasElement ? target : document.createElement("canvas");
      if (target instanceof HTMLImageElement) {
        await target.decode();
        canvas.width = target.naturalWidth;
        canvas.height = target.naturalHeight;
        canvas.getContext("2d")!.drawImage(target, 0, 0);
      }
      if (!canvas.width || !canvas.height) continue;
      const data = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] !== 255) continue;
        const rgb = data[i]! * 65536 + data[i + 1]! * 256 + data[i + 2]!;
        if (rgb === 0xff4040) pixels.add("attachment");
        if (rgb === 0x2860be) pixels.add("blue");
        if (rgb === 0x219654) pixels.add("green");
        if (rgb === 0xffac21) pixels.add("orange");
      }
    }
    return [...pixels].sort();
  }, print);
}

test("keeps distant whiteboard versions in view in single and side-by-side history", async ({ page }) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Whiteboard comparison", { kind: "doc" });
    const path = `/api/documents/${doc.id}/content`;
    const image = await api.uploadOfficeAttachment(doc.id, "red.png", Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAAH0lEQVR4nGP47+BAFcQwatCoQaMGjRo0atCoQQNvEAAugV3uHENqYgAAAABJRU5ErkJggg==",
      "base64",
    ));
    let saved = (await api.cortexRequest(path)).body;
    const id = crypto.randomUUID();
    const commit = async (x: number, backgroundColor: string, withImage = false) => {
      const raw = JSON.stringify({
        schemaVersion: 1, id, kind: "excalidraw", appState: {},
        elements: [
          { id: "box", type: "rectangle", x, y: 40, width: 112, height: 80, backgroundColor, fillStyle: "solid" },
          ...(withImage ? [{ id: "photo", type: "image", fileId: "red", status: "saved", x: x + 132, y: 40, width: 80, height: 80 }] : []),
        ],
        files: withImage ? { red: { attachmentId: image.id } } : {},
      });
      const result = await api.cortexRequest(path + "/commit", "POST", {
        mutation_id: crypto.randomUUID(), base_version: saved.version,
        expected_document_revision: saved.document_revision, document_format: 1,
        body: documentSourceHeader + "\n\n" + documentBlock(id, documentFence("multica-diagram", raw)),
      });
      expect(result.status).toBe(200);
      expect(result.body.version).toBe(saved.version + 1);
      saved = result.body;
      return String(saved.version);
    };
    const first = await commit(100, "#ffac21");
    const second = await commit(2600, "#219654");
    const latest = await commit(0, "#2860be", true);
    let writes = 0;
    page.on("request", request => {
      if (request.method() === "POST" && new URL(request.url()).pathname === path + "/commit") writes++;
    });
    await page.goto(`/${slug}/documents/${doc.id}`);
    await page.getByRole("tab", { name: "Versions", exact: true }).click();
    const verify = async (board: Locator, expected: readonly string[]) => {
      await expect(board.locator("canvas").first()).toBeVisible();
      await expect(board.locator('input[type="file"]')).toHaveCount(0);
      await expect.poll(() => colors(board, true)).toEqual(expected);
      await expect.configure({ soft: true }).poll(() => colors(board, false)).toEqual(expected);
    };
    const versions = [[latest, ["attachment", "blue"]], [second, ["green"]], [latest, ["attachment", "blue"]]] as const;
    for (const [version, expected] of versions) {
      await page.getByRole("button", { name: new RegExp(`^v${version} ·`) }).click();
      await verify(page.locator("article [data-native-excalidraw]"), expected);
    }
    await page.getByRole("switch", { name: "Compare saved versions" }).click();
    await page.getByLabel("Left version", { exact: true }).selectOption(first);
    const comparison = page.getByRole("region", { name: "Version comparison" });
    const boards = comparison.locator("[data-native-excalidraw]");
    for (const [version, expected] of versions) {
      await page.getByLabel("Right version", { exact: true }).selectOption(version);
      await expect(boards).toHaveCount(2);
      await verify(boards.first(), ["orange"]);
      await verify(boards.last(), expected);
    }
    await comparison.screenshot({ path: test.info().outputPath("board-comparison.png") });
    expect(writes).toBe(0);
    expect((await api.cortexRequest(path)).body).toMatchObject({
      body: saved.body, version: saved.version, document_revision: saved.document_revision,
    });
  } finally {
    await api.cleanup();
  }
});
