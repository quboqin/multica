import { fromMarkdown } from "mdast-util-from-markdown";
import { gfm } from "micromark-extension-gfm";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { fromHtml } from "hast-util-from-html";
import { preprocessLinks } from "@multica/ui/markdown/linkify";
import {
  isAllowedFileCardHref,
  paragraphFileCard,
} from "@multica/ui/markdown/file-cards";
import type { Nodes as MarkdownNode } from "mdast";
type HtmlNode = ReturnType<typeof fromHtml>["children"][number];
import {
  markdownDiagramFences,
  parseDocumentSource,
  type DocumentSourceBlock,
  type DocumentSource,
} from "@multica/core/documents/source";
import { diagramBlockMathRanges } from "@multica/core/documents/block-math";
import { readSheet, type NativeSheet } from "@multica/core/documents/sheet";
import { readingLists } from "../reading-lists";
import { nativeGraphicKind } from "../native-graphic-kind";
import { sheetBorder, sheetColumnPixels, sheetRowPoints } from "./sheet-format";
import type { DocumentExportSnapshot } from "@multica/core/documents/schema";

export const maxExportBytes = 50 * 1024 * 1024;
export const maxExportResources = 256;
export interface ExportAsset {
  path: string;
  bytes: Uint8Array;
  mime: string;
  sha256: string;
}
export interface ExportReading {
  snapshot: DocumentExportSnapshot;
  root: HTMLElement;
  assets: Map<string, ExportAsset>;
  sheets: Map<HTMLElement, NativeSheet>;
}
type GraphicKind = "mermaid" | "plantuml" | "flowchart" | "uml" | "excalidraw";
export type DiagramRenderer = (
  kind: GraphicKind,
  source: string,
  assets: Map<string, ExportAsset>,
) => Promise<Blob>;
export class DocumentExportError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join("\n"));
  }
}
function readingMarkdown(
  body: string,
  fences: ReadonlyMap<number, ReturnType<typeof markdownDiagramFences>[number]>,
) {
  const parse = (markdownSource: string) => ({
    markdownSource,
    tree: fromMarkdown(markdownSource, {
      extensions: [gfm()],
      mdastExtensions: [gfmFromMarkdown()],
    }),
  });
  const initial = parse(preprocessLinks(body));
  const projected = readingLists(initial.markdownSource, initial.tree);
  const reading = {
    ...(projected.lines.size ? parse(projected.body) : initial),
    typed: projected.lines,
  };
  if (!fences.size) return reading;
  // Typed lists and GFM can disagree on both ends of a fence. A one-line
  // block placeholder cannot swallow the following item. Identify it only
  // by its physical line, leaving real thematic breaks untouched.
  const hidden = new Map(fences);
  function visit(node: MarkdownNode) {
    if (node.type === "code" && node.position) {
      const { start, end } = node.position;
      const fence = hidden.get(start.line);
      if (fence && fence.language === node.lang && fence.endLine === end.line)
        hidden.delete(start.line);
    } else if ("children" in node) node.children.forEach(visit);
  }
  visit(reading.tree);
  if (!hidden.size) return reading;
  const lines = reading.markdownSource.split(/\r\n?|\n/);
  for (const { startLine, endLine } of hidden.values()) {
    const indent = /^[ >\t]*/.exec(lines[startLine - 1]!)![0];
    // Wide typed markers can leave four or more spaces before a quote.
    // GFM would then treat the placeholder itself as indented code.
    const prefix = indent.split(">").map(space => space.replaceAll("\t", "").slice(0, 3)).join(">");
    lines[startLine - 1] = prefix + "***";
    lines.fill(prefix, startLine, endLine);
  }
  return { ...parse(lines.join("\n")), typed: projected.lines };
}

