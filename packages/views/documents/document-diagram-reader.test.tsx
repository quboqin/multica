import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { documentBlock, documentFence, documentSourceHeader } from "@multica/core/documents/source";
import { createDiagram, readDiagram } from "@multica/core/documents/diagram";
import { createExcalidrawSource, readExcalidrawSource } from "@multica/core/documents/excalidraw";
import type { DocumentSnapshot } from "@multica/core/documents/schema";
import { renderWithI18n } from "../test/i18n";
import { DocumentContent } from "./document-content";
import { DocumentVersionComparison } from "./document-version-comparison";

vi.mock("@multica/core/documents/diagram", { spy: true });
vi.mock("@multica/core/documents/excalidraw", { spy: true });
vi.mock("../editor/readonly-content", () => ({ ReadonlyContent: () => null }));
vi.mock("@excalidraw/excalidraw", () => ({
  Excalidraw: ({ viewModeEnabled }: { viewModeEnabled: boolean }) => <div>{viewModeEnabled && "Read-only scene"}</div>,
  MainMenu: Object.assign(() => null, { DefaultItems: { ClearCanvas: () => null, ChangeCanvasBackground: () => null } }),
  restoreElements: (elements: unknown) => elements,
  hashElementsVersion: () => 0,
  exportToBlob: async () => new Blob(["scene"], { type: "image/png" }),
}));
vi.mock("@xyflow/react", () => ({
  ReactFlowProvider: ({ children }: { children: ReactNode }) => children,
  ReactFlow: ({ nodesDraggable, nodes, onNodeClick }: {
    nodesDraggable: boolean;
    nodes: { id: string; ariaLabel: string }[];
    onNodeClick: (event: unknown, node: { id: string }) => void;
  }) => <button onClick={event => nodes[0] && onNodeClick(event, nodes[0])}>
    {!nodesDraggable && "Read-only diagram"} {nodes[0]?.ariaLabel}
  </button>,
  useReactFlow: () => ({ fitView: vi.fn(), zoomIn: vi.fn(), zoomOut: vi.fn() }),
  MarkerType: { ArrowClosed: "arrowclosed" },
  Position: { Left: "left", Right: "right" },
  Handle: () => null,
  NodeResizer: () => null,
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const id = "019abcde-1111-7111-8111-111111111111";
const node = { id: "n", type: "rectangle", label: "Start", position: { x: 0, y: 0 }, width: 120, height: 64 };
const diagram = { ...JSON.parse(createDiagram("flowchart", id)), nodes: [node] };
const scene = JSON.parse(createExcalidrawSource(id));
const bodyOf = (payload: string) =>
  documentSourceHeader + "\n\n" + documentBlock(id, documentFence("multica-diagram", payload));

it("shares each side's validated diagram with its lazy canvas and print image", async () => {
  const create = vi.fn(() => "blob:print");
  vi.stubGlobal("URL", class extends URL {
    static override createObjectURL = create;
    static override revokeObjectURL = vi.fn();
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    measureText: (text: string) => ({ width: text.length * 7 }),
  } as CanvasRenderingContext2D);
  const snapshot = (version: number, payload: string): DocumentSnapshot => ({
    version, body: bodyOf(payload), source_hash: "a".repeat(64), title: "Diagram", actor_id: null,
    actor_type: "member", action: "update", restored_from: null, created_at: "2026-12-07T00:00:00Z",
  });
  const uml = createDiagram("uml", id);
  const flow = JSON.stringify(diagram);
  const board = JSON.stringify(scene);
  const client = new QueryClient();
  const compare = (right: DocumentSnapshot) => <QueryClientProvider client={client}>
    <DocumentVersionComparison documentId="doc" workspaceId="ws" left={snapshot(1, uml)} right={right} />
  </QueryClientProvider>;
  const diagrams = vi.mocked(readDiagram).mockClear();
  const scenes = vi.mocked(readExcalidrawSource).mockClear();
  const view = renderWithI18n(compare(snapshot(2, board)));
  expect(await screen.findByText("Read-only scene")).toBeVisible();
  expect(await screen.findByText("Read-only diagram")).toBeVisible();
  await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
  const calls = () => [diagrams.mock.calls.length, scenes.mock.calls.length];
  const initial = calls();
  view.rerender(compare(snapshot(2, board)));
  const same = calls();
  view.rerender(compare(snapshot(3, flow)));
  expect(await screen.findByText("Read-only diagram Start")).toBeVisible();
  expect(screen.queryByText("Read-only scene")).toBeNull();
  await waitFor(() => expect(create).toHaveBeenCalledTimes(3));
  expect([initial, same, calls()]).toEqual([[1, 1], [1, 1], [2, 1]]);
  expect(diagrams.mock.calls).toEqual([[uml], [flow]]);
  expect(scenes.mock.calls).toEqual([[board]]);
});

it("revalidates a changed payload or reading scope without treating a scene as a flowchart", async () => {
  const client = new QueryClient();
  const render = (payload: string, readingScope: string) => {
    const body = bodyOf(payload);
    return <QueryClientProvider client={client}>
      <DocumentContent documentId="doc" workspaceId="ws" content={body} readingScope={readingScope} snapshot={{ body }} />
    </QueryClientProvider>;
  };
  const diagrams = vi.mocked(readDiagram).mockClear();
  const scenes = vi.mocked(readExcalidrawSource).mockClear();
  const raw = JSON.stringify(scene);
  const view = renderWithI18n(render(raw, "alice/ws/doc"));
  expect(await screen.findByText("Read-only scene")).toBeVisible();
  view.rerender(render(raw, "bob/ws/doc"));
  const changed = JSON.stringify({ ...scene, appState: { gridSize: 16 } });
  view.rerender(render(changed, "bob/ws/doc"));
  expect(screen.getByText("Read-only scene")).toBeVisible();
  expect(scenes.mock.calls).toEqual([[raw], [raw], [changed]]);
  expect(diagrams).not.toHaveBeenCalled();
});

it("keeps malformed, unknown and future diagrams as source without mounting an engine", () => {
  const client = new QueryClient();
  const render = (body: string) => <QueryClientProvider client={client}>
    <DocumentContent content={body} snapshot={{ body }} />
  </QueryClientProvider>;
  const view = renderWithI18n(render(bodyOf(JSON.stringify({ ...scene, schemaVersion: 2 }))));
  for (const model of [
    { ...diagram, nodes: [node, node] },
    { ...diagram, edges: [{ id: "e", source: "n", target: "gone", label: "", relation: "arrow" }] },
    { ...scene, elements: [{ ...node, x: 0, y: 0, type: "image", fileId: "missing" }] },
    { ...scene, files: { secret: { attachmentId: id, dataURL: "data:" } } },
    { ...diagram, kind: "future" },
    { ...scene, schemaVersion: 2 },
  ]) {
    const fence = documentFence("multica-diagram", JSON.stringify(model));
    view.rerender(render(documentSourceHeader + "\n\n" + documentBlock(id, fence)));
    expect(view.container.querySelector("pre")?.textContent).toContain(fence.trimEnd());
    expect(screen.queryByText(/Read-only/)).toBeNull();
  }
});

it("resets a nested flowchart selection only when the preview changes version", async () => {
  const client = new QueryClient();
  const columns = "019abcde-1111-7111-8111-111111111112";
  const column = "019abcde-1111-7111-8111-111111111113";
  const preview = (version: number, label: string) => {
    const inner = bodyOf(JSON.stringify({ ...diagram, nodes: [{ ...node, label }] }));
    const body = documentSourceHeader + "\n\n" + documentBlock(columns, documentFence("multica-columns", JSON.stringify({
      schemaVersion: 1, id: columns, columns: [{ id: column, body: inner }],
    })));
    return <QueryClientProvider client={client}>
      <DocumentContent content={body} snapshot={{ body }} historyVersion={version} />
    </QueryClientProvider>;
  };
  const view = renderWithI18n(preview(2, "Start"));
  fireEvent.click(await screen.findByRole("button", { name: "Read-only diagram Start" }));
  view.rerender(preview(2, "Start"));
  expect(screen.getByRole("textbox", { name: "Label" })).toHaveValue("Start");
  view.rerender(preview(1, "Before"));
  expect(screen.getByText("Read-only diagram Before")).toBeVisible();
  expect(screen.queryByRole("textbox", { name: "Label" })).toBeNull();
});

it("initializes a new whiteboard viewport only for the history side that changes", async () => {
  const client = new QueryClient();
  const snapshot = (version: number, x: number): DocumentSnapshot => ({
    version, source_hash: "a".repeat(64), title: "Board", actor_id: null,
    actor_type: "member", action: "update", restored_from: null, created_at: "2026-12-07T00:00:00Z",
    body: bodyOf(JSON.stringify({
      ...scene, elements: [{ id: "box", type: "rectangle", x, y: 0, width: 120, height: 80 }],
    })),
  });
  const compare = (right: DocumentSnapshot) => <QueryClientProvider client={client}>
    <DocumentVersionComparison documentId="doc" workspaceId="ws" left={snapshot(1, 100)} right={right} />
  </QueryClientProvider>;
  const view = renderWithI18n(compare(snapshot(2, 2600)));
  const [left, right] = await screen.findAllByText("Read-only scene");
  view.rerender(compare(snapshot(2, 2600)));
  expect(screen.getAllByText("Read-only scene")[1]).toBe(right);
  view.rerender(compare(snapshot(3, 0)));
  const boards = screen.getAllByText("Read-only scene");
  expect(boards).toHaveLength(2);
  expect(boards[0]).toBe(left);
  expect(boards[1]).not.toBe(right);
});
