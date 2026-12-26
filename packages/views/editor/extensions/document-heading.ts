import Heading from "@tiptap/extension-heading";
import { headingMarker } from "@multica/core/documents/headings";

export const DocumentHeading = Heading.extend({
  addAttributes() {
    return { ...this.parent?.(), headingId: { default: null,
      parseHTML: (element) => element.getAttribute("data-document-heading-id"),
      renderHTML: (attributes) => attributes.headingId ? { "data-document-heading-id": attributes.headingId } : {},
    } };
  },
  renderMarkdown(node, helpers) {
    const content = `${"#".repeat(node.attrs?.level ?? 1)} ${helpers.renderChildren(node.content ?? [])}`;
    return node.attrs?.headingId ? `${headingMarker(node.attrs.headingId)}\n\n${content}` : content;
  },
});
