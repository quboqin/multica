import type { Editor } from "@tiptap/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { documentBlock, documentSourceHeader } from "@multica/core/documents/source";
import { NavigationProvider } from "../navigation/context";
import { renderWithI18n } from "../test/i18n";
import { ContentEditor } from "./content-editor";

afterEach(cleanup);

it.each([
  ["structured", documentSourceHeader + "\n\n" + documentBlock(crypto.randomUUID(), "Saved paragraph")],
  ["chunked", "Saved paragraph\n\n".repeat(510)],
])("keeps the %s document when undoing the first edit after loading", async (_, source) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const { container } = renderWithI18n(
    <NavigationProvider value={{
      push: vi.fn(), replace: vi.fn(), back: vi.fn(), pathname: "/test",
      searchParams: new URLSearchParams(), hash: "", getShareableUrl: (path) => path,
    }}>
      <QueryClientProvider client={client}>
        <ContentEditor documentMode value={source} showBubbleMenu={false} />
      </QueryClientProvider>
    </NavigationProvider>,
  );
  const editor = await waitFor(() => {
    const el = container.querySelector<HTMLElement & { editor: Editor }>(".ProseMirror");
    expect(el?.editor?.getText()).toContain("Saved paragraph");
    return el!.editor;
  });
  const loaded = editor.getJSON();
  expect(editor.can().undo()).toBe(false);
  act(() => { editor.commands.insertContentAt(1, "First edit "); });
  expect(editor.getText()).toContain("First edit");
  act(() => { editor.commands.undo(); });
  expect(editor.getJSON()).toEqual(loaded);
  expect(editor.can().undo()).toBe(false);
  act(() => { editor.commands.redo(); });
  expect(editor.getText()).toContain("First edit");
});
