import { createRef } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { NavigationProvider } from "../navigation/context";
import { renderWithI18n } from "../test/i18n";
import { ContentEditor, type ContentEditorRef } from "./content-editor";
import { useComposerSubmit } from "./use-composer-submit";

afterEach(cleanup);

async function sendReply() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const editorRef = createRef<ContentEditorRef>();
  const { container } = renderWithI18n(
    <NavigationProvider value={{
      push: vi.fn(), replace: vi.fn(), back: vi.fn(), pathname: "/test",
      searchParams: new URLSearchParams(), hash: "", getShareableUrl: (path) => path,
    }}>
      <QueryClientProvider client={client}>
        <ContentEditor ref={editorRef} defaultValue="First reply" showBubbleMenu={false} />
      </QueryClientProvider>
    </NavigationProvider>,
  );
  await waitFor(() => expect(editorRef.current?.getMarkdown()).toBe("First reply"));
  const dom = container.querySelector<HTMLElement>(".ProseMirror")!;
  const { result } = renderHook(() => useComposerSubmit({
    editorRef,
    uploadGate: { uploading: false, onUploadingChange: vi.fn(), isBlocked: () => false },
    onSubmit: async () => true,
    onAccepted: () => editorRef.current!.clearContent(),
    afterAccepted: "blur",
  }));
  await act(async () => {
    dom.focus();
    await result.current.submit();
  });
  expect(editorRef.current?.getMarkdown()).toBe("");
  return { dom, editorRef };
}

async function flushFrames() {
  await act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
}

it("drops the caret after a sent reply when the box remains empty", async () => {
  const { dom } = await sendReply();
  await flushFrames();
  expect(dom).not.toHaveFocus();
});

it("keeps the next reply focused when typing resumes before the post-send frame", async () => {
  const { dom, editorRef } = await sendReply();
  act(() => { editorRef.current!.insertText("Next reply"); });
  await flushFrames();
  expect(editorRef.current?.getMarkdown()).toBe("Next reply");
  expect(dom).toHaveFocus();
});

it("leaves a selection made elsewhere after sending untouched", async () => {
  const { dom } = await sendReply();
  const other = document.createElement("button");
  other.textContent = "Outside";
  dom.parentElement!.append(other);
  act(() => {
    other.focus();
    document.getSelection()!.selectAllChildren(other);
  });
  await flushFrames();
  expect(other).toHaveFocus();
  expect(document.getSelection()?.toString()).toBe("Outside");
});
