import { closesMarkdownFence } from "@multica/core/documents/markdown-ranges";
import type { MarkdownLexerConfiguration, MarkdownParseHelpers, MarkdownToken } from "@tiptap/core";
import { detectMarkerType, markerToStart, OrderedList, ORDERED_LIST_MARKER_PATTERN } from "@tiptap/extension-list";
import { fromMarkdown } from "mdast-util-from-markdown";
import { blockMathPattern } from "@multica/core/documents/block-math";
import { readingLists } from "../../documents/reading-lists";
import { columns } from "../utils/list-columns";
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
  return { lines, children: list.children[0]?.children };
}

function ordinaryFence(token: MarkdownToken) {
  return token.type === "code" && fence.test(token.raw ?? "") && !isSourceDiagram(splitFenceInfo(token.lang).language);
}

function contentColumn(raw: string, prefix: RegExpExecArray) {
  // One to four columns after the punctuation belong to the marker.
  // A longer gap contributes only one column of structural indentation.
  const punctuation = prefix[0].slice(0, -1);
  const gap = /^[ \t]+/.exec(raw.slice(punctuation.length))?.[0];
  if (!gap) return columns(prefix[0]);
  const end = columns(punctuation);
  const content = columns(punctuation + gap);
  return content - end <= 4 ? content : end + 1;
}

// The collector trims the first continuation and leaves one marker column
// on later ones. Marked also emits text rather than paragraph inside bullets.
// Match each direct block to its physical lines before deciding whether the
// extra indentation reaches the four-column code threshold.
function restoreContinuations(item: MarkdownToken, lexer: MarkdownLexerConfiguration) {
  const { raw, tokens: blocks } = item;
  if (!raw || !blocks || blocks.length < 2) return;
  for (const block of blocks) {
    if (block.ordered) block.items?.forEach(child => restoreContinuations(child, lexer));
  }
  const prefix = marker.exec(raw);
  if (!prefix || !/\n[ \t]*\n/.test(raw)) return;
  const width = contentColumn(raw, prefix);
  const lines = raw.split("\n");
  let line = 0;
  let previousCode: { token: { raw: string; text: string }; end: number } | undefined;
  item.tokens = blocks.flatMap<MarkdownToken>((token, index) => {
    if (token.type === "space" || line >= lines.length) return token;
    if (token.ordered || !token.raw) {
      line = lines.length;
      return token;
    }
    const start = line;
    while (line < lines.length && !lines[line]!.trim()) line++;
    const body = token.raw.trimEnd().split("\n");
    const first = line;
    line += body.length;
    if (!index || first === start || line > lines.length ||
        (token.type !== "text" && token.type !== "paragraph" && token.codeBlockStyle !== "indented")) return token;
    const source = lines.slice(first, line);
    if (source.some((value, i) => value.trim() !== body[i]!.trim())) return token;
    const relative = source.map(value => {
      const indent = /^[ \t]*/.exec(value)![0];
      return " ".repeat(Math.max(0, columns(indent) - width)) + value.slice(indent.length);
    });
    if (relative.every(value => !value || value.startsWith("    "))) {
      const raw = relative.join("\n");
      const text = relative.map(value => value.slice(4)).join("\n");
      // A blank line inside indented code does not end the block. The first
      // chunk may have been lexed separately after the collector trimmed it.
      if (previousCode?.end === start) {
        const gap = "\n".repeat(first - start + 1);
        previousCode.token.raw += gap + raw;
        previousCode.token.text += gap + text;
        previousCode.end = line;
        return [];
      }
      const code = { type: "code", codeBlockStyle: "indented", raw, text };
      previousCode = { token: code, end: line };
      return code;
    }
    const text = relative.join("\n");
    // A wide separator can make Marked collect several distinct blocks
    // as one indented code token. Split it at the corrected content column.
    if (token.codeBlockStyle === "indented" && /\n[ \t]*\n/.test(text)) {
      return lexer.blockTokens(text).map(block =>
        (block.type === "text" || block.type === "paragraph") && block.raw
          ? { type: "paragraph", raw: block.raw.replace(/\n+$/, "") }
          : block,
      );
    }
    return { type: "paragraph", raw: text };
  });
}

