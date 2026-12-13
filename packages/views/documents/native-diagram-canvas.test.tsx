import type { ReactNode } from "react";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  addDiagramEdge, addDiagramNode, createDiagram, readDiagram,
  updateDiagramEdge, updateDiagramNode,
} from "@multica/core/documents/diagram";
import { renderWithI18n } from "../test/i18n";
import { NativeDiagram } from "./native-diagram";

interface FlowProps {
  nodes: { id: string }[];
  edges: { id: string }[];
  elementsSelectable: boolean;
  nodesFocusable: boolean;
  edgesFocusable: boolean;
  nodesDraggable: boolean;
  nodesConnectable: boolean;
  onNodeClick: (event: unknown, node: { id: string }) => void;
  onNodesChange: (changes: { type: "select"; id: string; selected: boolean }[]) => void;
  onEdgesChange?: (changes: { type: "select"; id: string; selected: boolean }[]) => void;
}
const flow = vi.hoisted(() => ({ current: null as FlowProps | null }));
vi.mock("@xyflow/react", () => ({
  ReactFlowProvider: ({ children }: { children: ReactNode }) => children,
  ReactFlow: (props: FlowProps) => {
    flow.current = props;
    return <>
      <button onClick={() => props.onNodeClick({}, props.nodes[0]!)}>Inspect node</button>
      <button onClick={() => props.onEdgesChange?.([{ type: "select", id: props.edges[0]!.id, selected: true }])}>Select edge with keyboard</button>
    </>;
  },
  useReactFlow: () => ({ fitView: vi.fn(), zoomIn: vi.fn(), zoomOut: vi.fn() }),
  MarkerType: { ArrowClosed: "arrowclosed" },
  Position: { Left: "left", Right: "right" },
  applyNodeChanges: (_changes: unknown, nodes: unknown) => nodes,
  Handle: () => null,
  NodeResizer: () => null,
}));
const printing = vi.hoisted(() => ({
  loaded: vi.fn(),
  create: null as (() => Promise<Blob>) | null,
}));
vi.mock("./export/graphics", async (importOriginal) => {
  printing.loaded();
  const actual = await importOriginal<typeof import("./export/graphics")>();
  return { ...actual, nativeDiagramSVG: () => ({ svg: "<svg/>" }) };
});
vi.mock("./document-print-image", () => ({
  DocumentPrintImage: ({ create }: { create: () => Promise<Blob> }) => {
    printing.create = create;
    return null;
  },
}));
afterEach(cleanup);
function fixture() {
  let raw = addDiagramNode(createDiagram("uml"), "class", "完整标签 Full multiline class label\nsecond line");
  const id = readDiagram(raw).nodes[0]!.id;
  raw = updateDiagramNode(raw, id, { width: 100, height: 70, fields: ["+ veryLongField: string", "+ 第二属性: number"], methods: ["+ completeMethod(argument: string): void"] });
  raw = addDiagramEdge(raw, id, id, "inheritance");
  raw = updateDiagramEdge(raw, readDiagram(raw).edges[0]!.id, { label: "Full edge label\n第二行" });
  return raw;
}
it("lets readers inspect all narrow-node content while preserving read-only controls", async () => {
  const raw = fixture();
  renderWithI18n(<NativeDiagram raw={raw} />);
  await screen.findByRole("button", { name: "Inspect node" });
  expect(flow.current).toMatchObject({ elementsSelectable: true, nodesFocusable: true, edgesFocusable: true, nodesDraggable: false, nodesConnectable: false });
  fireEvent.click(screen.getByRole("button", { name: "Inspect node" }));
  const node = readDiagram(raw).nodes[0]!;
  for (const [name, value] of [["Label", node.label], ["Fields", node.fields!.join("\n")], ["Methods", node.methods!.join("\n")]]) {
    const field = screen.getByRole("textbox", { name });
    expect(field).toHaveValue(value);
    expect(field).toHaveAttribute("readonly");
    expect(field).not.toBeDisabled();
  }
  expect(screen.queryByRole("button", { name: "Delete selected" })).not.toBeInTheDocument();
});
it("shows a selected read-only edge's complete label and relation", async () => {
  renderWithI18n(<NativeDiagram raw={fixture()} />);
  fireEvent.click(await screen.findByRole("button", { name: "Select edge with keyboard" }));
  expect(screen.getByRole("textbox", { name: "Label" })).toHaveValue("Full edge label\n第二行");
  expect(screen.getByRole("textbox", { name: "Label" })).toHaveAttribute("readonly");
  expect(screen.getByText(/Inheritance/)).toBeVisible();
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
});
it("keeps the existing author edit path writable", async () => {
  const onChange = vi.fn();
  renderWithI18n(<NativeDiagram raw={fixture()} onChange={onChange} />);
  fireEvent.click(await screen.findByRole("button", { name: "Inspect node" }));
  const label = screen.getByRole("textbox", { name: "Label" });
  expect(label).not.toHaveAttribute("readonly");
  fireEvent.change(label, { target: { value: "Updated" } });
  expect(readDiagram(onChange.mock.calls[0]![0]).nodes[0]!.label).toBe("Updated");
});

