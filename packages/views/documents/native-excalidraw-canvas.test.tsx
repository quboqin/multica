import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createExcalidrawSource, readExcalidrawSource, type ExcalidrawSourceElement } from "@multica/core/documents/excalidraw";
import { renderWithI18n } from "../test/i18n";
import NativeExcalidrawCanvas from "./native-excalidraw-canvas";

type Change = (elements: ExcalidrawSourceElement[], state: { selectedElementIds: object }) => void;
let change: Change;
vi.mock("@excalidraw/excalidraw", () => ({
  Excalidraw: ({ onChange }: { onChange: Change }) => {
    change = onChange;
    return null;
  },
  MainMenu: Object.assign(() => null, { DefaultItems: { ClearCanvas: () => null, ChangeCanvasBackground: () => null } }),
  restoreElements: (elements: unknown) => elements,
  hashElementsVersion: (elements: { version: number }[]) => elements[0]?.version,
}));
vi.mock("./document-print-image", () => ({ DocumentPrintImage: () => null }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("reads the latest scene once per gesture and preserves files across consecutive changes and new props", () => {
  const image = { id: "i", type: "image" as const, x: 10, y: 20, width: 30, height: 40, fileId: "photo" };
  const base = JSON.parse(createExcalidrawSource());
  const withFile = (attachmentId: string) => JSON.stringify({
    ...base, elements: [{ ...image, version: 1 }], files: { photo: { attachmentId, future: "NUMBER" } },
  }).replace('"NUMBER"', "900719925474099312345");
  const first = withFile(crypto.randomUUID());
  const second = withFile(crypto.randomUUID());
  const client = new QueryClient();
  const changes: string[] = [];
  const canvas = (raw: string) => <QueryClientProvider client={client}>
    <NativeExcalidrawCanvas raw={raw} scene={readExcalidrawSource(raw)} onChange={value => changes.push(value)} />
  </QueryClientProvider>;
  const view = renderWithI18n(canvas(first));
  const parse = vi.spyOn(JSON, "parse");
  const move = (version: number) => act(() => change([{ ...image, version, x: version }], { selectedElementIds: {} }));
  move(2);
  move(3);
  expect(changes).toHaveLength(2);
  const reads = (raw: string) => parse.mock.calls.filter(([text]) => text === raw).length;
  // Each emitted result is also validated before it can be written.
  expect([reads(first), reads(changes[0]!), reads(changes[1]!)]).toEqual([1, 2, 1]);
  parse.mockRestore();
  view.rerender(canvas(second));
  move(4);
  expect(changes).toHaveLength(3);
  for (const [index, raw] of changes.entries()) {
    expect(raw).toContain("900719925474099312345");
    const scene = readExcalidrawSource(raw);
    expect(scene.files).toEqual(readExcalidrawSource(index < 2 ? first : second).files);
    expect(scene.elements[0]?.x).toBe(index + 2);
  }
});