export async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
export function escaped(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
export function attachmentID(url: string): string | undefined {
  try {
    return new URL(url, "https://document.invalid").pathname
      .match(/^\/api\/attachments\/([0-9a-f-]{36})\/download$/i)?.[1]
      ?.toLowerCase();
  } catch {
    return undefined;
  }
}
const extensions: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "application/pdf": "pdf",
};
export async function collectAssets(
  snapshot: DocumentExportSnapshot,
  read: (id: string) => Promise<Uint8Array>,
  signal: AbortSignal,
) {
  const assets = new Map<string, ExportAsset>();
  if (snapshot.missing_resources.length)
    throw new DocumentExportError(snapshot.missing_resources);
  if (
    snapshot.resources.length > maxExportResources ||
    snapshot.resources.reduce((n, r) => n + r.size_bytes, 0) > maxExportBytes
  )
    throw new DocumentExportError(["resource_limit"]);
  if (
    (await sha256(new TextEncoder().encode(snapshot.body))) !==
    snapshot.source_hash
  )
    throw new DocumentExportError(["source_hash"]);
  for (const resource of snapshot.resources) {
    signal.throwIfAborted();
    const bytes = await read(resource.attachment_id);
    if (
      bytes.length !== resource.size_bytes ||
      (await sha256(bytes)) !== resource.sha256
    )
      throw new DocumentExportError([resource.attachment_id]);
    const suffix =
      extensions[resource.content_type] ??
      resource.filename.match(/\.([a-z0-9]{1,10})$/i)?.[1] ??
      "bin";
    assets.set(resource.attachment_id, {
      path: "assets/" + resource.attachment_id + "." + suffix,
      bytes,
      mime: resource.content_type,
      sha256: resource.sha256,
    });
  }
  return assets;
}

