import { renderMermaid } from "../mermaid-browser";
import type { FileId } from "@excalidraw/excalidraw/element/types";
import type { BinaryFileData } from "@excalidraw/excalidraw/types";
import { api } from "@multica/core/api";
import { readDiagram, type Diagram } from "@multica/core/documents/diagram";
import { readExcalidrawSource } from "@multica/core/documents/excalidraw";
import {
  buildExportSvg,
  renderSvgToPngBlob,
} from "../../editor/utils/mermaid-export";
import { DocumentExportError, escaped, type DiagramRenderer } from "./model";
import { layoutDiagram, type TextMeasure } from "./diagram-layout";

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

function canvasTextMeasure(): TextMeasure {
  const context = document.createElement("canvas").getContext("2d");
  if (!context) throw new DocumentExportError(["canvas"]);
  return (text, size) => {
    context.font = `${size}px Arial, sans-serif`;
    return context.measureText(text).width;
  };
}

export function nativeDiagramSVG(
  diagram: Diagram,
  measure: TextMeasure = canvasTextMeasure(),
) {
  const layout = layoutDiagram(diagram, measure);
  const { minX, minY, width, height } = layout;
  if (
    ![minX, minY, width, height].every(Number.isFinite) ||
    width * height > 4000000 ||
    width > 4096 ||
    height > 4096
  )
    throw new DocumentExportError(["diagram_limit"]);
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${minX} ${minY} ${width} ${height}"><rect x="${minX}" y="${minY}" width="${width}" height="${height}" fill="white"/><defs><marker id="arrow" markerWidth="10" markerHeight="10" refX="9" refY="5" orient="auto"><path d="M0,0 L10,5 L0,10 Z" fill="#334155"/></marker><marker id="triangle" markerWidth="12" markerHeight="12" refX="11" refY="6" orient="auto"><path d="M1,1 L11,6 L1,11 Z" fill="white" stroke="#334155"/></marker></defs>`;
  for (const edge of layout.edges) {
    svg +=
      `<path d="${edge.path}" fill="none" stroke="#334155" stroke-width="2"` +
      (edge.relation === "implementation" ? ' stroke-dasharray="6 4"' : "") +
      (edge.relation === "association"
        ? ""
        : ` marker-end="url(#${edge.relation === "arrow" ? "arrow" : "triangle"})"`) +
      "/>";
    if (edge.moved)
      svg += `<path d="M${edge.label.x + edge.label.width / 2},${edge.label.y + edge.label.height} L${edge.anchor.x},${edge.anchor.y}" fill="none" stroke="#64748b" stroke-dasharray="2 3"/>`;
  }
  for (const node of layout.nodes) {
    const { x, y } = node.position;
    if (node.type === "decision") {
      svg += `<polygon points="${x + node.width / 2},${y} ${x + node.width},${y + node.height / 2} ${x + node.width / 2},${y + node.height} ${x},${y + node.height / 2}" fill="white" stroke="#334155"/>`;
    } else if (node.type !== "text") {
      svg += `<rect x="${x}" y="${y}" width="${node.width}" height="${node.height}" rx="${node.type === "rounded" ? 12 : 0}" fill="white" stroke="#334155"/>`;
    }
    const textX = x + (node.type === "decision" ? node.width / 4 : 0) + 10;
    const textY =
      y +
      (node.type === "decision" ? (node.height - node.textHeight) / 2 : 6) +
      14;
    svg +=
      `<text data-export-node="${escaped(node.id)}" x="${textX}" y="${textY}" font-size="14" font-family="Arial, sans-serif" fill="#0f172a" xml:space="preserve">` +
      node.lines
        .map(
          (line, index) =>
            `<tspan x="${textX}" dy="${index ? 18 : 0}">${escaped(line)}</tspan>`,
        )
        .join("") +
      "</text>";
  }
  for (const edge of layout.edges) {
    if (!edge.lines.length) continue;
    const { x, y, width: w, height: h } = edge.label;
    svg +=
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="3" fill="white"/><text data-export-edge="${escaped(edge.id)}" x="${x + 6}" y="${y + 17}" font-size="13" font-family="Arial, sans-serif" fill="#334155" xml:space="preserve">` +
      edge.lines
        .map(
          (line, index) =>
            `<tspan x="${x + 6}" dy="${index ? 17 : 0}">${escaped(line)}</tspan>`,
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
      const result = await renderPlantUML(documentId, workspaceId, source, signal);
      return new Blob(
        [Uint8Array.from(atob(result.png), (char) => char.charCodeAt(0))],
        { type: "image/png" },
      );
    }
    if (kind === "mermaid") {
      const config = {
        startOnLoad: false,
        securityLevel: "strict" as const,
        theme: "default" as const,
        htmlLabels: false,
        flowchart: { htmlLabels: false },
        suppressErrorRendering: true,
      };
      const id = "document-export-" + crypto.randomUUID();
      try {
        const { svg } = await renderMermaid(id, source, config, undefined, true, signal);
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
      const image = nativeDiagramSVG(readDiagram(source));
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

async function renderPlantUML(documentId: string, workspaceId: string, source: string, signal: AbortSignal) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await api.renderDocumentPlantUML(documentId, source, { workspaceId, signal });
    } catch (error) {
      signal.throwIfAborted();
      if (attempt >= 2 || !(error instanceof Error) || !("status" in error) || error.status !== 503) throw error;
      // The private renderer advertises Retry-After: 2 while its shared slot
      // is occupied, including by an on-page preview of this same document.
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          clearTimeout(timer);
          reject(signal.reason);
        };
        const timer = setTimeout(() => {
          signal.removeEventListener("abort", abort);
          resolve();
        }, 2000);
        signal.addEventListener("abort", abort, { once: true });
      });
    }
  }
}