function restoreItem(item: MarkdownToken, helpers: MarkdownParseHelpers): MarkdownToken {
  const { raw, tokens } = item;
  if (!raw || !tokens?.length) return item;
  // Only tokens before the first nested list come from this item's raw.
  // Later fences were collected with the child and restored at that boundary.
  const nested = tokens.findIndex(token => token.ordered);
  const codes = tokens.filter((token, i) => token.type === "code" && (nested < 0 || i < nested));
  if (!codes.length && tokens.length === 1) return item;
  const literal = codes.some(ordinaryFence)
    ? literalBlocks(raw)
    : undefined;

  const blocks = literal?.children?.filter(block => block.type === "code");
  let index = -1;
  const restored = tokens.map((token, position) => {
    // Tokenize recovered paragraphs only after document-wide link definitions
    // are known. Their indentation is already relative to the full marker.
    if (position > 0 && token.type === "paragraph" && !token.tokens && token.raw && helpers.tokenizeInline) {
      return { ...token, tokens: helpers.tokenizeInline(token.raw) };
    }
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
    if (!literal || index >= codes.length || blocks?.length !== codes.length) return token;
    const { lines } = literal;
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

function bulletBlocks(content: string, indent: string, lexer: MarkdownLexerConfiguration) {
  const source = indent + content;
  const blocks = lexer.blockTokens(source);
  const first = blocks[0];
  if (first?.type === "taskList" && first.raw) {
    // The checkbox tokenizer accepts one extra column after a blank line,
    // but slices two. Keep that outer paragraph out of the task altogether.
    for (const gap of first.raw.matchAll(/\n\n([ \t]*)(?=\S)/g)) {
      if (gap[1]!.length !== indent.length + 1) continue;
      return [
        ...lexer.blockTokens(source.slice(0, gap.index)),
        ...lexer.blockTokens(source.slice(gap.index + 2)),
      ];
    }
  }
  return blocks;
}

// The collector strips through the punctuation but trims the first block.
// With a four-column separator, Marked reads later quote markers and closing
// fences as indented code. Rebase only confirmed container delimiters. Leave
// literal lines and projected diagram source untouched.
function wideBlockColumns(raw: string, first: number, content: string) {
  const delimiter = /^ {4,7}(?:>|`{3,}|~{3,})/m;
  if (!delimiter.test(content)) return content;
  const literal = literalBlocks(raw);
  if (!literal?.children) return content;
  const lines = content.split("\n");
  const rebase = (i: number) => {
    const line = lines[i - first];
    if (line && delimiter.test(line) && line.trimStart() === literal.lines[i]?.trimStart()) {
      lines[i - first] = line.slice(4);
    }
  };
  for (const block of literal.children) {
    if (!block.position) continue;
    const start = block.position.start.line - 1;
    const end = block.position.end.line - 1;
    if (block.type === "blockquote") {
      for (let i = start; i <= end; i++) {
        if (/^ *>/.test(literal.lines[i]!)) rebase(i);
      }
    } else if (block.type === "code") {
      const opening = lines[start - first];
      if (!opening || !/^ {0,7}(?:`{3,}|~{3,})/.test(opening)) continue;
      if (start > first && isSourceDiagram(block.lang ?? null)) {
        // Later openers still have their indent. Remove the separator
        // from the entire fence, as for a one-to-three-column gap.
        for (let i = start - first; i <= end - first && i < lines.length; i++) {
          lines[i] = lines[i]!.replace(/^ {4}/, "");
        }
        continue;
      }
      rebase(start);
      if (end > start && closesMarkdownFence(literal.lines[start]!, literal.lines[end]!)) rebase(end);
    }
  }
  return lines.join("\n");
}

// The collector trims the opening of its first continuation before lexing.
// Wait for item.raw so a literal heading or quote is lexed at code depth.
function tokenizeBlocks(item: MarkdownToken, lexer: MarkdownLexerConfiguration) {
  if (!item.tokens) return;
  const index = item.tokens.findIndex(token => token.type === "pendingBlocks");
  if (index >= 0) {
    const raw = item.raw ?? "";
    const prefix = marker.exec(raw);
    const content = item.tokens[index]!.raw!;
    const lines = raw.split("\n");
    const start = item.tokens[0]?.type === "paragraph" ? item.tokens[0].raw?.split("\n").length ?? 1 : 1;
    let first = start;
    while (first < lines.length && !lines[first]!.trim()) first++;
    const indent = /^[ \t]*/.exec(lines[first] ?? "")![0];
    let children: MarkdownToken[];
    if (prefix && first > start && columns(indent) >= contentColumn(raw, prefix) + 4) {
      children = lexer.blockTokens("    " + content);
    } else if (/^[-+*][ \t]/.test(content)) {
      children = bulletBlocks(content, indent.slice(prefix ? prefix[0].length - 1 : indent.length), lexer);
    } else {
      const wide = prefix && contentColumn(raw, prefix) === columns(prefix[0].slice(0, -1)) + 4;
      children = lexer.blockTokens(wide ? wideBlockColumns(raw, first, content) : content);
    }
    item.tokens = [...item.tokens.slice(0, index), ...children, ...item.tokens.slice(index + 1)];
  }
  for (const token of item.tokens) {
    if (token.ordered) token.items?.forEach(child => tokenizeBlocks(child, lexer));
  }
}

