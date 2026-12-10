import Paragraph from "@tiptap/extension-paragraph";

export const ParagraphExtension = Paragraph.extend({
  renderMarkdown(node, helpers, context) {
    const rendered = Paragraph.config.renderMarkdown?.call(this, node, helpers, context) ?? "";
    // A paragraph is literal text, not a blockMath node. Escape both opening
    // dollars so it cannot consume subsequent blocks after HTML wrappers
    // disappear. Escaping only the first is insufficient: marked probes slice(1).
    // Leave leading backticks alone because they delimit inline code.
    return rendered.replace(/^([^`\n]?)\$\$/, (_match, prefix: string) =>
      `${prefix}\\$\\$`);
  },
});
