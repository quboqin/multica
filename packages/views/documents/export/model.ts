import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { fromHtml } from "hast-util-from-html";
import { preprocessLinks } from "@multica/ui/markdown/linkify";
import type { Nodes as MarkdownNode } from "mdast";
type HtmlNode = ReturnType<typeof fromHtml>["children"][number];
import {
  parseDocumentSource,
  type DocumentSource,
} from "@multica/core/documents/source";
import { readSheet } from "@multica/core/documents/sheet";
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
}
export type DiagramRenderer = (
  kind: string,
  source: string,
  assets: Map<string, ExportAsset>,
) => Promise<Blob>;
export class DocumentExportError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join("\n"));
  }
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
  const diagram = async (kind: string, source: string) => {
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
    return '<p><img src="' + path + '" alt="' + escaped(kind) + '"></p>';
  };
  const markdown = async (body: string) => {
    const tree = fromMarkdown(preprocessLinks(body), {
      extensions: [gfmTable()],
      mdastExtensions: [gfmTableFromMarkdown()],
    });
    const definitions = new Map(
      tree.children
        .filter((n) => n.type === "definition")
        .map((n) => [n.identifier, n.url]),
    );
    const nodeHTML = async (node: MarkdownNode): Promise<string> => {
      const children = async () => {
        let result = "";
        if ("children" in node)
          for (const child of node.children) result += await nodeHTML(child);
        return result;
      };
      switch (node.type) {
        case "root":
          return children();
        case "text":
          return escaped(node.value);
        case "paragraph":
          return "<p>" + (await children()) + "</p>";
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
        case "thematicBreak":
          return "<hr>";
        case "blockquote":
          return "<blockquote>" + (await children()) + "</blockquote>";
        case "list":
          return (
            (node.ordered ? '<ol start="' + (node.start ?? 1) + '">' : "<ul>") +
            (await children()) +
            (node.ordered ? "</ol>" : "</ul>")
          );
        case "listItem":
          return "<li>" + (await children()) + "</li>";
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
        case "table":
          return "<table>" + (await children()) + "</table>";
        case "tableRow":
          return "<tr>" + (await children()) + "</tr>";
        case "tableCell":
          return "<td>" + (await children()) + "</td>";
        case "code":
          return ["mermaid", "plantuml"].includes(node.lang ?? "")
            ? diagram(node.lang!, node.value)
            : "<pre><code>" + escaped(node.value) + "</code></pre>";
        case "html":
          return node.value;
        case "definition":
          return "";
        default:
          throw new DocumentExportError([node.type]);
      }
    };
    return nodeHTML(tree);
  };
  const sheetStyles = new Map<
    string,
    ReturnType<typeof readSheet>["styles"][string]
  >();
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
        let table = "<table>";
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
      } else if (block.kind === "multica-diagram" && block.payload)
        output.push(await diagram(block.kind, block.payload));
      else if (block.kind.startsWith("multica-"))
        throw new DocumentExportError([block.id]);
      else output.push(await markdown(block.content));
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
    if (!allowed.has(node.tagName)) {
      problems.push(node.tagName);
      return;
    }
    const element = inert.createElement(node.tagName);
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
    const style = sheetStyles.get(String(node.properties.dataSheetStyle ?? ""));
    if (style) {
      element.style.fontWeight = style.bold ? "bold" : "";
      element.style.fontStyle = style.italic ? "italic" : "";
      if (/^[0-9a-f]{6}$/i.test(style.color ?? ""))
        element.style.color = "#" + style.color;
      if (/^[0-9a-f]{6}$/i.test(style.background ?? ""))
        element.style.backgroundColor = "#" + style.background;
      element.style.textAlign = style.alignment ?? "";
    }
    for (const child of node.children) append(child, element);
    parent.append(element);
  };
  tree.children.forEach((node) => append(node, root));
  if (problems.length) throw new DocumentExportError([...new Set(problems)]);
  if (
    assets.size > maxExportResources ||
    [...assets.values()].reduce((n, a) => n + a.bytes.length, 0) >
      maxExportBytes
  )
    throw new DocumentExportError(["resource_limit"]);
  return { snapshot, root, assets };
}
