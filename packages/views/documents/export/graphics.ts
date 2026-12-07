import type { FileId } from "@excalidraw/excalidraw/element/types";
import type { BinaryFileData } from "@excalidraw/excalidraw/types";
import { api } from "@multica/core/api";
import { readDiagram } from "@multica/core/documents/diagram";
import { readExcalidrawSource } from "@multica/core/documents/excalidraw";
import {
  buildExportSvg,
  renderSvgToPngBlob,
} from "../../editor/utils/mermaid-export";
import { DocumentExportError, escaped, type DiagramRenderer } from "./model";

export async function imagePNG(
  bytes: Uint8Array,
  mime: string,
): Promise<{ blob: Blob; width: number; height: number }> {
  const url = URL.createObjectURL(
    new Blob([new Uint8Array(bytes)], { type: mime }),
  );
  try {
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new DocumentExportError(["image_decode"]));
      image.src = url;
    });
    if (
      !image.naturalWidth ||
      !image.naturalHeight ||
      image.naturalWidth * image.naturalHeight > 16000000
    )
      throw new DocumentExportError(["image_limit"]);
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new DocumentExportError(["canvas"]);
    context.drawImage(image, 0, 0);
    const blob = await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (blob) =>
          blob
            ? resolve(blob)
            : reject(new DocumentExportError(["image_encode"])),
        "image/png",
      ),
    );
    return { blob, width: canvas.width, height: canvas.height };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function nativeDiagramSVG(raw: string) {
  const diagram = readDiagram(raw);
  const minX = Math.min(0, ...diagram.nodes.map((n) => n.position.x)) - 24;
  const minY = Math.min(0, ...diagram.nodes.map((n) => n.position.y)) - 24;
  const width =
    Math.max(32, ...diagram.nodes.map((n) => n.position.x + n.width)) -
    minX +
    24;
  const height =
    Math.max(32, ...diagram.nodes.map((n) => n.position.y + n.height)) -
    minY +
    24;
  if (width * height > 4000000 || width > 4096 || height > 4096)
    throw new DocumentExportError(["diagram_limit"]);
  const nodes = new Map(diagram.nodes.map((n) => [n.id, n]));
  let svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="' +
    width +
    '" height="' +
    height +
    '" viewBox="' +
    [minX, minY, width, height].join(" ") +
    '"><rect x="' +
    minX +
    '" y="' +
    minY +
    '" width="' +
    width +
    '" height="' +
    height +
    '" fill="white"/><defs><marker id="arrow" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto"><path d="M0,0 L10,5 L0,10 Z" fill="#334155"/></marker><marker id="triangle" markerWidth="12" markerHeight="12" refX="11" refY="6" orient="auto"><path d="M1,1 L11,6 L1,11 Z" fill="white" stroke="#334155"/></marker></defs>';
  for (const edge of diagram.edges) {
    const a = nodes.get(edge.source)!,
      b = nodes.get(edge.target)!;
    const x1 = a.position.x + a.width / 2,
      y1 = a.position.y + a.height / 2;
    const dx = x1 - b.position.x - b.width / 2,
      dy = y1 - b.position.y - b.height / 2;
    const scale = Math.min(
      b.width / 2 / (Math.abs(dx) || 1),
      b.height / 2 / (Math.abs(dy) || 1),
    );
    const x2 = b.position.x + b.width / 2 + dx * scale,
      y2 = b.position.y + b.height / 2 + dy * scale;
    svg +=
      '<path d="M' +
      x1 +
      "," +
      y1 +
      " L" +
      x2 +
      "," +
      y2 +
      '" fill="none" stroke="#334155" stroke-width="2"' +
      (edge.relation === "implementation" ? ' stroke-dasharray="6 4"' : "") +
      (edge.relation === "association"
        ? ""
        : ' marker-end="url(#' +
          (edge.relation === "arrow" ? "arrow" : "triangle") +
          ')"') +
      '/><text x="' +
      (x1 + x2) / 2 +
      '" y="' +
      ((y1 + y2) / 2 - 6) +
      '" font-size="13" font-family="Arial, sans-serif" text-anchor="middle">' +
      escaped(edge.label) +
      "</text>";
  }
  for (const n of diagram.nodes) {
    const { x, y } = n.position;
    if (n.type === "decision")
      svg +=
        '<polygon points="' +
        [
          [x + n.width / 2, y],
          [x + n.width, y + n.height / 2],
          [x + n.width / 2, y + n.height],
          [x, y + n.height / 2],
        ]
          .map((p) => p.join(","))
          .join(" ") +
        '" fill="white" stroke="#334155"/>';
    else if (n.type !== "text")
      svg +=
        '<rect x="' +
        x +
        '" y="' +
        y +
        '" width="' +
        n.width +
        '" height="' +
        n.height +
        '" rx="' +
        (n.type === "rounded" ? 12 : 0) +
        '" fill="white" stroke="#334155"/>';
    const lines = [n.label, ...(n.fields ?? []), ...(n.methods ?? [])].flatMap(
      (line) => line.split("\n"),
    );
    svg +=
      '<text x="' +
      (x + 10) +
      '" y="' +
      (y + 20) +
      '" font-size="14" font-family="Arial, sans-serif" fill="#0f172a">' +
      lines
        .map(
          (line, i) =>
            '<tspan x="' +
            (x + 10) +
            '" dy="' +
            (i ? 18 : 0) +
            '">' +
            escaped(line) +
            "</tspan>",
        )
        .join("") +
      "</text>";
  }
  return { svg: svg + "</svg>", width, height };
}

