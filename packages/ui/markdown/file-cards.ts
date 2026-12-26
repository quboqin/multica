import { fromMarkdown } from 'mdast-util-from-markdown'
import type { ListItem, Nodes, Paragraph } from 'mdast'
import { findCodeRanges, isInsideCode } from './linkify'

/**
 * File card preprocessing for markdown content.
 *
 * Converts file-card syntax into HTML divs that can be rendered by
 * react-markdown with a custom `div` component.
 *
 * Two syntaxes are supported:
 * 1. `!file[name](url)` — new unambiguous syntax (no hostname check needed)
 * 2. `[name](cdnUrl)` — legacy syntax, matched by CDN hostname on own line
 *
 * Output: `<div data-type="fileCard" data-href="url" data-filename="name"></div>`
 *
 * All functions are pure — no global state, no imports from core/ or views/.
 */

const IMAGE_EXTS = /\.(png|jpe?g|gif|webp|svg|ico|bmp|tiff?)$/i

// Keep in sync with UUID_RE in packages/core/types/attachment-url.ts.
const ATTACHMENT_UUID_SOURCE =
  '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
const ATTACHMENT_DOWNLOAD_URL_SOURCE = `/api/attachments/${ATTACHMENT_UUID_SOURCE}/download`
const ATTACHMENT_DOWNLOAD_URL_RE = new RegExp(
  `^${ATTACHMENT_DOWNLOAD_URL_SOURCE}$`,
)

/**
 * URL alternation accepted inside `!file[name](url)` markdown.
 *
 * Restricted to:
 * - `/uploads/...` site-relative paths (LocalStorage backend with no LOCAL_UPLOAD_BASE_URL)
 * - `/api/attachments/<UUID>/download` site-relative attachment downloads
 * - `http(s)://...` absolute URLs (S3 / CloudFront / hosted)
 *
 * Anything else — `javascript:`, `data:`, protocol-relative `//host/x`, other
 * APIs `/api/…`, path-traversal `/../…` — is rejected so a stored file-card
 * cannot be turned into an out-of-band navigation.
 */
export const FILE_CARD_URL_PATTERN = new RegExp(
  `/uploads/[^)]*|https?:\\/\\/[^)]+|${ATTACHMENT_DOWNLOAD_URL_SOURCE}`,
)

/** Prefix test applied by renderers to validate `data-href` before opening it. */
export function isAllowedFileCardHref(href: string): boolean {
  return (
    /^(https?:\/\/|\/uploads\/)/i.test(href) ||
    ATTACHMENT_DOWNLOAD_URL_RE.test(href)
  )
}

/**
 * New syntax: !file[name](url) — unambiguous, no hostname matching needed.
 * Backslash is excluded from the label char class so "\x" runs can only be
 * consumed by \\. — overlapping alternatives backtrack in 2^n ways (ReDoS,
 * GitHub #4881). This runs on every comment/description render.
 */
const NEW_FILE_CARD_RE = new RegExp(
  `^!file\\[((?:\\\\.|[^\\]\\\\])*)\\]\\((${FILE_CARD_URL_PATTERN.source})\\)$`,
)

export function parseFileCardLine(line: string) {
  const match = line.match(NEW_FILE_CARD_RE)
  if (!match) return
  return { filename: match[1]!.replace(/\\([[\]\\()])/g, '$1'), href: match[2]! }
}

/** Legacy syntax: [name](cdnUrl) on its own line — matched by CDN hostname. */
const FILE_LINK_LINE = /^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/

function escapeAttr(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
}

function toFileCardHtml(filename: string, url: string): string {
  return `<div data-type="fileCard" data-href="${escapeAttr(url)}" data-filename="${escapeAttr(filename)}"></div>`
}

/**
 * Check if a URL points to our upload CDN.
 *
 * Uses exact hostname match against `cdnDomain` (e.g. "multica-static.copilothub.ai"),
 * and also matches any `.amazonaws.com` subdomain as a fallback for direct S3 URLs.
 */
export function isCdnUrl(url: string, cdnDomain: string): boolean {
  try {
    const u = new URL(url)
    return u.hostname === cdnDomain || u.hostname.endsWith('.amazonaws.com')
  } catch {
    return false
  }
}

/**
 * Check if a CDN URL is a non-image file that should render as a file card.
 * Image URLs (png, jpg, etc.) are excluded — they render as inline images.
 */
export function isFileCardUrl(url: string, cdnDomain: string): boolean {
  try {
    return isCdnUrl(url, cdnDomain) && !IMAGE_EXTS.test(new URL(url).pathname)
  } catch {
    return false
  }
}

// The parser has already excluded code, HTML and nested inline markup.
// Read the label from source, before Markdown formatting or entity decoding.
export function paragraphFileCard(source: string, paragraph: Paragraph, index: number) {
  const prefix = paragraph.children[index]
  const link = paragraph.children[index + 1]
  if (prefix?.type !== 'text' || !/(?:^|\n)!file$/.test(prefix.value) ||
    link?.type !== 'link' || !link.position) return
  const { start, end } = link.position
  if (start.offset === undefined || end.offset === undefined || start.line !== end.line) return
  const offset = start.offset - 5
  if (offset !== paragraph.position?.start.offset &&
    !/^[\t >]*$/.test(source.slice(source.lastIndexOf('\n', offset - 1) + 1, offset))) return
  const next = source.indexOf('\n', end.offset)
  if (source.slice(end.offset, next === -1 ? undefined : next).trim()) return
  const card = parseFileCardLine(source.slice(offset, end.offset))
  return card && { ...card, offset }
}