it("keeps every oversized draft node editable and announces the save limit", async () => {
  const model = readDiagram(fixture());
  const raw = JSON.stringify({ ...model, nodes: Array.from({ length: 1001 }, (_, i) => ({ ...model.nodes[0]!, id: `n${i}` })), edges: [] });
  const change = vi.fn();
  renderWithI18n(<NativeDiagram raw={raw} onChange={change} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("1,000");
  expect(flow.current?.nodes).toHaveLength(1001);
  fireEvent.click(screen.getByRole("button", { name: "Inspect node" }));
  expect(screen.getByRole("textbox", { name: "Label" })).not.toHaveAttribute("readonly");
  fireEvent.click(screen.getByRole("button", { name: "Delete selected" }));
  expect(readDiagram(change.mock.calls.at(-1)![0]).nodes).toHaveLength(1000);
});

it("loads export graphics only when the print image is requested", async () => {
  renderWithI18n(<NativeDiagram raw={fixture()} />);
  await screen.findByRole("button", { name: "Inspect node" });
  expect(printing.loaded).not.toHaveBeenCalled();
  expect((await printing.create!()).type).toBe("image/svg+xml");
  expect(printing.loaded).toHaveBeenCalledTimes(1);
});

it.each([true, false])("clears only the matching inspector on deselection (editable %s)", async (editable) => {
  const onChange = vi.fn();
  renderWithI18n(<NativeDiagram raw={fixture()} onChange={editable ? onChange : undefined} />);
  await screen.findByRole("button", { name: "Inspect node" });
  const { nodes, edges } = flow.current!;
  const node = { type: "select" as const, id: nodes[0]!.id, selected: true };
  const edge = { type: "select" as const, id: edges[0]!.id, selected: true };
  const label = () => screen.queryByRole("textbox", { name: "Label" });
  const remove = () => screen.queryByRole("button", { name: "Delete selected" });
  act(() => flow.current!.onNodesChange([node]));
  expect(label()).toBeVisible();
  expect(!!remove()).toBe(editable);
  act(() => flow.current!.onNodesChange([{ ...node, selected: false }]));
  expect(label()).toBeNull();
  expect(remove()).toBeNull();
  act(() => {
    flow.current!.onNodesChange([node]);
    flow.current!.onEdgesChange!([edge]);
    flow.current!.onNodesChange([{ ...node, selected: false }]);
  });
  expect(label()).toHaveDisplayValue(/Full edge label/);
  act(() => flow.current!.onEdgesChange!([{ ...edge, selected: false }]));
  expect(label()).toBeNull();
  expect(remove()).toBeNull();
  expect(onChange).not.toHaveBeenCalled();
});