export function diagramRenderer(
  documentId: string,
  workspaceId: string,
  signal: AbortSignal,
): DiagramRenderer {
  return async (kind, source, assets) => {
    signal.throwIfAborted();
    if (kind === "plantuml") {
      const result = await api.renderDocumentPlantUML(documentId, source, {
        workspaceId,
        signal,
      });
      return new Blob(
        [Uint8Array.from(atob(result.png), (char) => char.charCodeAt(0))],
        { type: "image/png" },
      );
    }
    if (kind === "mermaid") {
      const { default: mermaid } = await import("mermaid");
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: "strict",
        theme: "default",
        htmlLabels: false,
        flowchart: { htmlLabels: false },
        suppressErrorRendering: true,
      });
      const id = "document-export-" + crypto.randomUUID();
      try {
        const { svg } = await mermaid.render(id, source);
        const root = new DOMParser().parseFromString(
          svg,
          "image/svg+xml",
        ).documentElement;
        const box = (root.getAttribute("viewBox") ?? "")
          .split(/[ ,]+/)
          .map(Number);
        const width = box[2] ?? 0,
          height = box[3] ?? 0;
        if (!(width > 0 && height > 0) || width * height > 4000000)
          throw new DocumentExportError(["diagram_limit"]);
        const standalone = buildExportSvg(svg, {
          width,
          height,
          background: "#ffffff",
          fontFamily: "Arial, sans-serif",
        });
        if (!standalone) throw new DocumentExportError(["diagram_svg"]);
        return renderSvgToPngBlob(standalone, { width, height });
      } finally {
        document.getElementById(id)?.remove();
        document.getElementById("d" + id)?.remove();
      }
    }
    let scene: ReturnType<typeof readExcalidrawSource> | undefined;
    try {
      scene = readExcalidrawSource(source);
    } catch {
      /* Native flow/UML use a different validated schema. */
    }
    if (!scene) {
      const image = nativeDiagramSVG(source);
      return renderSvgToPngBlob(image.svg, image);
    }
    Reflect.set(
      window,
      "EXCALIDRAW_ASSET_PATH",
      new URL(
        window.location.protocol === "file:" ? "./excalidraw/" : "/excalidraw/",
        document.baseURI,
      ).href,
    );
    const { exportToBlob, restoreElements, getDataURL } = await import(
      "@excalidraw/excalidraw"
    );
    const files: Parameters<typeof exportToBlob>[0]["files"] = {};
    for (const [id, reference] of Object.entries(scene.files)) {
      const asset = assets.get(reference.attachmentId);
      if (!asset) throw new DocumentExportError([reference.attachmentId]);
      files[id] = {
        id: id as FileId,
        dataURL: await getDataURL(
          new Blob([new Uint8Array(asset.bytes)], { type: asset.mime }),
        ),
        mimeType: asset.mime as BinaryFileData["mimeType"],
        created: 0,
      };
    }
    return exportToBlob({
      elements: restoreElements(
        scene.elements as unknown as Parameters<typeof restoreElements>[0],
        null,
      ),
      appState: {
        ...scene.appState,
        exportBackground: true,
        exportWithDarkMode: false,
      },
      files,
      mimeType: "image/png",
      maxWidthOrHeight: 4096,
    });
  };
}
