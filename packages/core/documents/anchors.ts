import { z } from "zod";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { documentBlocks, parseDocumentSource, type DocumentSource, type DocumentSourceBlock } from "./source";

const offset = z.number().int().nonnegative();
const common = { block_id: z.string().uuid(), base_version: z.number().int().positive(), quote: z.string().refine((value) => new TextEncoder().encode(value).length <= 4096) };
export const DocumentAnchorSchema = z.discriminatedUnion("kind", [
  z.object({ ...common, kind: z.literal("text"), target: z.object({ start: offset, end: offset, prefix: z.string().max(256).default(""), suffix: z.string().max(256).default("") }) }),
  z.object({ ...common, kind: z.literal("image"), target: z.object({ attachment_id: z.string().uuid(), rect: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1), width: z.number().positive().max(1), height: z.number().positive().max(1) }).optional() }) }),
  z.object({ ...common, kind: z.literal("diagram"), target: z.object({ element_id: z.string().max(256).optional() }) }),
  z.object({ ...common, kind: z.literal("cell"), target: z.object({ sheet_id: z.string().min(1), row_id: z.string().min(1), column_id: z.string().min(1) }) }),
]).refine((a) => a.kind !== "text" || (a.target.end > a.target.start && !!a.quote))
  .refine((a) => a.kind !== "image" || !a.target.rect || (a.target.rect.x + a.target.rect.width <= 1 && a.target.rect.y + a.target.rect.height <= 1));
export type DocumentAnchor = z.infer<typeof DocumentAnchorSchema>;
export const DocumentAnchorResponseSchema = DocumentAnchorSchema.and(z.object({
  revision: z.number().int().positive(),
  location: z.object({ valid: z.boolean(), reason: z.string().optional(), start: offset.optional(), end: offset.optional() }),
}));
export type DocumentAnchorResponse = z.infer<typeof DocumentAnchorResponseSchema>;
export type AnchorLocation = DocumentAnchorResponse["location"];

const markdown = unified().use(remarkParse).use(remarkGfm);
type TextNode = { type: string; value?: string; alt?: string | null; children?: TextNode[] };
const boundaries = new Set(["paragraph", "heading", "list", "listItem", "blockquote", "code", "break", "thematicBreak", "tableRow", "tableCell"]);
export function anchorText(source: string): string {
  return projectedText(markdown.parse(source));
}

function projectedText(tree: TextNode): string {
  const text = (node: TextNode): string => {
    if (node.type === "html" || node.type === "definition") return "";
    if (node.type === "image" || node.type === "imageReference") return node.alt ?? "";
    const value = node.value ?? node.children?.map(text).join("") ?? "";
    return boundaries.has(node.type) ? ` ${value} ` : value;
  };
  return text(tree).replace(/\s+/gu, " ").trim();
}

function projectMarkdown(content: string) {
  const tree = markdown.parse(content);
  const definitions = new Map(tree.children.flatMap((node) => node.type === "definition" ? [[node.identifier, node.url] as const] : []));
  const images = new Map<string, number>();
  const walk = (node: {type: string; url?: string; identifier?: string; children?: typeof tree.children}) => {
    const url = node.type === "imageReference" ? definitions.get(node.identifier ?? "") : node.type === "image" ? node.url : undefined;
    if (url) {
      try {
        const path = new URL(url, "https://document.invalid").pathname;
        images.set(path, (images.get(path) ?? 0) + 1);
      } catch { /* Not an attachment URL. */ }
    }
    node.children?.forEach(walk);
  };
  walk(tree);
  return { text: projectedText(tree), images };
}

/** One visible source snapshot. Only mounted text and image targets need a GFM projection. */
export function createDocumentAnchorResolver(source: DocumentSource) {
  const blocks = new Map(documentBlocks(source).map(block => [block.id.toLowerCase(), block]));
  const projections = new Map<DocumentSourceBlock, ReturnType<typeof projectMarkdown>>();
  const project = (block: DocumentSourceBlock) => {
    let projection = projections.get(block);
    if (!projection) {
      projection = projectMarkdown(block.content);
      projections.set(block, projection);
    }
    return projection;
  };
  return (anchor: DocumentAnchor) => locateAnchor(blocks.get(anchor.block_id.toLowerCase()), anchor, project);
}

