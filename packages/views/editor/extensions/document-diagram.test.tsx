import { Editor } from "@tiptap/core";
import { EditorContent } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { addDiagramNode, createDiagram } from "@multica/core/documents/diagram";
import { DocumentDiagramNode } from "./document-diagram";

const draw = vi.hoisted(() => vi.fn<(raw: string, write?: (raw: string) => void) => void>());
vi.mock("../../documents/native-diagram", () => ({
  NativeDiagram: ({ raw, onChange }: { raw: string; onChange?: (raw: string) => void }) => {
    draw(raw, onChange);
    return null;
  },
}));

afterEach(() => {
  cleanup();
  draw.mockClear();
});

it("keeps the same diagram writer across selection changes and respects read-only mode", async () => {
  const raw = createDiagram("uml");
  const editor = new Editor({
    extensions: [StarterKit, DocumentDiagramNode],
    content: { type: "doc", content: [
      { type: "paragraph" },
      { type: "documentDiagram", attrs: { raw } },
    ] },
  });
  try {
    render(<EditorContent editor={editor} />);
    await waitFor(() => expect(draw).toHaveBeenCalledWith(raw, expect.any(Function)));
    const write = draw.mock.lastCall![1]!;
    draw.mockClear();
    act(() => { editor.commands.setNodeSelection(2); });
    await waitFor(() => expect(draw).toHaveBeenCalled());
    expect(draw.mock.lastCall![1]).toBe(write);
    const updated = addDiagramNode(raw, "class", "Updated");
    act(() => write(updated));
    await waitFor(() => expect(draw).toHaveBeenLastCalledWith(updated, write));
    act(() => {
      editor.setEditable(false);
      editor.commands.setTextSelection(1);
    });
    await waitFor(() => expect(draw).toHaveBeenLastCalledWith(updated, undefined));
    expect(editor.getJSON().content![1]!.attrs!.raw).toBe(updated);
  } finally {
    act(() => editor.destroy());
  }
});

it("ignores a pending diagram edit if editing has been disabled", async () => {
  const raw = createDiagram("uml");
  const editor = new Editor({
    extensions: [StarterKit, DocumentDiagramNode],
    content: { type: "doc", content: [{ type: "documentDiagram", attrs: { raw } }] },
  });
  try {
    render(<EditorContent editor={editor} />);
    await waitFor(() => expect(draw).toHaveBeenCalledWith(raw, expect.any(Function)));
    const write = draw.mock.lastCall![1]!;
    act(() => editor.setEditable(false));
    act(() => write(addDiagramNode(raw, "class", "Late edit")));
    expect(editor.getJSON().content![0]!.attrs!.raw).toBe(raw);
  } finally {
    act(() => editor.destroy());
  }
});
