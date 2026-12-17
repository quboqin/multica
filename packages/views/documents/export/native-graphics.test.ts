import { webcrypto } from "node:crypto";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { createDiagram, readDiagram } from "@multica/core/documents/diagram";
import { createExcalidrawSource, readExcalidrawSource } from "@multica/core/documents/excalidraw";
import { documentBlock, documentFence, documentSourceHeader } from "@multica/core/documents/source";
import type { DocumentExportSnapshot } from "@multica/core/documents/schema";
import { buildReading, sha256 } from "./model";
import { diagramRenderer, nativeDiagramSVG } from "./graphics";

vi.mock("@multica/core/documents/diagram", { spy: true });
vi.mock("@multica/core/documents/excalidraw", { spy: true });
vi.mock("../../editor/utils/mermaid-export", () => ({
  renderSvgToPngBlob: async () => new Blob(["diagram"], { type: "image/png" }),
}));
vi.mock("@excalidraw/excalidraw", () => ({
  getDataURL: vi.fn(),
  restoreElements: (elements: unknown) => elements,
  exportToBlob: async () => new Blob(["scene"], { type: "image/png" }),
}));

vi.stubGlobal("crypto", webcrypto);
afterAll(() => vi.unstubAllGlobals());
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  Reflect.deleteProperty(window, "EXCALIDRAW_ASSET_PATH");
});

const header = documentSourceHeader + "\n\n";
const graphic = (raw: string) => documentBlock(JSON.parse(raw).id, documentFence("multica-diagram", raw));

async function exportBody(body: string) {
  const snapshot: DocumentExportSnapshot = {
    body, title: "Fixed", version: 3, document_revision: 4, document_format: 1,
    source_hash: await sha256(new TextEncoder().encode(body)),
    supported_format_versions: [0, 1], merged: false, missing_resources: [], resources: [],
  };
  const signal = new AbortController().signal;
  return buildReading(snapshot, new Map(), diagramRenderer("doc", "ws", signal), signal);
}

it("decodes each native graphic once while exporting a fixed nested snapshot in reading order", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    measureText: (text: string) => ({ width: text.length * 7 }),
  } as CanvasRenderingContext2D);
  const flow = createDiagram("flowchart");
  const uml = createDiagram("uml");
  const scene = createExcalidrawSource();
  const id = crypto.randomUUID();
  const body = header + graphic(flow) + documentBlock(id, documentFence("multica-columns", JSON.stringify({
    id, schemaVersion: 1, columns: [
      { id: crypto.randomUUID(), body: header + graphic(scene) },
      { id: crypto.randomUUID(), body: header + graphic(uml) },
    ],
  })));
  const reading = await exportBody(body);
  expect(reading.snapshot.body).toBe(body);
  expect(Array.from(reading.root.querySelectorAll("img"), img => [img.getAttribute("src"), img.alt])).toEqual(
    [1, 2, 3].map(n => ["assets/diagram-" + n + ".png", "multica-diagram"]),
  );
  expect(Array.from(reading.assets.values(), asset => new TextDecoder().decode(asset.bytes))).toEqual(["diagram", "scene", "diagram"]);
  expect(vi.mocked(readDiagram).mock.calls).toEqual([[flow], [uml]]);
  expect(vi.mocked(readExcalidrawSource).mock.calls).toEqual([[scene]]);
});

it("fails on missing image resources without switching decoders", async () => {
  const attachmentId = crypto.randomUUID();
  const scene = JSON.stringify({
    ...JSON.parse(createExcalidrawSource()), files: { image: { attachmentId } },
    elements: [{ id: "e", type: "image", fileId: "image", x: 0, y: 0, width: 10, height: 10 }],
  });
  await expect(exportBody(header + graphic(scene))).rejects.toThrow(attachmentId);
  expect(readDiagram).not.toHaveBeenCalled();
});

it("keeps unknown structured kinds out of source renderers and rejects invalid native models", async () => {
  const id = crypto.randomUUID();
  for (const kind of ["plantuml", "mermaid", "future"]) {
    const raw = JSON.stringify({ id, kind, schemaVersion: 1 });
    await expect(exportBody(header + graphic(raw))).rejects.toThrow(id);
  }
  const invalid = JSON.stringify({ id, kind: "excalidraw", schemaVersion: 1, elements: [{}] });
  await expect(exportBody(header + graphic(invalid))).rejects.toThrow();
  expect(vi.mocked(readExcalidrawSource).mock.calls).toEqual([[invalid]]);
  expect(readDiagram).not.toHaveBeenCalled();
});

it("exports all parallel arrows at the native element limit without inflating a small scene past the image limit", () => {
  const diagram = readDiagram(createDiagram("flowchart"));
  diagram.nodes = ["a", "b"].map((id, index) => ({
    id, label: id, type: "rectangle", position: { x: index * 450, y: 0 },
    width: 160, height: 80,
  }));
  diagram.edges = Array.from({ length: 998 }, (_, index) => ({
    id: String(index), label: "", relation: "arrow", source: "a", target: "b",
  }));
  const { svg } = nativeDiagramSVG(diagram, text => text.length * 12);
  const xml = new DOMParser().parseFromString(svg, "image/svg+xml");
  const arrows = Array.from(xml.querySelectorAll("path[marker-end]"));
  expect(arrows).toHaveLength(998);
  expect(new Set(arrows.map(path => path.getAttribute("d"))).size).toBe(998);
});

it("keeps repeated labels separate and rejects oversized diagrams without dropping text", () => {
  const diagram = readDiagram(createDiagram("uml"));
  diagram.nodes = ["a", "b"].map((id, index) => ({
    id, label: id, type: "class", position: { x: index * 480, y: 0 },
    width: 128, height: 96,
  }));
  diagram.edges = Array.from({ length: 998 }, (_, index) => ({
    id: String(index), source: "a", target: "b", relation: "implementation", label: "确认 Confirm",
  }));
  const measure = (text: string) => text.length * 8;
  const edges = diagram.edges.slice(0, 80);
  const { svg } = nativeDiagramSVG({ ...diagram, edges }, measure);
  const xml = new DOMParser().parseFromString(svg, "image/svg+xml");
  const labels = Array.from(xml.querySelectorAll("[data-export-edge]"));
  expect(labels.map(text => [text.getAttribute("data-export-edge"), text.textContent]))
    .toEqual(edges.map(edge => [edge.id, edge.label]));
  const rows = labels.map(text => Number(text.getAttribute("y"))).sort((a, b) => a - b);
  for (let i = 1; i < rows.length; i++) {
    expect(rows[i]! - rows[i - 1]!).toBeGreaterThanOrEqual(29);
  }

  const source = JSON.stringify(diagram);
  expect(() => nativeDiagramSVG(diagram, measure)).toThrow("diagram_limit");
  expect(JSON.stringify(diagram)).toBe(source);
});
