import { Editor, Node, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { afterEach, expect, it, vi } from "vitest";
import { restoreDocumentSelection } from "./document-selection";

const editors: Editor[] = [];
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  vi.restoreAllMocks();
});
function editorFor(content: JSONContent) {
  const atom = Node.create({
    name: "sheet",
    group: "block",
    atom: true,
    parseHTML: () => [{ tag: "sheet" }],
    renderHTML: () => ["sheet"],
  });
  const editor = new Editor({
    extensions: [StarterKit.configure({ trailingNode: false }), atom],
    content,
  });
  editors.push(editor);
  return editor;
}
it("restores valid selections at atom boundaries and in atom-only documents", () => {
  const warning = vi.spyOn(console, "warn");
  const editor = editorFor({ type: "doc", content: [{ type: "sheet" }] });
  restoreDocumentSelection(editor, { from: 0, to: 200 });
  expect(editor.state.selection.toJSON()).toMatchObject({
    type: "node",
    anchor: 0,
  });
  expect(warning).not.toHaveBeenCalled();
});
it("keeps text ranges and clamps old positions after a shorter replacement", () => {
  const editor = editorFor({
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "Hello" }] },
    ],
  });
  restoreDocumentSelection(editor, { from: 2, to: 4 });
  expect(editor.state.selection.toJSON()).toMatchObject({
    type: "text",
    anchor: 2,
    head: 4,
  });
  restoreDocumentSelection(editor, { from: 99, to: 100 });
  expect(editor.state.selection.$from.parent.inlineContent).toBe(true);
});
