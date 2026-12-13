import type { MarkdownParseHelpers, MarkdownToken } from "@tiptap/core";
import { OrderedList, ORDERED_LIST_MARKER_PATTERN } from "@tiptap/extension-list";
import { fromMarkdown } from "mdast-util-from-markdown";
import { blockMathPattern } from "@multica/core/documents/block-math";
import { splitFenceInfo } from "./code-block";

const marker = new RegExp(`^([ \\t]*)(${ORDERED_LIST_MARKER_PATTERN})[.)]\\s`);
const fence = /^ {0,3}(?:`{3,}|~{3,})/;

export function isSourceDiagram(language: string | null) {
  return language === "mermaid" || language === "plantuml";
}

// The ordered tokenizer strips one column less than the list marker width,
// then trims the opening of the first block. Recover literal code from the
// item's own source, never from a neighboring or nested item's token.
function literalBlocks(raw: string) {
  const match = marker.exec(raw);
  if (!match) return;

  // Isolate the current nesting level and give alphabetic and Roman markers
  // a numeric equivalent of exactly the same width for CommonMark.
  const offset = match[1]!.length;
  const lines = raw.split("\n");
  lines[0] = "1".repeat(match[2]!.length) + lines[0]!.slice(offset + match[2]!.length);
  if (offset) {
    for (let i = 1; i < lines.length; i++) {
      lines[i] = lines[i]!.slice(Math.min(offset, /^[ \t]*/.exec(lines[i]!)![0].length));
    }
  }
  const list = fromMarkdown(lines.join("\n")).children[0];
  if (list?.type !== "list" || !list.ordered) return;
  return { lines, blocks: list.children[0]?.children.filter(block => block.type === "code") };
}

function restoreItem(item: MarkdownToken, helpers: MarkdownParseHelpers): MarkdownToken {
  const { raw, tokens } = item;
  if (!raw || !tokens?.length) return item;
  const codes = tokens.filter(token => token.type === "code");
  if (!codes.length && tokens.length === 1) return item;
  const literal = codes.some(token => fence.test(token.raw ?? "") && !isSourceDiagram(splitFenceInfo(token.lang).language))
    ? literalBlocks(raw)
    : undefined;

  let index = -1;
  const restored = tokens.map((token, position) => {
    // Only the first continuation block loses the leftover marker column
    // in Tiptap. Its list writer adds the full prefix to every physical line.
    if (position > 0 && token.type === "paragraph" && token.text && helpers.tokenizeInline) {
      const text = token.text.replace(/(^|\n) /g, "$1");
      if (text !== token.text) {
        return { ...token, raw: text, text, tokens: helpers.tokenizeInline(text) };
      }
    }
    if (token.type === "blockMath" && token.raw?.includes("\n ")) {
      // Remove the list column before matching the existing formula again.
      // Otherwise the closing delimiter's indent becomes a new expression line.
      const expression = blockMathPattern.exec(token.raw.replace(/\n /g, "\n"))?.[1];
      if (expression !== undefined) {
        return { ...token, attributes: { ...token.attributes, expression } };
      }
    }
    if (token.type !== "code") return token;
    index++;
    if (!token.raw || !fence.test(token.raw)) return token;
    const { language } = splitFenceInfo(token.lang);
    if (isSourceDiagram(language)) {
      // Preflight reads the projected fence, not the original list item.
      // Marked keeps the opening indent in the text of tilde fences.
      if (!/^ {1,3}~{3,}/.test(token.raw)) return token;
      const diagram = fromMarkdown(token.raw).children[0];
      return diagram?.type === "code" && diagram.lang === language ? { ...token, text: diagram.value } : token;
    }
    if (!literal || literal.blocks?.length !== codes.length) return token;
    const { lines, blocks } = literal;
    const block = blocks[index]!;
    if (!block.position || block.lang !== language) return token;

    // Match the physical lines as well as the order. The two parsers can
    // disagree about where a fence ends, e.g. around another block marker.
    const start = block.position.start.line - 1;
    const rawLines = token.raw.trimEnd().split("\n");
    if (rawLines.length !== block.position.end.line - start ||
        rawLines.some((line, i) => line.trim() !== lines[start + i]?.trim())) {
      return token;
    }
    return { ...token, text: block.value };
  });
  return { ...item, tokens: restored };
}

export const DocumentOrderedList = OrderedList.extend({
  parseMarkdown(token, helpers) {
    const ordered = token.ordered && token.items
      ? { ...token, items: token.items.map(item => restoreItem(item, helpers)) }
      : token;
    return OrderedList.config.parseMarkdown!(ordered, helpers);
  },
});
