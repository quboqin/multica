import type { Root } from "mdast";
import { headingIdFromMarker } from "@multica/core/documents/headings";

export function remarkDocumentHeadings() {
  return (tree: Root) => {
    const ids = new Map<string, number>();
    for (const node of tree.children) {
      const id = node.type === "html" ? headingIdFromMarker(node.value) : undefined;
      if (id) ids.set(id, (ids.get(id) ?? 0) + 1);
    }
    tree.children.forEach((node, index) => {
      const previous = tree.children[index - 1];
      if (node.type !== "heading" || previous?.type !== "html") return;
      const id = headingIdFromMarker(previous.value);
      if (!id || ids.get(id) !== 1) return;
      node.data = { ...node.data, hProperties: { ...node.data?.hProperties, "data-document-heading-id": id } };
    });
  };
}
