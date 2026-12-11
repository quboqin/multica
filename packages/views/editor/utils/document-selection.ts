import type { Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";

export function restoreDocumentSelection(
  editor: Editor,
  range: { from: number; to: number },
) {
  const { doc, tr } = editor.state;
  const resolve = (position: number) =>
    doc.resolve(Math.max(0, Math.min(position, doc.content.size)));
  // Atom and wrapper boundaries are not text positions. Between falls back to
  // a nearby node selection when the restored document contains no text.
  editor.view.dispatch(
    tr.setSelection(
      TextSelection.between(resolve(range.from), resolve(range.to)),
    ),
  );
}
