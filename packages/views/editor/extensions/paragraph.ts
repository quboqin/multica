import Paragraph from "@tiptap/extension-paragraph";

export const ParagraphExtension = Paragraph.extend({
  renderMarkdown(node, helpers, context) {
    const rendered = Paragraph.config.renderMarkdown?.call(this, node, helpers, context) ?? "";
    const first = node.content?.[0];
    if (first?.type === "text" && first.marks?.some(mark => mark.type === "code") && first.text?.startsWith("$$")) {
      const text = first.text;
      const span = `\`${text}\``;
      if (rendered.startsWith(span)) {
        // A single opening backtick exposes $$ to marked's block-start probe.
        // Use a longer code delimiter, including when the code contains backticks.
        let width = 2;
        for (const match of text.matchAll(/`+/g)) width = Math.max(width, match[0].length + 1);
        const delimiter = "`".repeat(width);
        const padding = text.endsWith("`") ? " " : "";
        return `${delimiter}${padding}${text}${padding}${delimiter}${rendered.slice(span.length)}`;
      }
    }
    // A paragraph is literal text, not a blockMath node. Escape both opening
    // dollars so it cannot consume subsequent blocks after HTML wrappers
    // disappear. Escaping only the first is insufficient: marked probes slice(1).
    // Other leading backticks delimit inline code rather than literal dollars.
    return rendered.replace(/^([^`\n]?)\$\$/, (_match, prefix: string) =>
      `${prefix}\\$\\$`);
  },
});
