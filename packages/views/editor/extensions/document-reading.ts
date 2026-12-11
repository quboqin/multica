import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { getDocumentReading, resolveDocumentSections, useDocumentReading, type ReadingUnit } from "@multica/core/documents/reading";

const key = new PluginKey<DecorationSet>("documentReading");
function decorate(doc: ProseMirrorNode, scope: string) {
  const units: (ReadingUnit & { node: ProseMirrorNode; pos: number })[] = [];
  const collect = (node: ProseMirrorNode, pos: number, scope = "", parentScope = "") => {
    if (node.type.name === "documentSourceHeader") return;
    if (node.type.name === "documentSourceBlock") {
      node.forEach((child, offset) => collect(child, pos + 1 + offset, scope, parentScope)); return;
    }
    units.push({ node, pos, text: node.type.name === "documentColumns" ? "" : node.textContent, id: node.attrs.headingId ?? undefined,
      scope, parentScope, level: node.type.name === "heading" ? node.attrs.level : undefined });
    if (node.type.name === "documentColumns") node.forEach((column, offset) => {
      column.forEach((child, childOffset) => collect(child, pos + 2 + offset + childOffset, column.attrs.id, scope));
    });
  };
  doc.forEach((node, pos) => collect(node, pos));
  const resolved = resolveDocumentSections(units, getDocumentReading(scope));
  const matches = new Set(resolved.matches);
  return DecorationSet.create(doc, units.flatMap(({ node, pos }, index) => {
    const attrs: Record<string, string> = {};
    if (resolved.hidden[index]) attrs["data-document-section-hidden"] = "";
    if (matches.has(index)) attrs["data-document-search-match"] = "";
    if (resolved.active === index) attrs["data-document-search-active"] = "";
    return Object.keys(attrs).length ? [Decoration.node(pos, pos + node.nodeSize, attrs)] : [];
  }));
}

export const DocumentReading = Extension.create<{ scope: string }>({
  name: "documentReading",
  addOptions: () => ({ scope: "" }),
  addProseMirrorPlugins() {
    const scope = this.options.scope;
    return [new Plugin<DecorationSet>({
      key,
      state: {
        init: (_, state) => decorate(state.doc, scope),
        apply: (tr, previous) => tr.docChanged || tr.getMeta(key) ? decorate(tr.doc, scope) : previous,
      },
      props: { decorations: (state) => key.getState(state) },
      view(view) {
        let current = getDocumentReading(scope);
        const unsubscribe = useDocumentReading.subscribe(() => {
          const next = getDocumentReading(scope);
          if (current === next) return;
          const navigate = next.query && (next.query !== current.query || next.match !== current.match);
          current = next;
          view.dispatch(view.state.tr.setMeta(key, true).setMeta("addToHistory", false));
          if (navigate) view.dom.querySelector("[data-document-search-active]")?.scrollIntoView({ block: "center" });
        });
        return { destroy: unsubscribe };
      },
    })];
  },
});