export function resolveDocumentAnchor(source: DocumentSource, anchor: DocumentAnchor): AnchorLocation {
  return createDocumentAnchorResolver(source)(anchor);
}

function locateAnchor(
  block: DocumentSourceBlock | undefined,
  anchor: DocumentAnchor,
  project: (block: DocumentSourceBlock) => ReturnType<typeof projectMarkdown>,
): AnchorLocation {
  if (!block) return { valid: false, reason: "block_deleted" };
  if (block.readOnly) return { valid: false, reason: "unsupported_block" };
  const invalid = (reason: string): AnchorLocation => ({ valid: false, reason });
  if (anchor.kind === "text") {
    if (block.kind !== "markdown") return invalid("target_changed");
    const { text } = project(block);
    const matches: number[] = [];
    for (let from = 0; from <= text.length;) {
      const start = text.indexOf(anchor.quote, from);
      if (start < 0 || !anchor.quote) break;
      if (text.slice(0, start).endsWith(anchor.target.prefix) && text.slice(start + anchor.quote.length).startsWith(anchor.target.suffix)) matches.push(start);
      from = start + 1;
    }
    return matches.length === 1 ? { valid: true, start: matches[0]!, end: matches[0]! + anchor.quote.length }
      : invalid(matches.length > 1 ? "ambiguous_text" : "text_changed");
  }
  if (anchor.kind === "image") {
    if (block.kind !== "markdown") return invalid("target_changed");
    const count = project(block).images.get(`/api/attachments/${anchor.target.attachment_id}/download`) ?? 0;
    return count === 1 ? { valid: true } : invalid(count ? "ambiguous_image" : "image_deleted");
  }
  if (anchor.kind === "diagram") {
    if (!["multica-diagram", "mermaid", "plantuml"].includes(block.kind)) return invalid("target_changed");
    if (!anchor.target.element_id) return { valid: true };
    const count = ["nodes", "edges", "elements"].flatMap((key) => Array.isArray(block.data?.[key]) ? block.data[key] : [])
      .filter((item: unknown) => typeof item === "object" && item !== null && "id" in item && item.id === anchor.target.element_id && !("isDeleted" in item && item.isDeleted)).length;
    return count === 1 ? { valid: true } : invalid(count ? "ambiguous_element" : "element_deleted");
  }
  if (block.kind !== "multica-sheet" || block.data?.id !== anchor.target.sheet_id) return invalid("target_changed");
  return Array.isArray(block.data.rows) && block.data.rows.includes(anchor.target.row_id) && Array.isArray(block.data.columns) && block.data.columns.includes(anchor.target.column_id)
    ? { valid: true } : invalid("cell_deleted");
}

/** A selection is only offered when it identifies one occurrence in one block. */
export function textSelectionAnchor(body: string, version: number, blockId: string, quote: string, context?: { prefix: string; suffix: string }): DocumentAnchor | null {
  const source = parseDocumentSource(body);
  const block = documentBlocks(source).find((block) => block.id === blockId && block.kind === "markdown");
  if (!block) return null;
  const text = anchorText(block.content);
  quote = quote.replace(/\s+/gu, " ").trim();
  if (!quote) return null;
  const matches: number[] = [];
  for (let from = 0; from <= text.length;) {
    const index = text.indexOf(quote, from);
    if (index < 0) break;
    if (!context || (text.slice(0, index).endsWith(context.prefix) && text.slice(index + quote.length).startsWith(context.suffix))) matches.push(index);
    from = index + 1;
  }
  if (matches.length !== 1) return null;
  const start = matches[0]!;
  const end = start + quote.length;
  // Keep context short, excluding partial surrogate pairs at either edge.
  const prefix = Array.from(text.slice(0, start)).slice(-24).join("");
  const suffix = Array.from(text.slice(end)).slice(0, 24).join("");
  return { kind: "text", block_id: blockId, base_version: version, quote, target: { start, end, prefix, suffix } };
}
