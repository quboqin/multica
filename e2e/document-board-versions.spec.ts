import { TestApiClient } from "./fixtures";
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

test("loads retained whiteboard files by version and limits a reader to the current image", async ({ page, browser }) => {
  test.setTimeout(120000);
  const api = await createTestApi();
  const reader = new TestApiClient();
  const context = await browser.newContext();
  const viewer = await context.newPage();
  try {
    const slug = await loginAsDefault(page);
    const identity = await reader.login(`board-${crypto.randomUUID()}@e2e.test`, "Whiteboard reader");
    const doc = await api.createIssue("Whiteboard files", { kind: "doc" });
    const origin = await api.createIssue("Whiteboard uploads");
    await api.addTestWorkspaceMember(doc.workspace_id, identity.user.id);
    reader.setWorkspaceId(doc.workspace_id);
    reader.setWorkspaceSlug(slug);
    await reader.markUserOnboarded();
    const url = `/api/documents/${doc.id}`;
    const id = crypto.randomUUID();
    let saved = (await api.cortexRequest(url + "/content")).body;
    // Keep both scene identities constant. Only the referenced attachment changes.
    const commit = async (color: string) => {
      const png = await page.evaluate(fill => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 32;
        const ctx = canvas.getContext("2d")!;
        ctx.fillStyle = fill;
        ctx.fillRect(0, 0, 32, 32);
        return canvas.toDataURL().split(",")[1]!;
      }, color);
      const file = await api.uploadOfficeAttachment(origin.id, "photo.png", Buffer.from(png, "base64"));
      const raw = JSON.stringify({
        schemaVersion: 1, id, kind: "excalidraw", appState: {},
        elements: [{ id: "photo", type: "image", fileId: "shared", status: "saved", x: 100, y: 80, width: 120, height: 120 }],
        files: { shared: { attachmentId: file.id } },
      });
      const result = await api.cortexRequest(url + "/content/commit", "POST", {
        mutation_id: crypto.randomUUID(), base_version: saved.version,
        expected_document_revision: saved.document_revision, document_format: 1,
        body: documentSourceHeader + "\n\n" + documentBlock(id, documentFence("multica-diagram", raw)),
      });
      expect(result.status).toBe(200);
      expect(result.body.version).toBe(saved.version + 1);
      saved = result.body;
      return { version: String(saved.version), id: file.id, metadata: `/api/attachments/${file.id}` };
    };
    const earlier = await commit("#219654");
    const current = await commit("#2860be");
    const access = await api.cortexRequest(url + "/access", "PUT", {
      scope: "private", scope_role: "view", expected_revision: 1,
      collaborators: [{ user_id: identity.user.id, role: "view" }],
    });
    expect(access.status).toBe(200);
    expect((await api.cortexRequest("/api/issues/" + origin.id, "DELETE")).status).toBe(204);
    expect((await api.cortexRequest(earlier.metadata)).status).toBe(200);
    expect((await reader.cortexRequest(earlier.metadata)).status).toBe(404);
    expect((await reader.cortexRequest(current.metadata)).status).toBe(200);
    const path = `/${slug}/documents/${doc.id}`;
    await page.goto(path);
    const check = async (board: Locator, color: string) => {
      await expect(board.locator("canvas").first()).toBeVisible();
      await expect.poll(async () => [await colors(board, false), await colors(board, true)]).toEqual([[color], [color]]);
    };
    const editor = page.getByRole("region", { name: "Whiteboard", exact: true });
    await check(editor, "blue");
    await editor.getByRole("radio", { name: "Rectangle", exact: true }).locator("..").click();
    const bounds = await editor.locator("canvas").first().boundingBox();
    if (!bounds) throw new Error("Missing whiteboard canvas");
    await page.mouse.move(bounds.x + 160, bounds.y + 200);
    await page.mouse.down();
    await page.mouse.move(bounds.x + 240, bounds.y + 280, { steps: 5 });
    await page.mouse.up();
    await expect.poll(async () => (await api.cortexRequest(url + "/content")).body.version).toBe(saved.version + 1);
    const edited = (await api.cortexRequest(url + "/content")).body;
    expect(edited.document_revision).toBe(saved.document_revision + 1);
    const scene = JSON.parse(edited.body.split("```multica-diagram\n")[1].split("\n```")[0]);
    expect(scene.elements).toEqual([
      expect.objectContaining({ id: "photo", fileId: "shared" }),
      expect.objectContaining({ type: "rectangle" }),
    ]);
    expect(scene.files.shared.attachmentId).toBe(current.id);
    saved = edited;
    const comparison = page.getByRole("region", { name: "Version comparison" });
    const boards = comparison.locator("[data-native-excalidraw]");
    const compare = async () => {
      await page.getByRole("tab", { name: "Versions", exact: true }).click();
      await page.getByRole("switch", { name: "Compare saved versions" }).click();
      await page.getByLabel("Left version", { exact: true }).selectOption(earlier.version);
      await page.getByLabel("Right version", { exact: true }).selectOption(current.version);
      await expect(boards).toHaveCount(2);
      await check(boards.first(), "green");
      await check(boards.last(), "blue");
    };
    await compare();
    await comparison.screenshot({ path: test.info().outputPath("retained.png") });
    await viewer.addInitScript(token => {
      if (window.top !== window) return;
      localStorage.setItem("multica_token", token!);
      localStorage.setItem("multica:chat:isOpen", "false");
    }, reader.getToken());
    const loaded = viewer.waitForResponse(response =>
      new URL(response.url()).pathname === url + "/content" && response.request().method() === "GET",
    );
    await viewer.goto(path);
    expect((await loaded).status()).toBe(200);
    const visible = viewer.locator("[data-native-excalidraw]");
    await check(visible, "blue");
    await expect(visible.locator('input[type="file"]')).toHaveCount(0);
    const ownerAccess = page.waitForResponse(response =>
      new URL(response.url()).pathname === url + "/access" && response.request().method() === "GET",
    );
    const revoked = await api.cortexRequest(url + "/access", "PUT", {
      scope: "private", scope_role: "view", expected_revision: access.body.revision, collaborators: [],
    });
    expect(revoked.status).toBe(200);
    await expect(visible).toHaveCount(0);
    expect((await reader.cortexRequest(current.metadata)).status).toBe(404);
    expect((await reader.cortexRequest(current.metadata + "/download")).status).toBe(404);
    // Changing the audience invalidates both sessions and unmounts the comparison.
    expect((await ownerAccess).status()).toBe(200);
    await check(editor, "blue");
    await compare();
    expect((await api.cortexRequest(url + "/content")).body).toMatchObject({
      body: saved.body, version: saved.version, document_revision: saved.document_revision,
    });
  } finally {
    await context.close();
    await reader.cleanup();
    await api.cleanup();
  }
});
