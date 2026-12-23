import { memo, useState, type ComponentType, type ReactNode } from "react";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import {
  addDiagramEdge, addDiagramNode, createDiagram, readDiagram,
  updateDiagramEdge, updateDiagramNode,
} from "@multica/core/documents/diagram";
import { renderWithI18n } from "../test/i18n";
import { NativeDiagram } from "./native-diagram";

type TestNode = { id: string; data: unknown; selected?: boolean };
interface FlowProps {
  nodes: TestNode[];
  nodeTypes: { diagram: ComponentType<TestNode> };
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
type ResizeEnd = (event: unknown, size: { x: number; y: number; width: number; height: number }) => void;
const connectionHandle = vi.hoisted(() => vi.fn());
const renderHandle = vi.hoisted(() => vi.fn<(resize: ResizeEnd) => void>());
// Model React Flow's memoized node wrapper for the first node, including
// the click callback and the real resize context consumed by its shape.
const FirstNode = memo(function FirstNode({ Shape, node, onClick }: {
  Shape: FlowProps["nodeTypes"]["diagram"];
  node: TestNode;
  onClick: FlowProps["onNodeClick"];
}) {
  return <>
    <button onClick={() => onClick({}, node)}>Inspect node</button>
    <Shape id={node.id} data={node.data} selected={node.selected} />
  </>;
});
vi.mock("@xyflow/react", () => ({
  ReactFlowProvider: ({ children }: { children: ReactNode }) => children,
  ReactFlow: (props: FlowProps) => {
    flow.current = props;
    return <>
      {props.nodes[0] && <FirstNode Shape={props.nodeTypes.diagram} node={props.nodes[0]} onClick={props.onNodeClick} />}
      <button onClick={() => props.onEdgesChange?.([{ type: "select", id: props.edges[0]!.id, selected: true }])}>Select edge with keyboard</button>
    </>;
  },
  useReactFlow: () => ({ fitView: vi.fn(), zoomIn: vi.fn(), zoomOut: vi.fn() }),
  MarkerType: { ArrowClosed: "arrowclosed" },
  Position: { Left: "left", Right: "right" },
  applyNodeChanges: (_changes: unknown, nodes: unknown) => nodes,
  Handle: () => {
    connectionHandle();
    return null;
  },
  NodeResizer: ({ onResizeEnd }: { onResizeEnd: ResizeEnd }) => {
    renderHandle(onResizeEnd);
    return null;
  },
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

it("edits multiline node and edge labels without normalizing stored line endings", async () => {
  const original = fixture().replaceAll("\\n", "\\r\\n");
  const onChange = vi.fn();
  renderWithI18n(<NativeDiagram raw={original} onChange={onChange} />);
  fireEvent.click(await screen.findByRole("button", { name: "Inspect node" }));
  const label = () => screen.getByRole("textbox", { name: "Label" });
  expect(label()).toHaveValue("完整标签 Full multiline class label\nsecond line");
  fireEvent.change(label(), { target: { value: "完整标签 Full multiline class label\nsecond line新" } });
  expect(onChange).toHaveBeenLastCalledWith(original.replace("second line", "second line新"));
  fireEvent.click(screen.getByRole("button", { name: "Select edge with keyboard" }));
  expect(label()).toHaveValue("Full edge label\n第二行");
  fireEvent.change(label(), { target: { value: "Full edge label\n第二行新" } });
  expect(onChange).toHaveBeenLastCalledWith(original.replace("第二行", "第二行新"));
});

it("keeps mixed line endings on either side of a removed or inserted line", async () => {
  const raw = fixture().replace("Full edge label\\n第二行", "甲\\r\\n乙\\n丙\\r\\n丁");
  const onChange = vi.fn();
  renderWithI18n(<NativeDiagram raw={raw} onChange={onChange} />);
  fireEvent.click(await screen.findByRole("button", { name: "Select edge with keyboard" }));
  const label = screen.getByRole("textbox", { name: "Label" });
  fireEvent.change(label, { target: { value: "甲\n乙丙\n丁", selectionEnd: 3 } });
  expect(readDiagram(onChange.mock.calls[0]![0]).edges[0]!.label).toBe("甲\r\n乙丙\r\n丁");
  fireEvent.change(label, { target: { value: "甲\n新\n乙\n丙\n丁", selectionEnd: 4 } });
  expect(readDiagram(onChange.mock.calls[1]![0]).edges[0]!.label).toBe("甲\r\n新\n乙\n丙\r\n丁");
});

it("keeps focus when deleting the last line break and reverts to single-line editing on blur", async () => {
  function Editor() {
    const [raw, setRaw] = useState(fixture);
    return <NativeDiagram raw={raw} onChange={setRaw} />;
  }
  renderWithI18n(<Editor />);
  fireEvent.click(await screen.findByRole("button", { name: "Inspect node" }));
  const label = screen.getByRole("textbox", { name: "Label" });
  act(() => label.focus());
  fireEvent.change(label, { target: { value: "Joined" } });
  expect(label).toHaveFocus();
  fireEvent.change(label, { target: { value: "Joined新" } });
  act(() => label.blur());
  const single = screen.getByRole("textbox", { name: "Label" });
  expect(single.tagName).toBe("INPUT");
  expect(single).toHaveValue("Joined新");
});

it("keeps the blank line when deleting text between a lone CR and LF", async () => {
  const raw = fixture().replace("Full edge label\\n第二行", "甲\\r乙\\n丙");
  const onChange = vi.fn();
  renderWithI18n(<NativeDiagram raw={raw} onChange={onChange} />);
  fireEvent.click(await screen.findByRole("button", { name: "Select edge with keyboard" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Label" }), {
    target: { value: "甲\n\n丙", selectionEnd: 2 },
  });
  expect(readDiagram(onChange.mock.calls[0]![0]).edges[0]!.label.replace(/\r\n?/g, "\n")).toBe("甲\n\n丙");
});

it("keeps internal line breaks and empty UML members when appending to either list", async () => {
  const raw = fixture();
  const node = readDiagram(raw).nodes[0]!;
  const fields = ["id\r\n  主键", "", "name", ""];
  const methods = ["open()\n  初始化", "", "close()\r  关闭"];
  const original = updateDiagramNode(raw, node.id, { fields, methods });
  const onChange = vi.fn();
  renderWithI18n(<NativeDiagram raw={original} onChange={onChange} />);
  fireEvent.click(await screen.findByRole("button", { name: "Inspect node" }));
  for (const name of ["Fields", "Methods"]) {
    const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name });
    fireEvent.change(input, { target: { value: input.value + "新" } });
  }
  expect(readDiagram(onChange.mock.calls[0]![0]).nodes[0]).toMatchObject({
    fields: ["id\r\n  主键", "", "name", "新"],
    methods,
  });
  expect(readDiagram(onChange.mock.calls[1]![0]).nodes[0]!.methods).toEqual([
    "open()\n  初始化", "", "close()\r  关闭新",
  ]);
});

it.each([true, false])("keeps unrelated React Flow connections stable when selection changes (editable %s)", async editable => {
  const raw = fixture();
  const id = readDiagram(raw).nodes[0]!.id;
  const source = addDiagramEdge(raw, id, id, "implementation");
  const onChange = vi.fn();
  renderWithI18n(<NativeDiagram raw={source} onChange={editable ? onChange : undefined} />);
  await screen.findByRole("button", { name: "Inspect node" });
  const initial = flow.current!.edges;
  const select = (index: number) => {
    const id = initial[index]!.id;
    act(() => flow.current!.onEdgesChange!([{ type: "select", id, selected: true }]));
    expect(flow.current!.edges[index]).toMatchObject({ id, selected: true });
    expect(flow.current!.edges[1 - index]).toBe(initial[1 - index]);
  };
  select(0);
  select(1);
  fireEvent.click(screen.getByRole("button", { name: "Inspect node" }));
  expect(flow.current!.edges).toBe(initial);
  expect(onChange).not.toHaveBeenCalled();
});

it.each([true, false])("does not render the node resizer when selecting an edge (editable %s)", async editable => {
  const raw = fixture();
  const onChange = vi.fn();
  renderWithI18n(<NativeDiagram raw={raw} onChange={editable ? onChange : undefined} />);
  const edge = await screen.findByRole("button", { name: "Select edge with keyboard" });
  renderHandle.mockClear();
  fireEvent.click(edge);
  expect(screen.getByRole("textbox", { name: "Label" })).toHaveValue("Full edge label\n第二行");
  expect(renderHandle).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Inspect node" }));
  expect(renderHandle).toHaveBeenCalled();
  expect(onChange).not.toHaveBeenCalled();
});

it("resizes only the current editable source after the model and writer change", async () => {
  const original = fixture();
  const id = readDiagram(original).nodes[0]!.id;
  const updated = updateDiagramNode(original, id, { label: "Updated" });
  const first = vi.fn(), next = vi.fn();
  const view = renderWithI18n(<NativeDiagram raw={original} onChange={first} />);
  await screen.findByRole("button", { name: "Inspect node" });
  const resize = () => renderHandle.mock.lastCall![0](null, { x: 40, y: 25, width: 185, height: 96 });
  const expected = updateDiagramNode(updated, id, {
    position: { x: 40, y: 25 }, width: 185, height: 96,
  });
  view.rerender(<NativeDiagram raw={updated} onChange={first} />);
  act(resize);
  expect(first).toHaveBeenCalledWith(expected);
  view.rerender(<NativeDiagram raw={updated} onChange={next} />);
  act(resize);
  expect(first).toHaveBeenCalledTimes(1);
  expect(next).toHaveBeenCalledWith(expected);
  view.rerender(<NativeDiagram raw={updated} />);
  act(resize);
  expect(next).toHaveBeenCalledTimes(1);
});

it("redraws the current class text and handles only when their display inputs change", async () => {
  const raw = addDiagramNode(fixture(), "class", "Other");
  const [first, second] = readDiagram(raw).nodes;
  const onChange = vi.fn();
  const view = renderWithI18n(<NativeDiagram raw={raw} onChange={onChange} />);
  await screen.findByRole("button", { name: "Inspect node" });
  connectionHandle.mockClear();
  const moved = updateDiagramNode(raw, second!.id, { position: { x: 900, y: 50 } });
  view.rerender(<NativeDiagram raw={moved} onChange={onChange} />);
  expect(connectionHandle).not.toHaveBeenCalled();
  act(() => renderHandle.mock.lastCall![0](null, { x: 10, y: 20, width: 190, height: 90 }));
  expect(onChange).toHaveBeenCalledWith(updateDiagramNode(moved, first!.id, {
    position: { x: 10, y: 20 }, width: 190, height: 90,
  }));
  const renamed = updateDiagramNode(moved, first!.id, { label: "Updated class" });
  view.rerender(<NativeDiagram raw={renamed} onChange={onChange} />);
  expect(screen.getByText("Updated class")).toBeVisible();
  const fields = updateDiagramNode(renamed, first!.id, { fields: ["new field"] });
  view.rerender(<NativeDiagram raw={fields} onChange={onChange} />);
  expect(screen.getByText("new field")).toBeVisible();
  const methods = updateDiagramNode(fields, first!.id, { methods: ["new method()"] });
  view.rerender(<NativeDiagram raw={methods} onChange={onChange} />);
  expect(screen.getByText("new method()")).toBeVisible();
  connectionHandle.mockClear();
  view.rerender(<NativeDiagram raw={methods} />);
  expect(connectionHandle).toHaveBeenCalled();
});