export async function buildReading(
  snapshot: DocumentExportSnapshot,
  assets: Map<string, ExportAsset>,
  render: DiagramRenderer,
  signal: AbortSignal,
): Promise<ExportReading> {
  let serial = 0;
  let resourceBytes = [...assets.values()].reduce(
    (n, asset) => n + asset.bytes.length,
    0,
  );
  const problems: string[] = [];
  const diagram = async (kind: GraphicKind, source: string) => {
    signal.throwIfAborted();
    const blob = await render(kind, source, assets);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    resourceBytes += bytes.length;
    if (resourceBytes > maxExportBytes || assets.size >= maxExportResources)
      throw new DocumentExportError(["resource_limit"]);
    const key = "diagram-" + ++serial;
    const path = "assets/" + key + ".png";
    if (blob.type !== "image/png") throw new DocumentExportError([key]);
    assets.set(key, {
      path,
      bytes,
      mime: blob.type,
      sha256: await sha256(bytes),
    });
    const alt = kind === "mermaid" || kind === "plantuml" ? kind : "multica-diagram";
    return '<p><img src="' + path + '" alt="' + alt + '"></p>';
  };
  // Only the GFM parser can mark a task. Literal brackets and authored
  // HTML travel through the same intermediate HTML as the generated list.
  let taskMarker: string | undefined;
  let typedMarker: string | undefined;
  const markdown = async (body: string, derived?: DocumentSourceBlock["sourceDiagrams"]) => {
    const fences = new Map(markdownDiagramFences(body, derived).map(f => [f.startLine, f]));
    const { markdownSource, tree, typed } = readingMarkdown(body, fences);
    const math = markdownSource.includes("!file[") && markdownSource.includes("$$")
      ? diagramBlockMathRanges(markdownSource, tree.children) : [];
    const definitions = new Map(
      tree.children
        .filter((n) => n.type === "definition")
        .map((n) => [n.identifier, n.url]),
    );
    const nodeHTML = async (node: MarkdownNode, parent?: MarkdownNode): Promise<string> => {
      const children = async () => {
        let result = "";
        if ("children" in node)
          for (const child of node.children) result += await nodeHTML(child, node);
        return result;
      };
      switch (node.type) {
        case "root":
          return children();
        case "text":
          return escaped(node.value);
        case "paragraph": {
          // GFM removes the checkbox from the first paragraph. A file link
          // on that same line is still inline, just as it is in the editor.
          const [prefix, link] = node.children;
          const inlineTaskLink =
            parent?.type === "listItem" &&
            typeof parent.checked === "boolean" &&
            parent.position?.start.line === link?.position?.start.line &&
            prefix?.type === "text" && prefix.value === "!file";
          // Keep soft lines on either side of a card in the same container.
          // In particular, don't reparse the rest of a list or quote.
          let result = "";
          let prose = "";
          for (let i = 0; i < node.children.length; i++) {
            const current = node.children[i]!;
            const card = inlineTaskLink && i === 0
              ? undefined
              : paragraphFileCard(markdownSource, node, i);
            if (card && current.type === "text" && !math.some(r => r.start <= card.offset && card.offset < r.end)) {
              prose += escaped(current.value.slice(0, -5).replace(/\r?\n$/, ""));
              if (prose) result += "<p>" + prose + "</p>";
              result += `<p><a href="${escaped(card.href)}">${escaped(card.filename)}</a></p>`;
              prose = "";
              i++;
            } else {
              const part = await nodeHTML(current);
              prose += result && !prose ? part.replace(/^\r?\n/, "") : part;
            }
          }
          if (result) return result + (prose ? "<p>" + prose + "</p>" : "");
          if (
            !inlineTaskLink &&
            node.children.length === 2 &&
            prefix?.type === "text" &&
            prefix.value === "!file" &&
            link?.type === "link" &&
            isAllowedFileCardHref(link.url)
          )
            return "<p>" + (await nodeHTML(link)) + "</p>";
          return "<p>" + prose + "</p>";
        }
        case "heading":
          return (
            "<h" +
            node.depth +
            ">" +
            (await children()) +
            "</h" +
            node.depth +
            ">"
          );
        case "strong":
          return "<strong>" + (await children()) + "</strong>";
        case "emphasis":
          return "<em>" + (await children()) + "</em>";
        case "delete":
          return "<del>" + (await children()) + "</del>";
        case "inlineCode":
          return "<code>" + escaped(node.value) + "</code>";
        case "break":
          return "<br>";
        case "thematicBreak": {
          const line = node.position!.start.line;
          const fence = fences.get(line);
          if (!fence) return "<hr>";
          fences.delete(line);
          return diagram(fence.language, fence.source);
        }
        case "blockquote":
          return "<blockquote>" + (await children()) + "</blockquote>";
        case "list":
          return (
            (node.ordered ? '<ol start="' + (node.start ?? 1) + '">' : "<ul>") +
            (await children()) +
            (node.ordered ? "</ol>" : "</ul>")
          );
        case "listItem": {
          let content = await children();
          if (node.position && typed.has(node.position.start.line)) {
            typedMarker ??= crypto.randomUUID();
            return '<li data-typed-marker="' + typedMarker + '">' + content + "</li>";
          }
          if (typeof node.checked === "boolean") {
            const mark = node.checked ? "[x] " : "[ ] ";
            content = content.startsWith("<p>")
              ? "<p>" + mark + content.slice(3)
              : mark + content;
            taskMarker ??= crypto.randomUUID();
            return '<li data-gfm-task="' + taskMarker + '">' + content + "</li>";
          }
          return "<li>" + content + "</li>";
        }
        case "image":
          return (
            '<img src="' +
            escaped(node.url) +
            '" alt="' +
            escaped(node.alt ?? "") +
            '">'
          );
        case "imageReference": {
          const url = definitions.get(node.identifier);
          if (!url) {
            problems.push(node.identifier);
            return "";
          }
          return (
            '<img src="' +
            escaped(url) +
            '" alt="' +
            escaped(node.alt ?? "") +
            '">'
          );
        }
        case "link":
          return (
            '<a href="' + escaped(node.url) + '">' + (await children()) + "</a>"
          );
        case "linkReference": {
          const url = definitions.get(node.identifier);
          if (!url) {
            problems.push(node.identifier);
            return "";
          }
          return (
            '<a href="' + escaped(url) + '">' + (await children()) + "</a>"
          );
        }
        case "table": {
          const rows = await Promise.all(
            node.children.map(async (row, index) => {
              const cells = await Promise.all(
                row.children.map(async (cell, column) => {
                  const tag = index === 0 ? "th" : "td";
                  return (
                    "<" +
                    tag +
                    ' data-table-align="' +
                    (node.align?.[column] ?? "left") +
                    '">' +
                    (await Promise.all(cell.children.map(child => nodeHTML(child)))).join("") +
                    "</" +
                    tag +
                    ">"
                  );
                }),
              );
              return "<tr>" + cells.join("") + "</tr>";
            }),
          );
          return "<table>" + rows.join("") + "</table>";
        }
        case "tableRow":
          return "<tr>" + (await children()) + "</tr>";
        case "tableCell":
          return "<td>" + (await children()) + "</td>";
        case "code": {
          if (node.lang !== "mermaid" && node.lang !== "plantuml")
            return "<pre><code>" + escaped(node.value) + "</code></pre>";
          const { start, end } = node.position!;
          const fence = fences.get(start.line);
          if (!fence) {
            const literal = markdownSource.slice(start.offset, end.offset);
            return "<pre><code>" + escaped(literal) + "</code></pre>";
          }
          if (fence.language !== node.lang || fence.endLine !== end.line)
            throw new DocumentExportError([node.lang]);
          fences.delete(start.line);
          return diagram(fence.language, fence.source);
        }
        case "html":
          return node.value;
        case "definition":
          return "";
        default:
          throw new DocumentExportError([node.type]);
      }
    };
    const result = await nodeHTML(tree);
    if (fences.size) throw new DocumentExportError([...fences.values()].map(f => f.language));
    return result;
  };
  const sheetStyles = new Map<
    string,
    ReturnType<typeof readSheet>["styles"][string]
  >();
  const nativeSheets = new Map<string, NativeSheet>();
  const sheets = new Map<HTMLElement, NativeSheet>();
  const sourceHTML = async (source: DocumentSource): Promise<string> => {
    if (source.format === 0) return markdown(source.preamble);
    if (source.format !== 1)
      throw new DocumentExportError(["unsupported_format"]);
    const output: string[] = [];
    for (const block of source.blocks) {
      signal.throwIfAborted();
      if (block.readOnly) throw new DocumentExportError([block.id]);
      if (block.columns) {
        for (const column of block.columns)
          output.push(await sourceHTML(column.source));
      } else if (block.kind === "multica-sheet" && block.payload) {
        const sheet = readSheet(block.payload);
        const calculation = snapshot.sheets?.[sheet.id];
        if (
          !calculation ||
          calculation.error ||
          sheet.rows.length * sheet.columns.length > 10000
        )
          throw new DocumentExportError([block.id]);
        nativeSheets.set(block.id, sheet);
        let table = '<table data-native-sheet="' + escaped(block.id) + '">';
        for (const row of sheet.rows) {
          table += "<tr>";
          for (const col of sheet.columns) {
            const cell = sheet.cells[row + ":" + col];
            const confirmed = calculation.cells[row + ":" + col];
            if (cell && !confirmed)
              throw new DocumentExportError([block.id + ":" + row + ":" + col]);
            const key = block.id + ":" + row + ":" + col;
            if (cell?.styleId && sheet.styles[cell.styleId])
              sheetStyles.set(key, sheet.styles[cell.styleId]!);
            table +=
              '<td data-sheet-style="' +
              escaped(key) +
              '">' +
              escaped(confirmed?.error ?? confirmed?.display ?? "") +
              "</td>";
          }
          table += "</tr>";
        }
        output.push(table + "</table>");
      } else if (block.kind === "multica-diagram" && block.payload) {
        const kind = nativeGraphicKind(block);
        if (!kind) throw new DocumentExportError([block.id]);
        output.push(await diagram(kind, block.payload));
      } else if (block.kind.startsWith("multica-"))
        throw new DocumentExportError([block.id]);
      else output.push(await markdown(block.content, block.sourceDiagrams));
    }
    return output.join("\n");
  };
  const html =
    "<h1>" +
    escaped(snapshot.title) +
    "</h1>" +
    (await sourceHTML(parseDocumentSource(snapshot.body)));
  const tree = fromHtml(html, { fragment: true });
  // An inert document prevents relative asset paths from initiating browser requests.
  const inert = document.implementation.createHTMLDocument("");
  const root = inert.createElement("article");
  const allowed = new Set([
    "p",
    "div",
    "span",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "strong",
    "b",
    "em",
    "i",
    "del",
    "s",
    "u",
    "code",
    "pre",
    "blockquote",
    "ul",
    "ol",
    "li",
    "br",
    "hr",
    "table",
    "thead",
    "tbody",
    "tr",
    "td",
    "th",
    "img",
    "a",
  ]);
  const append = (node: HtmlNode, parent: HTMLElement) => {
    if (node.type === "text") {
      parent.append(inert.createTextNode(node.value));
      return;
    }
    if (node.type !== "element") return;
    if (node.tagName === "div" && node.properties.dataType === "fileCard") {
      const href = String(node.properties.dataHref ?? "");
      if (!isAllowedFileCardHref(href)) {
        problems.push(href || "fileCard");
        return;
      }
      append(
        {
          type: "element",
          tagName: "p",
          properties: {},
          children: [
            {
              type: "element",
              tagName: "a",
              properties: { href },
              children: [
                {
                  type: "text",
                  value: String(node.properties.dataFilename ?? ""),
                },
              ],
            },
          ],
        },
        parent,
      );
      return;
    }
    if (!allowed.has(node.tagName)) {
      problems.push(node.tagName);
      return;
    }
    const element = inert.createElement(node.tagName);
    if (node.tagName === "li" && taskMarker && node.properties.dataGfmTask === taskMarker)
      element.dataset.gfmTask = "";
    if (node.tagName === "li" && typedMarker && node.properties.dataTypedMarker === typedMarker)
      element.dataset.typedMarker = "";
    const nativeSheet = nativeSheets.get(
      String(node.properties.dataNativeSheet ?? ""),
    );
    if (node.tagName === "table" && nativeSheet)
      sheets.set(element, nativeSheet);
    const url = String(
      node.properties[node.tagName === "img" ? "src" : "href"] ?? "",
    );
    if (node.tagName === "img" || node.tagName === "a") {
      const asset =
        assets.get(attachmentID(url) ?? "") ??
        [...assets.values()].find((a) => a.path === url);
      if (asset)
        element.setAttribute(
          node.tagName === "img" ? "src" : "href",
          asset.path,
        );
      else if (
        node.tagName === "a" &&
        /^(https?:|mailto:|#)/i.test(url) &&
        !attachmentID(url)
      )
        element.setAttribute("href", url);
      else {
        problems.push(url || node.tagName);
        return;
      }
      if (node.tagName === "img")
        element.setAttribute("alt", String(node.properties.alt ?? ""));
    }
    if (node.tagName === "ol")
      element.setAttribute("start", String(Number(node.properties.start) || 1));
    if (node.tagName === "td" || node.tagName === "th") {
      const alignment = String(node.properties.dataTableAlign ?? "");
      if (["left", "center", "right"].includes(alignment))
        element.style.textAlign = alignment;
      for (const [attribute, property] of [
        ["colspan", "colSpan"],
        ["rowspan", "rowSpan"],
      ] as const) {
        const span = Number(node.properties[property] ?? 1);
        if (!Number.isInteger(span) || span < 1 || span > 10000)
          throw new DocumentExportError([attribute]);
        if (span > 1) element.setAttribute(attribute, String(span));
      }
    }
    const style = sheetStyles.get(String(node.properties.dataSheetStyle ?? ""));
    if (style) {
      element.style.fontWeight = style.bold ? "bold" : "";
      element.style.fontStyle = style.italic ? "italic" : "";
      if (/^[0-9a-f]{6}$/i.test(style.color ?? ""))
        element.style.color = "#" + style.color;
      if (/^[0-9a-f]{6}$/i.test(style.background ?? ""))
        element.style.backgroundColor = "#" + style.background;
      element.style.textAlign = style.alignment ?? "";
      for (const border of style.borders ?? []) {
        const formatted = sheetBorder(border);
        element.style.setProperty("border-" + border.type, formatted.css);
      }
    }
    for (const child of node.children) append(child, element);
    parent.append(element);
  };
  tree.children.forEach((node) => append(node, root));
  for (const [table, sheet] of sheets) {
    table.style.borderCollapse = "collapse";
    table.style.tableLayout = "fixed";
    const widths = sheet.columns.map((column) =>
      sheetColumnPixels(sheet.columnWidths[column]),
    );
    table.style.width = widths.reduce((sum, width) => sum + width, 0) + "px";
    [...table.querySelectorAll("tr")].forEach((row, index) => {
      row.style.height =
        sheetRowPoints(sheet.rowHeights[sheet.rows[index]!]) + "pt";
      [...row.children].forEach((cell, column) => {
        (cell as HTMLElement).style.width = widths[column] + "px";
      });
    });
  }
  if (problems.length) throw new DocumentExportError([...new Set(problems)]);
  if (
    assets.size > maxExportResources ||
    [...assets.values()].reduce((n, a) => n + a.bytes.length, 0) >
      maxExportBytes
  )
    throw new DocumentExportError(["resource_limit"]);
  return { snapshot, root, assets, sheets };
}