/**
 * Preprocess markdown to convert file-card syntax into HTML divs.
 *
 * Handles both `!file[name](url)` (new syntax) and legacy `[name](cdnUrl)`
 * lines. Only standalone lines are matched — inline links are left untouched.
 *
 * @param target The editor requires a paragraph at the start of a list item.
 * @param markdown  Raw markdown string
 * @param cdnDomain CDN hostname for legacy link detection, or null for explicit cards only
 */
export function preprocessFileCards(
  markdown: string,
  cdnDomain: string | null,
  target: 'markdown' | 'editor' = 'markdown',
  { allowIndentedCards = false }: { allowIndentedCards?: boolean } = {},
): string {
  if (!markdown.includes('](')) return markdown
  const lines = markdown.split('\n')
  const legacy = (line: string) => {
    if (cdnDomain === null) return
    const match = line.trim().match(FILE_LINK_LINE)
    if (!match || !isFileCardUrl(match[2]!, cdnDomain)) return
    return { filename: match[1]!, href: match[2]! }
  }
  if (!markdown.includes('!file[') && !lines.some(legacy)) return markdown

  const protectedRanges = markdown.includes('$$') ? findCodeRanges(markdown) : []
  function visit(node: Nodes, item?: ListItem) {
    if (node.type !== 'paragraph') {
      if (node.type === 'root' || node.type === 'blockquote' || node.type === 'list' || node.type === 'listItem') {
        for (const child of node.children) visit(child, node.type === 'listItem' ? node : undefined)
      }
      return
    }
    for (let i = 0; i < node.children.length; i++) {
      const child = node.children[i]!
      if (!child.position) continue
      const index = child.position.end.line - 1
      const line = lines[index]!
      const card = paragraphFileCard(markdown, node, i)
      const file = card ?? (child.type === 'link' ? legacy(line) : undefined)
      const offset = card?.offset ?? child.position.start.offset
      if (!file || offset === undefined || isInsideCode(offset, protectedRanges)) continue

      // HTML blocks continue through nonblank lines. Close the div inside
      // its original container, before the following Markdown is parsed.
      const prefix = line.slice(0, offset - markdown.lastIndexOf('\n', offset - 1) - 1)
      const quote = prefix.slice(0, prefix.lastIndexOf('>') + 1)
      const eol = line.endsWith('\r') ? '\r' : ''
      const blank = quote + eol + '\n'
      let open = prefix
      if (item?.position && node.position) {
        const start = item.position.start
        const first = item.children[0] === node && node.position.start.line === index + 1
        // The editor requires a paragraph before the first block in a list
        // item. A serialized empty paragraph can leave the marker on its own.
        if (first && target === 'editor') {
          if (start.line === index + 1) {
            open = prefix + '<p></p>' + eol + '\n' + blank + prefix.replace(/[-+*\d.)]/g, ' ')
          } else {
            lines[start.line - 1] = lines[start.line - 1]!.trimEnd() + ' <p></p>' + eol
            open = blank + prefix
          }
        } else if (!first && lines[index - 1]?.trim()) {
          open = blank + prefix
        }
        if (target === 'editor') {
          alignListContinuation(lines, index, item, node, quote)
        }
      }
      const end = lines[index + 1]?.trim() ? '\n' + quote + eol : ''
      lines[index] = open + toFileCardHtml(file.filename, file.href) + eol + end
    }
  }
  const tree = fromMarkdown(markdown)
  if (allowIndentedCards) {
    // Messages historically accept a lone indented !file line. Keep actual
    // code samples, nested containers and document bodies literal.
    for (const node of tree.children) {
      if (node.type !== 'code' || !node.position) continue
      const { start, end } = node.position
      if (start.line !== end.line || start.offset === undefined) continue
      const index = start.line - 1
      const line = lines[index]!
      const file = parseFileCardLine(line.trim())
      if (!file) continue
      const offset = start.offset
      // The code range itself starts here. An enclosing math range starts earlier.
      if (protectedRanges.some(range => range.start < offset && offset < range.end)) continue
      const eol = line.endsWith('\r') ? '\r' : ''
      const blank = lines[index + 1]?.trim() ? '\n' + eol : ''
      lines[index] = toFileCardHtml(file.filename, file.href) + eol + blank
    }
  }
  visit(tree)
  return lines.join('\n')
}

// Tiptap serializes continuations with three spaces per level but consumes
// only the marker width plus one. Limit the adjustment to following prose
// in this item, never an indented code block or the next item.
function alignListContinuation(lines: string[], index: number, item: ListItem, paragraph: Paragraph, quote: string) {
  const start = item.position!.start
  let next = index + 1
  if (next >= paragraph.position!.end.line) {
    const sibling = item.children[item.children.indexOf(paragraph) + 1]
    if (sibling?.type !== 'paragraph' || !sibling.position) return
    next = sibling.position.start.line - 1
  }
  const line = lines[next]!
  const marker = /^(?:[-+*]|\d+[.)])/.exec(lines[start.line - 1]!.slice(start.column - 1))
  if (!marker || !line.startsWith(quote)) return
  const prose = line.slice(quote.length)
  if (!/^ +\S/.test(prose) || prose.trimStart().startsWith('!file[')) return
  const indent = start.column + marker[0].replace(/[.)]$/, '').length
  if (line.length - prose.trimStart().length === indent + 1) lines[next] = quote + prose.slice(1)
}
