import {
  Document,
  Packer,
  Paragraph,
  TextRun,
  ImageRun,
  ExternalHyperlink,
  Table,
  TableRow,
  TableCell,
  HeadingLevel,
  WidthType,
  HeightRule,
  TableLayoutType,
  type ParagraphChild,
  type IRunOptions,
} from "docx";
import { zip, strToU8 } from "fflate";
import {
  DocumentExportError,
  maxExportBytes,
  type ExportReading,
} from "./model";
import { imagePNG } from "./graphics";
import {
  sheetBorder,
  sheetColumnPixels,
  sheetRowPoints,
  sheetPrintBands,
} from "./sheet-format";
import { columnName } from "@multica/core/documents/sheet";

export async function createDOCX(
  reading: ExportReading,
  rasterize = imagePNG,
): Promise<Blob> {
  const byPath = new Map([...reading.assets.values()].map((a) => [a.path, a]));
  const images = new Map<string, Awaited<ReturnType<typeof imagePNG>>>();
  const inline = async (
    node: Node,
    style: IRunOptions = {},
  ): Promise<ParagraphChild[]> => {
    if (node.nodeType === Node.TEXT_NODE)
      return (node.textContent ?? "")
        .split("\n")
        .map(
          (text, i) =>
            new TextRun({ ...style, text, ...(i ? { break: 1 } : {}) }),
        );
    if (!(node instanceof HTMLElement)) return [];
    const tag = node.tagName.toLowerCase();
    const next: IRunOptions = {
      ...style,
      ...(rgbHex(node.style.color) ? { color: rgbHex(node.style.color) } : {}),
      ...(["strong", "b"].includes(tag) || node.style.fontWeight === "bold"
        ? { bold: true }
        : {}),
      ...(["em", "i"].includes(tag) || node.style.fontStyle === "italic"
        ? { italics: true }
        : {}),
      ...(["del", "s"].includes(tag) ? { strike: true } : {}),
      ...(tag === "u" ? { underline: {} } : {}),
      ...(tag === "code" ? { font: "Courier New" } : {}),
    };
    if (tag === "br") return [new TextRun({ break: 1 })];
    if (tag === "img") {
      const path = node.getAttribute("src") ?? "",
        asset = byPath.get(path);
      if (!asset) throw new DocumentExportError([path]);
      let image = images.get(path);
      if (!image) {
        image = await rasterize(asset.bytes, asset.mime);
        images.set(path, image);
      }
      const scale = Math.min(1, 600 / image.width, 750 / image.height);
      return [
        new ImageRun({
          type: "png",
          data: new Uint8Array(await image.blob.arrayBuffer()),
          transformation: {
            width: image.width * scale,
            height: image.height * scale,
          },
          altText: {
            title: node.getAttribute("alt") ?? "",
            description: node.getAttribute("alt") ?? "",
            name: path,
          },
        }),
      ];
    }
    const children: ParagraphChild[] = [];
    for (const child of node.childNodes)
      children.push(...(await inline(child, next)));
    if (tag === "a") {
      const link = node.getAttribute("href") ?? "";
      if (byPath.has(link))
        throw new DocumentExportError([link + " (Markdown ZIP)"]);
      if (/^https?:|^mailto:/i.test(link))
        return [new ExternalHyperlink({ link, children })];
    }
    return children;
  };
  const blocks = async (
    parent: HTMLElement,
    prefix = "",
    depth = 0,
  ): Promise<(Paragraph | Table)[]> => {
    const output: (Paragraph | Table)[] = [];
    const indent = depth ? { left: depth * 360 } : undefined;
    const takePrefix = () => {
      const label = prefix;
      prefix = "";
      return label;
    };
    let pending: ParagraphChild[] = [];
    const flush = () => {
      if (pending.length) {
        output.push(
          new Paragraph({ indent, children: [new TextRun(takePrefix()), ...pending] }),
        );
        pending = [];
      }
    };
    for (const node of parent.childNodes) {
      if (!(node instanceof HTMLElement)) {
        if (node.textContent?.trim()) pending.push(...(await inline(node)));
        continue;
      }
      const tag = node.tagName.toLowerCase();
      if (tag === "table") {
        flush();
        const rows = [...node.querySelectorAll("tr")].filter(
          (r) => r.closest("table") === node,
        );
        const sheet = reading.sheets.get(node);
        const widths = sheet?.columns.map((column) =>
          Math.round(sheetColumnPixels(sheet.columnWidths[column]) * 15),
        );
        const bands = widths
          ? sheetPrintBands(widths)
          : [{ start: 0, end: Infinity, widths: undefined, split: false }];
        for (const band of bands) {
          const columnWidths =
            band.widths && (band.split ? [480, ...band.widths] : band.widths);
          if (band.split)
            output.push(
              new Paragraph({
                text: `${columnName(band.start)}–${columnName(band.end - 1)}`,
                pageBreakBefore: band.start > 0,
              }),
            );
          const header = band.split
            ? [
                new TableRow({
                  tableHeader: true,
                  children: [
                    "#",
                    ...Array.from({ length: band.end - band.start }, (_, i) =>
                      columnName(band.start + i),
                    ),
                  ].map(
                    (text) =>
                      new TableCell({
                        children: [
                          new Paragraph({
                            children: [new TextRun({ text, bold: true })],
                          }),
                        ],
                      }),
                  ),
                }),
              ]
            : [];

          output.push(
            new Table({
              width: columnWidths
                ? {
                    size: columnWidths.reduce((sum, width) => sum + width, 0),
                    type: WidthType.DXA,
                  }
                : { size: 100, type: WidthType.PERCENTAGE },
              ...(columnWidths
                ? { columnWidths, layout: TableLayoutType.FIXED }
                : {}),
              rows: [
                ...header,
                ...(await Promise.all(
                  rows.map(
                    async (row, rowIndex) =>
                      new TableRow({
                        ...(sheet
                          ? {
                              height: {
                                value:
                                  sheetRowPoints(
                                    sheet.rowHeights[sheet.rows[rowIndex]!],
                                  ) * 20,
                                rule: HeightRule.ATLEAST,
                              },
                            }
                          : {}),
                        children: [
                          ...(band.split
                            ? [
                                new TableCell({
                                  width: { size: 480, type: WidthType.DXA },
                                  children: [
                                    new Paragraph(String(rowIndex + 1)),
                                  ],
                                }),
                              ]
                            : []),
                          ...(await Promise.all(
                            [...row.children]
                              .slice(band.start, band.end)
                              .map(async (cell, offset) => {
                                const colIndex = band.start + offset;
                                const sourceCell =
                                  sheet?.cells[
                                    sheet.rows[rowIndex]! +
                                      ":" +
                                      sheet.columns[colIndex]!
                                  ];
                                const borders = sourceCell?.styleId
                                  ? sheet?.styles[sourceCell.styleId]?.borders
                                  : undefined;
                                return new TableCell({
                                  columnSpan:
                                    Number(cell.getAttribute("colspan")) || 1,
                                  rowSpan:
                                    Number(cell.getAttribute("rowspan")) || 1,
                                  ...(columnWidths
                                    ? {
                                        width: {
                                          size: band.widths![offset]!,
                                          type: WidthType.DXA,
                                        },
                                      }
                                    : {}),
                                  ...(borders
                                    ? {
                                        borders: Object.fromEntries(
                                          borders.map((border) => [
                                            border.type,
                                            sheetBorder(border),
                                          ]),
                                        ),
                                      }
                                    : {}),
                                  children: [
                                    new Paragraph({
                                      children: await inline(cell),
                                      alignment:
                                        (cell as HTMLElement).style
                                          .textAlign === "right"
                                          ? "right"
                                          : (cell as HTMLElement).style
                                                .textAlign === "center"
                                            ? "center"
                                            : "left",
                                    }),
                                  ],
                                  shading: {
                                    fill:
                                      rgbHex(
                                        (cell as HTMLElement).style
                                          .backgroundColor,
                                      ) ?? "FFFFFF",
                                  },
                                });
                              }),
                          )),
                        ],
                      }),
                  ),
                )),
              ],
            }),
          );
        }
      } else if (tag === "ul" || tag === "ol") {
        flush();
        let index = Number(node.getAttribute("start")) || 1;
        for (const item of node.children) {
          const label = item.hasAttribute("data-typed-marker")
            ? ""
            : tag === "ol" ? String(index++) + ". " : "• ";
          output.push(...(await blocks(item as HTMLElement, label, depth + 1)));
        }
      } else if (/^h[1-6]$/.test(tag)) {
        flush();
        const headings = [
          HeadingLevel.HEADING_1,
          HeadingLevel.HEADING_2,
          HeadingLevel.HEADING_3,
          HeadingLevel.HEADING_4,
          HeadingLevel.HEADING_5,
          HeadingLevel.HEADING_6,
        ];
        output.push(
          new Paragraph({
            heading: headings[Number(tag[1]) - 1],
            children: await inline(node),
          }),
        );
      } else if (tag === "p" || tag === "pre") {
        flush();
        const children = await inline(
          node,
          tag === "pre" ? { font: "Courier New" } : {},
        );
        output.push(
          new Paragraph({
            indent,
            children: [new TextRun(takePrefix()), ...children],
            spacing: { after: 160 },
          }),
        );
      } else if (["div", "blockquote", "li"].includes(tag)) {
        flush();
        output.push(...(await blocks(node, takePrefix(), depth + (tag === "blockquote" ? 1 : 0))));
      } else pending.push(...(await inline(node)));
    }
    flush();
    return output;
  };
  const body = await blocks(reading.root);
  const blob = await Packer.toBlob(
    new Document({
      title: reading.snapshot.title,
      sections: [{ children: body.length ? body : [new Paragraph("")] }],
    }),
  );
  if (blob.size > 20 * 1024 * 1024)
    throw new DocumentExportError(["docx_limit"]);
  return blob;
}
function rgbHex(color: string): string | undefined {
  const values = color.match(/^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/);
  return values
    ? values
        .slice(1)
        .map((n) => Number(n).toString(16).padStart(2, "0"))
        .join("")
    : undefined;
}
export function readingMarkdown(root: HTMLElement): string {
  const visit = (node: Node): string => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = (node.textContent ?? "").replace(/([\\\x60*_[\]])/g, "\\$1");
      // Link labels can contain literal HTML, entities and GFM strikethrough.
      return node.parentElement?.tagName === "A"
        ? text.replace(/([<~]|&(?=#?[a-z0-9]+;))/gi, "\\$1")
        : text;
    }
    if (!(node instanceof HTMLElement)) return "";
    const tag = node.tagName.toLowerCase();
    const children = () => [...node.childNodes].map(visit).join("");
    if (/^h[1-6]$/.test(tag))
      return "#".repeat(Number(tag[1])) + " " + children() + "\n\n";
    if (tag === "p") return children() + "\n\n";
    if (tag === "br") return "  \n";
    if (tag === "strong" || tag === "b") return "**" + children() + "**";
    if (tag === "em" || tag === "i") return "*" + children() + "*";
    if (tag === "del" || tag === "s" || tag === "u")
      return "<" + tag + ">" + children() + "</" + tag + ">";
    if (tag === "blockquote")
      return (
        children()
          .trim()
          .split("\n")
          .map((line) => "> " + line)
          .join("\n") + "\n\n"
      );
    if (tag === "img")
      return (
        "![" +
        (node.getAttribute("alt") ?? "").replaceAll("]", "\\]") +
        "](" +
        node.getAttribute("src") +
        ")"
      );
    if (tag === "a")
      return "[" + children() + "](<" + node.getAttribute("href") + ">)";
    if (tag === "table") return node.outerHTML + "\n\n";
    if (tag === "pre") {
      const text = node.textContent ?? "";
      const fence = "\x60".repeat(
        Math.max(
          3,
          ...[...text.matchAll(/\x60+/g)].map((m) => m[0].length + 1),
        ),
      );
      return fence + "\n" + text + "\n" + fence + "\n\n";
    }
    if (tag === "code") return "<code>" + node.innerHTML + "</code>";
    if (tag === "ul" || tag === "ol") {
      let index = Number(node.getAttribute("start")) || 1;
      return (
        [...node.children]
          .map((item) => {
            // GFM cannot encode the authored marker as an ordered prefix.
            // Use a list container and leave the visible label in the item.
            const prefix = tag === "ol" && !item.hasAttribute("data-typed-marker") ? index++ + ". " : "- ";
            let content = visit(item).trim();
            if (item.hasAttribute("data-gfm-task"))
              content = content.replace(/^\\\[([ x])\\\](?=\s|$)/, "[$1]");
            return prefix + content.replaceAll("\n", "\n" + " ".repeat(prefix.length));
          })
          .join("\n") + "\n\n"
      );
    }
    if (tag === "hr") return "\n---\n\n";
    return children();
  };
  return [...root.childNodes].map(visit).join("");
}
export async function createMarkdownZIP(
  reading: ExportReading,
  signal: AbortSignal,
): Promise<Blob> {
  signal.throwIfAborted();
  const files: Record<string, Uint8Array> = {
    "document.md": strToU8(readingMarkdown(reading.root)),
    "document.source.md": strToU8(reading.snapshot.body),
    "manifest.json": strToU8(
      JSON.stringify(
        {
          version: reading.snapshot.version,
          source_hash: reading.snapshot.source_hash,
          assets: [...reading.assets].map(([id, a]) => ({
            id,
            path: a.path,
            sha256: a.sha256,
            size_bytes: a.bytes.length,
            content_type: a.mime,
          })),
        },
        null,
        2,
      ),
    ),
  };
  for (const asset of reading.assets.values()) files[asset.path] = asset.bytes;
  for (const key of Object.keys(files))
    files[key] = new Uint8Array(files[key]!);
  if (Object.values(files).reduce((n, b) => n + b.length, 0) > maxExportBytes)
    throw new DocumentExportError(["archive_limit"]);
  return new Promise<Blob>((resolve, reject) => {
    const cancel = zip(files, { level: 6 }, (error, bytes) => {
      signal.removeEventListener("abort", abort);
      if (error) reject(error);
      else
        resolve(new Blob([new Uint8Array(bytes)], { type: "application/zip" }));
    });
    const abort = () => {
      cancel();
      reject(signal.reason);
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}
