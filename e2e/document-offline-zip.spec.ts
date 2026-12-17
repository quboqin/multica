import { expect, test } from "@playwright/test";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createTestApi, loginAsDefault } from "./helpers";

// Use the workspace's Markdown reader independently of the export serializer.
const { marked } = createRequire(new URL("../apps/mobile/package.json", import.meta.url))("marked");
const { unzipSync } = createRequire(new URL("../packages/views/package.json", import.meta.url))("fflate");

test("a relocated Markdown ZIP opens offline with both original same-name images", async ({ browser, page }, info) => {
  const api = await createTestApi();
  const offline = await browser.newContext({ offline: true, serviceWorkers: "block" });
  try {
    const slug = await loginAsDefault(page);
    const doc = await api.createIssue("Portable images", { kind: "doc", description: "Initial" });
    const samples = [
      { label: "Amber", color: "#d99000", width: 120, height: 48 },
      { label: "Blue", color: "#2266cc", width: 48, height: 120 },
    ];
    const images = [];
    for (const sample of samples) {
      const png = await page.evaluate(({ color, width, height }) => {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d")!;
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, width, height);
        return canvas.toDataURL("image/png").split(",")[1]!;
      }, sample);
      const bytes = Buffer.from(png, "base64");
      const attachment = await api.uploadOfficeAttachment(doc.id, "same.png", bytes);
      images.push({ ...sample, bytes, id: attachment.id });
    }
    const path = `/api/documents/${doc.id}/content`;
    const base = (await api.cortexRequest(path)).body;
    const body = images.map(image => `![${image.label}](/api/attachments/${image.id}/download)`).join("\n\n");
    const saved = await api.cortexRequest(path + "/commit", "POST", {
      mutation_id: randomUUID(), document_format: 0, body,
      base_version: base.version, expected_document_revision: base.document_revision,
    });
    expect(saved.status).toBe(200);
    await page.goto(`/${slug}/documents/${doc.id}`);
    await page.getByRole("button", { name: "Export document", exact: true }).click();
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Markdown ZIP", exact: true }).click();
    const archive = info.outputPath("export.zip");
    await (await download).saveAs(archive);
    const files: Record<string, Uint8Array> = unzipSync(await readFile(archive));
    const original = info.outputPath("original");
    for (const [name, bytes] of Object.entries(files)) {
      expect(name).toMatch(/^(?:[\w.-]+\.(?:md|json)|assets\/[\w-]+\.png)$/);
      const destination = join(original, name);
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, bytes);
    }
    const moved = info.outputPath("搬移后的素材包 offline");
    await rename(original, moved);
    const markdown = await readFile(join(moved, "document.md"), "utf8");
    const reader = join(moved, "reader.html");
    const policy = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src file:">`;
    await writeFile(reader, '<meta charset="utf-8">' + policy + "<main>" + marked.parse(markdown) + "</main>");
    const requests: string[] = [];
    offline.on("request", request => requests.push(new URL(request.url()).protocol));
    const tab = await offline.newPage();
    await tab.goto(pathToFileURL(reader).href);
    const pictures = tab.getByRole("img");
    await expect(pictures).toHaveCount(2);
    for (const [index, expected] of images.entries()) {
      const image = pictures.nth(index);
      await expect(image).toHaveAccessibleName(expected.label);
      const src = await image.getAttribute("src");
      expect(src).toMatch(/^assets\/[\w-]+\.png$/);
      expect((await readFile(join(moved, src!))).equals(expected.bytes)).toBe(true);
      expect(await image.evaluate(async (img: HTMLImageElement) => {
        await img.decode();
        return [img.naturalWidth, img.naturalHeight];
      })).toEqual([expected.width, expected.height]);
    }
    expect(requests.filter(protocol => protocol !== "file:")).toEqual([]);
    await tab.locator("main").screenshot({ path: info.outputPath("offline.png") });
  } finally {
    await offline.close();
    await api.cleanup();
  }
});
