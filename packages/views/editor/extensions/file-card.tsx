"use client";

/**
 * FileCard — Tiptap node extension for rendering uploaded non-image files
 * as styled cards instead of plain markdown links.
 *
 * Markdown serialization: `!file[filename](href)` — custom syntax that is
 * unambiguous (standard `[name](url)` is indistinguishable from regular links).
 *
 * Loading pipeline: preprocessFileCards in preprocess.ts converts both the
 * new `!file[name](url)` syntax AND legacy `[name](cdnUrl)` lines into HTML
 * divs BEFORE @tiptap/markdown parses the content. The markdownTokenizer
 * below acts as a fallback for any direct markdown parsing that bypasses
 * preprocessing.
 */

import { Node, mergeAttributes } from "@tiptap/core";
import { ReactNodeViewRenderer, NodeViewWrapper } from "@tiptap/react";
import type { NodeViewProps } from "@tiptap/react";
import { parseFileCardLine } from "@multica/ui/markdown/file-cards";
import { escapeMarkdownLabel } from "../utils/escape-markdown-label";
import { paragraphBlockStart } from "./paragraph-math";
import { Attachment } from "../attachment";

function* cardLines(paragraph: string) {
  for (const match of paragraph.slice(1).matchAll(/(?<=\n)!file\[[^\r\n]*/g)) {
    if (parseFileCardLine(match[0].trimEnd())) yield match;
  }
}

const starts = new WeakMap<object, number>();
function cardStart(this: { lexer: object }) {
  return starts.get(this.lexer) ?? -1;
}

// React NodeView — thin wrapper, all rendering lives in <Attachment>

export function FileCardView({ node, editor, deleteNode }: NodeViewProps) {
  const href = (node.attrs.href as string) || "";
  const filename = (node.attrs.filename as string) || "";
  const uploading = node.attrs.uploading as boolean;
  const editable = editor?.isEditable ?? false;

  return (
    <NodeViewWrapper as="div" className="file-card-node" data-type="fileCard">
      <div contentEditable={false}>
        <Attachment
          attachment={{ kind: "url", url: href, filename, uploading }}
          editable={editable}
          onDelete={editable ? deleteNode : undefined}
        />
      </div>
    </NodeViewWrapper>
  );
}

// Tiptap Node Extension

export const FileCardExtension = Node.create({
  name: "fileCard",
  group: "block",
  atom: true,

  addAttributes() {
    return {
      href: {
        default: "",
        rendered: false, // Don't put href on DOM — prevents link behavior
      },
      filename: {
        default: "",
        rendered: false,
      },
      fileSize: {
        default: 0,
        rendered: false,
      },
      uploading: {
        default: false,
        rendered: false,
      },
      uploadId: {
        default: null,
        rendered: false,
      },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'div[data-type="fileCard"]',
        getAttrs: (el) => ({
          href: (el as HTMLElement).getAttribute("data-href"),
          filename: (el as HTMLElement).getAttribute("data-filename"),
        }),
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, {
        "data-type": "fileCard",
        "data-href": node.attrs.href,
        "data-filename": node.attrs.filename,
      }),
    ];
  },

  // Structured document blocks can go directly through marked. Its start
  // callback sees src.slice(1), missing a possible opening backtick.
  onBeforeCreate() {
    const marked = this.editor.storage.markdown?.manager.instance;
    if (!marked || marked.defaults.extensions?.startBlock?.includes(cardStart)) return;
    marked.use({ extensions: [{
      name: "fileCard",
      level: "block",
      start: cardStart,
      tokenizer(src) {
        const rules = marked.Lexer.rules;
        const paragraph = rules.block.gfm.paragraph.exec(src)?.[0];
        starts.set(this.lexer, paragraph?.includes("!file[")
          ? paragraphBlockStart(paragraph, rules.inline.gfm, cardLines(paragraph))
          : -1);
        return undefined;
      },
    }] });
  },

  // Markdown: custom !file[name](url) syntax for unambiguous roundtrip.
  // Standard [name](url) is indistinguishable from regular links — the old
  // regex-based CDN hostname matching in preprocessFileCards was fragile.
  markdownTokenizer: {
    name: "fileCard",
    level: "block" as const,
    start() {
      // The lexer-aware callback above handles paragraph interruption.
      return -1;
    },
    tokenize(src: string) {
      if (!src.startsWith("!file[")) return undefined;
      const raw = /^[^\r\n]+/.exec(src)![0];
      const card = parseFileCardLine(raw.trimEnd());
      if (!card) return undefined;
      return { type: "fileCard", raw, attributes: card };
    },
  },
  parseMarkdown: (token: any, helpers: any) => {
    return helpers.createNode("fileCard", token.attributes);
  },
  renderMarkdown: (node: any) => {
    const { href, filename, uploading } = node.attrs || {};
    // An in-flight placeholder is not content. The document IS the draft body
    // (getMarkdown → setDraft), so serialising it would persist `!file[x](
    // )` — a line the tokenizer above cannot parse back, leaving dead literal
    // text in the draft that outlives the upload and ships with the comment.
    // Emitting nothing is the whole guarantee: the card becomes content the
    // moment it has a real href, and never before.
    if (uploading === true || !href) return "";
    return `!file[${escapeMarkdownLabel(filename || "file")}](${href})`;
  },

  addNodeView() {
    return ReactNodeViewRenderer(FileCardView);
  },
});