type ItemScope = { width: number; blocks: MarkdownToken[]; parent?: ItemScope };

function ownerAt(owner: ItemScope, line: string) {
  const width = /^ +(?=\S)/.exec(line)?.[0].length;
  if (width === undefined) return owner;
  let target = owner;
  while (target.parent && width < target.width) target = target.parent;
  return width >= target.width ? target : owner;
}

function canReturnWithoutGap(block: MarkdownToken) {
  return block.type === "blockquote" || block.type === "heading" || ordinaryFence(block);
}

// Stripping list prefixes can merge adjacent quotes from several levels.
// Only explicitly quoted lines can return to an ancestor. A lazy continuation
// still belongs to the previous quote, regardless of its indentation.
function quoteRanges(owner: ItemScope, lines: string[], start: number, length: number) {
  const ranges: { owner: ItemScope; start: number; end: number }[] = [];
  let first = 0;
  for (let i = 1; i < length; i++) {
    const line = lines[start + i]!;
    if (!/^ +>/.test(line)) continue;
    const next = ownerAt(owner, line);
    if (next === owner) continue;
    ranges.push({ owner, start: first, end: i });
    first = i;
    owner = next;
  }
  if (first) ranges.push({ owner, start: first, end: length });
  return ranges;
}

// Tiptap collects every indented block up to the next ordered marker into
// the last child. Match whole blocks to physical lines, not text alone:
// an identical paragraph can occur at several levels in the same item.
function restoreParentBlocks(scope: ItemScope, raw: string, lexer: MarkdownLexerConfiguration) {
  if (!scope.parent || (!/\n[ \t]*\n /.test(raw) && !scope.blocks.some(canReturnWithoutGap))) return;
  const lines = raw.trimEnd().split("\n");
  let line = 0;
  let owner = scope;
  const moves: { owner: ItemScope; block: MarkdownToken }[] = [];
  let cut = scope.blocks.length;
  for (const [index, block] of scope.blocks.entries()) {
    if (block.type === "space") continue;
    const start = line;
    while (line < lines.length && !lines[line]!.trim()) line++;
    const body = block.raw?.trimEnd().split("\n");
    if (!body || line + body.length > lines.length) return;
    const boundary = canReturnWithoutGap(block) || (line > start && block.type === "paragraph");
    if (boundary || (owner !== scope && block.type === "paragraph")) {
      if (!body.every((text, i) => text.trim() === lines[line + i]!.trim())) return;
    }
    if (boundary) owner = ownerAt(owner, lines[line]!);
    if (block.type === "blockquote" && body.length > 1) {
      const ranges = quoteRanges(owner, lines, line, body.length);
      if (ranges.length) {
        cut = Math.min(cut, index);
        for (const range of ranges) {
          const parts = lexer.blockTokens(body.slice(range.start, range.end).join("\n"));
          if (parts.length !== 1 || parts[0]?.type !== "blockquote") return;
          owner = range.owner;
          moves.push({ owner, block: parts[0] });
        }
        line += body.length;
        continue;
      }
    }
    if (owner !== scope) {
      cut = Math.min(cut, index);
      let moved = block;
      const code = ordinaryFence(block);
      if (code || block.type === "paragraph") {
        const source = lines.slice(line, line + body.length);
        const text = source.map(value => value.slice(Math.min(owner.width, /^ */.exec(value)![0].length))).join("\n");
        if (code) {
          // The child collector may already have stripped literal whitespace.
          // Read the matched physical lines relative to their actual owner.
          const literal = fromMarkdown(text).children[0];
          if (literal?.type !== "code" || literal.lang !== splitFenceInfo(block.lang).language ||
              literal.position?.end.line !== body.length) return;
          moved = { ...block, text: literal.value };
        } else {
          moved = { type: "paragraph", raw: text, tokens: lexer.inlineTokens(text) };
        }
      }
      moves.push({ owner, block: moved });
    }
    line += body.length;
  }

  // Don't alter either item unless all physical ranges matched.
  scope.blocks.length = cut;
  for (const move of moves) move.owner.blocks.push(move.block);
}

