import type { JSONContent } from "@tiptap/core";
import { fromMarkdown } from "mdast-util-from-markdown";

/**
 * Above this source size, ContentEditor parses markdown in chunks instead of in
 * one shot. `@tiptap/markdown` parses via `marked`, whose tokenizer is O(n²) in
 * document length (measured: 533KB plain text → 61.8s parse, while the following
 * ProseMirror setContent is only 40ms). Whole-document parse is the bottleneck;
 * Traces from a typical structured 22KB issue showed hundreds of milliseconds
 * in one parse, so keep the single-parse path only for genuinely small docs.
 */
export const MARKDOWN_CHUNK_THRESHOLD = 8_000;

// A smaller parse window matters because the tokenizer cost grows roughly with
// the square of each chunk's length. 4KB keeps common issue descriptions cheap
// while still avoiding hundreds of tiny ProseMirror documents.
export const MARKDOWN_CHUNK_SIZE = 4_000;

export interface MarkdownManagerLike {
  parse(markdown: string): JSONContent;
}

/**
 * Parse markdown into a ProseMirror JSON doc in chunks to dodge marked's O(n²).
 *
 * Splitting into k chunks and parsing each independently drops the cost to
 * O(n²/k) for ordinary paragraphs. A list, quote, HTML block or code block must
 * remain intact even when it exceeds the target chunk size: splitting its inner
 * blank lines changes the editor structure and subsequent serialization.
 */
export function parseMarkdownChunked(
  manager: MarkdownManagerLike,
  markdown: string,
  chunkSize = MARKDOWN_CHUNK_SIZE,
): JSONContent {
  const lines = markdown.split("\n");
  const chunks: string[] = [];
  let current: string[] = [];
  let currentLen = 0;
  // This is only a plain-prose fast path, not a Markdown boundary parser.
  // Any possible container/code syntax delegates boundaries to CommonMark.
  const blockRanges = /[>*+<`~\t-]|[0-9][.)]| {4}/.test(markdown)
    ? fromMarkdown(markdown).children.flatMap((node) => {
        const start = node.position?.start.offset;
        const end = node.position?.end.offset;
        return start === undefined || end === undefined ? [] : [{ start, end }];
      })
    : [];
  let rangeIndex = 0;
  let offset = 0;

  for (const line of lines) {
    while (blockRanges[rangeIndex] && offset >= blockRanges[rangeIndex]!.end) {
      rangeIndex += 1;
    }
    const range = blockRanges[rangeIndex];
    const inBlock = range !== undefined && offset >= range.start;
    offset += line.length + 1;
    current.push(line);
    currentLen += line.length + 1;

    // Cut only at a root boundary (blank line) outside a block, once the
    // accumulated chunk is large enough.
    if (currentLen >= chunkSize && !inBlock && line.trim() === "") {
      chunks.push(current.join("\n"));
      current = [];
      currentLen = 0;
    }
  }
  if (current.length) chunks.push(current.join("\n"));

  const merged: JSONContent = { type: "doc", content: [] };
  for (const chunk of chunks) {
    const doc = manager.parse(chunk);
    if (doc.content) merged.content!.push(...doc.content);
  }
  return merged;
}
