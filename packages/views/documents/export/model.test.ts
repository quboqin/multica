import { webcrypto } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { unzipSync, strFromU8 } from "fflate";
import {
  documentBlock,
  documentFence,
  documentSourceHeader,
} from "@multica/core/documents/source";
import type { DocumentExportSnapshot } from "@multica/core/documents/schema";
import { buildReading, collectAssets, sha256, type ExportAsset } from "./model";
import { createDOCX, createMarkdownZIP } from "./files";
import { nativeDiagramSVG } from "./graphics";

vi.stubGlobal("crypto", webcrypto);
afterAll(() => vi.unstubAllGlobals());
const png = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aZ1sAAAAASUVORK5CYII=",
  ),
  (c) => c.charCodeAt(0),
);
async function snapshot(body: string): Promise<DocumentExportSnapshot> {
  return {
    body,
    title: "Export 中文",
    source_hash: await sha256(new TextEncoder().encode(body)),
    version: 3,
    document_revision: 4,
    document_format: body.startsWith(documentSourceHeader) ? 1 : 0,
    supported_format_versions: [0, 1],
    merged: false,
    missing_resources: [],
    resources: [],
  };
}
const signal = () => new AbortController().signal;
describe("fixed document exports", () => {
  it("rewrites a bare attachment URL to packaged bytes without linkifying code", async () => {
    const id = crypto.randomUUID();
    const url = "https://workspace.example/api/attachments/" + id + "/download";
    const source = await snapshot(url + "\n\n`" + url + "`");
    const assets = new Map<string, ExportAsset>([
      [
        id,
        {
          path: "assets/" + id + ".png",
          bytes: png,
          mime: "image/png",
          sha256: await sha256(png),
        },
      ],
    ]);
    const reading = await buildReading(source, assets, vi.fn(), signal());
    expect(reading.root.querySelectorAll("a")).toHaveLength(1);
    expect(reading.root.querySelector("a")?.getAttribute("href")).toBe(
      "assets/" + id + ".png",
    );
    expect(reading.root.querySelector("code")?.textContent).toBe(url);
  });
  it("packages two actual images and lossless source; DOCX embeds both with headings, lists and tables", async () => {
    const ids = [crypto.randomUUID(), crypto.randomUUID()];
    const body =
      "# Saved title\n\n**Bold** and *italic*\n\n1. First\n2. Second\n\n| A | B |\n| --- | --- |\n| 2 | 3 |\n\n![one](/api/attachments/" +
      ids[0] +
      "/download)\n\n<img src='/api/attachments/" +
      ids[1] +
      "/download' alt='two'>";
    const snap = await snapshot(body);
    snap.resources = ids.map((id) => ({
      attachment_id: id,
      filename: "same.png",
      content_type: "image/png",
      size_bytes: png.length,
      sha256: "",
      download_url: "/api/attachments/" + id + "/download",
    }));
    for (const r of snap.resources) r.sha256 = await sha256(png);
    const assets = await collectAssets(snap, async () => png, signal());
    const reading = await buildReading(snap, assets, vi.fn(), signal());
    const archive = unzipSync(
      new Uint8Array(
        await (await createMarkdownZIP(reading, signal())).arrayBuffer(),
      ),
    );
    expect(strFromU8(archive["document.source.md"]!)).toBe(body);
    const markdown = strFromU8(archive["document.md"]!);
    expect(markdown).not.toContain("/api/attachments/");
    expect(markdown).toContain("# Saved title");
    for (const id of ids) expect(archive["assets/" + id + ".png"]).toEqual(png);
    const docx = await createDOCX(reading, async () => ({
      blob: new Blob([png], { type: "image/png" }),
      width: 1,
      height: 1,
    }));
    const office = unzipSync(new Uint8Array(await docx.arrayBuffer()));
    expect(
      Object.keys(office).some(
        (key) => key.startsWith("word/media/") && key.endsWith(".png"),
      ),
    ).toBe(true);
    const xml = strFromU8(office["word/document.xml"]!);
    expect(xml).toContain("Export 中文");
    expect(xml).toContain("Saved title");
    expect(xml).toContain("<w:tbl>");
    expect(xml).toContain("<w:b/>");
    expect(xml.match(/<w:drawing>/g)).toHaveLength(2);
  });
  it("uses confirmed sheet values and traverses nested columns in reading order", async () => {
    const sheet = crypto.randomUUID(),
      columns = crypto.randomUUID(),
      col = crypto.randomUUID(),
      text = crypto.randomUUID();
    const sheetRaw = JSON.stringify({
      schemaVersion: 1,
      id: sheet,
      rows: ["r"],
      columns: ["c"],
      cells: { "r:c": { formula: "=2+3", styleId: "bold" } },
      styles: { bold: { bold: true, background: "FFEEDD" } },
    });
    const child =
      documentSourceHeader +
      "\n\n" +
      documentBlock(text, "## Inside") +
      documentBlock(sheet, documentFence("multica-sheet", sheetRaw));
    const body =
      documentSourceHeader +
      "\n\n" +
      documentBlock(
        columns,
        documentFence(
          "multica-columns",
          JSON.stringify({
            schemaVersion: 1,
            id: columns,
            columns: [{ id: col, body: child }],
          }),
        ),
      );
    const snap = await snapshot(body);
    snap.sheets = { [sheet]: { cells: { "r:c": { display: "5" } } } };
    const reading = await buildReading(snap, new Map(), vi.fn(), signal());
    expect(reading.root.querySelector("td")?.textContent).toBe("5");
    expect(reading.root.querySelector("td")?.style.fontWeight).toBe("bold");
    snap.sheets = undefined;
    await expect(
      buildReading(snap, new Map(), vi.fn(), signal()),
    ).rejects.toThrow(sheet);
  });
  it("rejects missing/tampered bytes, external images and unknown blocks instead of reporting partial success", async () => {
    const id = crypto.randomUUID(),
      snap = await snapshot("![external](https://example.invalid/a.png)");
    const render = vi.fn();
    await expect(
      buildReading(snap, new Map(), render, signal()),
    ).rejects.toThrow("example.invalid");
    snap.resources = [
      {
        attachment_id: id,
        filename: "a.png",
        content_type: "image/png",
        size_bytes: png.length,
        sha256: "0".repeat(64),
        download_url: "/api/attachments/" + id + "/download",
      },
    ];
    await expect(
      collectAssets(snap, async () => png, signal()),
    ).rejects.toThrow(id);
    const body =
      documentSourceHeader +
      "\n\n" +
      documentBlock(
        id,
        documentFence("multica-future", '{"n":9007199254740993}'),
      );
    await expect(
      buildReading(await snapshot(body), new Map(), render, signal()),
    ).rejects.toThrow(id);
    const bad = await snapshot(
      "<script>fetch('https://example.invalid')</script>",
    );
    await expect(
      buildReading(bad, new Map(), render, signal()),
    ).rejects.toThrow("script");
  });
  it("renders each graphic from fixed source and keeps generated bytes in the ZIP", async () => {
    const id = crypto.randomUUID(),
      raw = JSON.stringify({
        schemaVersion: 1,
        id,
        kind: "uml",
        nodes: [],
        edges: [],
      });
    const snap = await snapshot(
      documentSourceHeader +
        "\n\n" +
        documentBlock(id, documentFence("multica-diagram", raw)),
    );
    const render = vi.fn(async () => new Blob([png], { type: "image/png" }));
    const reading = await buildReading(
      snap,
      new Map<string, ExportAsset>(),
      render,
      signal(),
    );
    expect(render).toHaveBeenCalledWith("multica-diagram", raw, reading.assets);
    expect(reading.assets.get("diagram-1")?.bytes).toEqual(png);
    const svg = nativeDiagramSVG(
      JSON.stringify({
        schemaVersion: 1,
        id,
        kind: "uml",
        nodes: [
          {
            id: "a",
            type: "class",
            label: "<Account>",
            position: { x: 0, y: 0 },
            width: 180,
            height: 100,
            fields: ["+ name"],
            methods: ["+ save()"],
          },
        ],
        edges: [],
      }),
    );
    expect(svg.svg).toContain("&lt;Account&gt;");
    expect(svg.svg).toContain("+ save()");
  });
});