function restoreListScope(item: MarkdownToken, lexer: MarkdownLexerConfiguration, parent?: ItemScope) {
  const { raw, tokens: blocks } = item;
  if (!raw || !blocks) return;
  const nested = blocks.at(-1);
  if (!parent && !nested?.ordered) return;
  const prefix = marker.exec(raw);
  if (!prefix) return;
  const scope = { width: prefix[0].length, blocks, parent };
  if (!nested?.ordered || !nested.items) {
    restoreParentBlocks(scope, raw, lexer);
    return;
  }

  // Tiptap appends the child list separately from the item's own raw lines.
  blocks.pop();
  restoreParentBlocks(scope, raw, lexer);
  blocks.push(nested);
  let group = nested;
  const children = nested.items;
  let start = 0;
  for (const [index, child] of children.entries()) {
    // A block returned to this item separates two child lists.
    if (blocks.at(-1) !== group) {
      group.items = children.slice(start, index);
      start = index;
      const number = marker.exec(child.raw ?? "")?.[2] ?? "1";
      group = { ...nested, start: markerToStart(number), typeMarker: detectMarkerType(number) };
      blocks.push(group);
    }
    restoreListScope(child, lexer, scope);
  }
  if (start) group.items = children.slice(start);
}

// Tiptap collects ordered markers before it asks the block lexer about
// code. Only retry a list when CommonMark places such a line inside a
// direct code block. The temporary prefix must be absent from the source and is
// removed before returning any raw source or code text.
function codeMarkers(raw: string) {
  if (!/\n[ \t]+\S+[.)][ \t]/.test(raw)) return;
  const prefix = marker.exec(raw);
  if (!prefix || !/^ {0,3}$/.test(prefix[1]!)) return;
  const lines = raw.split("\n");
  // Use the reader's content columns for lettered and Roman parents.
  // Only take line numbers from the projection, never its synthetic labels.
  const tree = fromMarkdown(raw);
  const projected = readingLists(raw, tree);
  const list = (projected.lines.size ? fromMarkdown(projected.body) : tree).children[0];
  if (list?.type !== "list" || !list.ordered) return;
  const used = new Set(raw.match(/\uE000\d+;/g));
  let id = 0;
  while (used.has(`\uE000${id};`)) id++;
  const guard = `\uE000${id};`;
  let count = 0;
  const items = [...list.children];
  for (const item of items) {
    for (const block of item.children) {
      if (block.type === "list" && block.ordered) {
        for (const child of block.children) items.push(child);
        continue;
      }
      if (block.type !== "code" || !block.position || isSourceDiagram(block.lang ?? null)) continue;
      for (let i = block.position.start.line - 1; i < block.position.end.line; i++) {
        const match = marker.exec(lines[i]!);
        if (!match) continue;
        const offset = match[1]!.length;
        lines[i] = lines[i]!.slice(0, offset) + guard + lines[i]!.slice(offset);
        count++;
      }
    }
  }
  return count ? { source: lines.join("\n"), guard, count } : undefined;
}

// Only accept a second collection if every protected line became literal
// code. Other extensions (for example block math) can own the same ranges.
function restoreCodeMarkers(list: MarkdownToken, guard: string, count: number) {
  const items = [...(list.items ?? [])];
  for (const item of items) {
    if (item.raw) item.raw = item.raw.replaceAll(guard, "");
    for (const block of item.tokens ?? []) {
      if (block.ordered) {
        if (block.raw) block.raw = block.raw.replaceAll(guard, "");
        for (const child of block.items ?? []) items.push(child);
        continue;
      }
      if (block.type !== "code" || !block.text?.includes(guard)) continue;
      const parts = block.text.split(guard);
      count -= parts.length - 1;
      block.text = parts.join("");
      block.raw = block.raw?.replaceAll(guard, "");
    }
  }
  return count === 0;
}

export const DocumentOrderedList = OrderedList.extend({
  markdownTokenizer: {
    ...OrderedList.config.markdownTokenizer!,
    tokenize(src, tokens, lexer) {
      const collect = (source: string) => OrderedList.config.markdownTokenizer!.tokenize(source, tokens, {
        ...lexer,
        inlineTokens(content) {
          // The ordered collector stops at the punctuation. Consume the
          // remaining separator only on indented lines of the main paragraph.
          return lexer.inlineTokens(content.replace(/\n /g, "\n"));
        },
        blockTokens(content) {
          return [{ type: "pendingBlocks", raw: content }];
        },
      });
      const list = collect(src);
      if (!list?.raw) return list;
      const restore = (result: MarkdownToken) => {
        result.items?.forEach(item => {
          tokenizeBlocks(item, lexer);
          restoreListScope(item, lexer);
          restoreContinuations(item, lexer);
        });
      };
      const projected = codeMarkers(list.raw);
      if (projected) {
        const retry = collect(projected.source);
        if (retry?.raw === projected.source) {
          restore(retry);
          if (restoreCodeMarkers(retry, projected.guard, projected.count)) {
            retry.raw = list.raw;
            return retry;
          }
        }
      }
      restore(list);
      return list;
    },
  },
  parseMarkdown(token, helpers) {
    const ordered = token.ordered && token.items
      ? { ...token, items: token.items.map(item => restoreItem(item, helpers)) }
      : token;
    return OrderedList.config.parseMarkdown!(ordered, helpers);
  },
});
