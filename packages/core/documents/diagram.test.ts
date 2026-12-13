// @vitest-environment node
import { modify, parseTree } from "jsonc-parser";
import { describe, expect, it, vi } from "vitest";
import {
  addDiagramEdge,
  addDiagramNode,
  createDiagram,
  duplicateDiagram,
  readDiagram,
  removeDiagramElements,
  updateDiagramEdge,
  updateDiagramNode,
} from "./diagram";

vi.mock("jsonc-parser", { spy: true });

function example() {
  let raw = addDiagramNode(createDiagram("flowchart"), "rectangle", "开始");
  raw = addDiagramNode(raw, "decision", "通过？");
  const [a, b] = readDiagram(raw).nodes;
  return addDiagramEdge(raw, a!.id, b!.id, "arrow");
}
describe("native diagram source", () => {
  it("round trips labels, positions, dimensions and labelled edges without losing unknown numeric bytes", () => {
    let raw = example().replace(
      '"schemaVersion":1',
      '"future":900719925474099312345,"schemaVersion":1',
    );
    raw = raw.replace('"x":0', '"future":900719925474099312345,"x":0');
    const before = readDiagram(raw);
    raw = updateDiagramNode(raw, before.nodes[0]!.id, {
      label: "开始执行",
      position: { x: 42, y: 63 },
      width: 250,
      height: 120,
    });
    raw = updateDiagramEdge(raw, before.edges[0]!.id, { label: "是" });
    expect(raw.match(/900719925474099312345/g)).toHaveLength(2);
    expect(readDiagram(raw).nodes[0]).toMatchObject({
      id: before.nodes[0]!.id,
      label: "开始执行",
      position: { x: 42, y: 63 },
      width: 250,
      height: 120,
    });
    expect(readDiagram(raw).edges[0]!.label).toBe("是");
  });
  it("copies all identities and rewires endpoints, while removing nodes removes only incident edges", () => {
    const raw = example(),
      original = readDiagram(raw),
      copy = readDiagram(duplicateDiagram(raw));
    expect(copy.id).not.toBe(original.id);
    expect(copy.nodes.map((n) => n.id)).not.toEqual(
      original.nodes.map((n) => n.id),
    );
    expect(copy.edges[0]).toMatchObject({
      source: copy.nodes[0]!.id,
      target: copy.nodes[1]!.id,
    });
    const removed = readDiagram(
      removeDiagramElements(raw, [original.nodes[0]!.id], []),
    );
    expect(removed.nodes).toEqual([original.nodes[1]]);
    expect(removed.edges).toEqual([]);
  });
  it("retains UML fields, methods and the three relation types", () => {
    let raw = addDiagramNode(
      addDiagramNode(createDiagram("uml"), "class", "User"),
      "class",
      "Actor",
    );
    const [a, b] = readDiagram(raw).nodes;
    raw = updateDiagramNode(raw, a!.id, {
      fields: ["+ name: string"],
      methods: ["+ run(): void"],
    });
    for (const relation of [
      "association",
      "inheritance",
      "implementation",
    ] as const)
      raw = addDiagramEdge(raw, a!.id, b!.id, relation);
    expect(readDiagram(raw).nodes[0]).toMatchObject({
      fields: ["+ name: string"],
      methods: ["+ run(): void"],
    });
    expect(readDiagram(raw).edges.map((e) => e.relation)).toEqual([
      "association",
      "inheritance",
      "implementation",
    ]);
  });
  it("rejects unknown types, duplicate identities and dangling endpoints without modifying the caller's source", () => {
    const raw = example(),
      model = readDiagram(raw);
    expect(() => readDiagram(raw.replace('"rectangle"', '"future"'))).toThrow();
    expect(() =>
      readDiagram(
        JSON.stringify({ ...model, nodes: [model.nodes[0], model.nodes[0]] }),
      ),
    ).toThrow();
    expect(() =>
      addDiagramEdge(raw, "missing", model.nodes[0]!.id, "arrow"),
    ).toThrow();
    expect(() =>
      updateDiagramNode(raw, model.nodes[0]!.id, { width: -1 }),
    ).toThrow();
    expect(readDiagram(raw)).toEqual(model);
  });
});

it.each(["flowchart", "uml"])("rewrites only the %s identity spans in a single source tree", (kind) => {
  function source(id: string, nodes: string[], edges: string[]) {
    return JSON.stringify({
      schemaVersion: 1, kind, id, future: { id: "a", version: "large" },
      edges: edges.map((edge, i) => ({
        id: edge, target: nodes[i === 0 ? 0 : 1], source: nodes[0],
        label: "a", relation: kind === "uml" ? "association" : "arrow",
        future: { source: "a", target: "b" },
      })),
      nodes: nodes.map((node) => ({
        id: node, type: kind === "uml" ? "class" : "rectangle",
        label: "中文 $&", position: { x: 0, y: 1 }, width: 80, height: 60,
      })),
    }, null, 2).replace('"large"', "900719925474099312345").replaceAll("\n", kind === "uml" ? "\r\n" : "\n");
  }
  const raw = source("original", ["a", "b"], ["a", "e", "f"]);
  vi.mocked(parseTree).mockClear();
  vi.mocked(modify).mockClear();
  const copied = duplicateDiagram(raw, 'new"copy');
  const model = readDiagram(copied);
  const nodes = model.nodes.map((node) => node.id);
  const edges = model.edges.map((edge) => edge.id);
  expect(new Set([...nodes, ...edges, "a", "b", "e", "f"]).size).toBe(9);
  expect(copied).toEqual(source('new"copy', nodes, edges));
  expect([vi.mocked(parseTree).mock.calls.length, vi.mocked(modify).mock.calls.length]).toEqual([1, 0]);
});

it("validates both the original graph and the new identity", () => {
  const raw = example();
  expect(() => duplicateDiagram(raw.replace(/"target":"[^"]+"/, '"target":"missing"'))).toThrow("endpoint");
  expect(() => duplicateDiagram(raw, "")).toThrow();
});

it.each([0, 2])("deletes the final node and incident final edges without changing retained source (indent %i)", (indent) => {
  const diagram = readDiagram(example());
  const hub = { ...diagram.nodes[1]!, id: "hub" };
  const edges = [diagram.edges[0]!, ...["hub", diagram.nodes[1]!.id, diagram.nodes[0]!.id].map((id, i) => ({
    ...diagram.edges[0]!, id: String(i), source: id, target: "hub",
  }))];
  const serialize = (model: typeof diagram) => JSON.stringify(model, null, indent)
    .replaceAll('"label"', '"future":900719925474099312345,"label"').replaceAll("\n", "\r\n");
  const raw = serialize({ ...diagram, nodes: [...diagram.nodes, hub], edges });
  vi.mocked(parseTree).mockClear();
  vi.mocked(modify).mockClear();
  expect(removeDiagramElements(raw, ["hub"], [])).toBe(serialize(diagram));
  expect([vi.mocked(parseTree).mock.calls.length, vi.mocked(modify).mock.calls.length]).toEqual([1, 0]);
  expect(removeDiagramElements(raw, [], ["2"])).toBe(serialize({ ...diagram, nodes: [...diagram.nodes, hub], edges: edges.slice(0, -1) }));
  expect(removeDiagramElements(raw, [diagram.nodes[0]!.id, "hub"], [])).toBe(serialize({ ...diagram, nodes: [diagram.nodes[1]!], edges: [] }));
  expect(removeDiagramElements(raw, ["missing"], [])).toBe(raw);
});

it("keeps unrelated routes in order when pruning a hub and a separate edge", () => {
  const original = readDiagram(example());
  const nodes = ["a", "hub", "b", "c"].map(id => ({ ...original.nodes[0]!, id }));
  const edges = ["a:b", "b:hub", "a:c", "c:c", "hub:c", "b:a"].map(id => {
    const [source, target] = id.split(":");
    return { ...original.edges[0], id, source, target };
  });
  const raw = JSON.stringify({ ...original, nodes, edges });
  expect(removeDiagramElements(raw, ["hub"], ["a:c"])).toBe(JSON.stringify({
    ...original, nodes: [nodes[0], nodes[2], nodes[3]], edges: [edges[0], edges[3], edges[5]],
  }));
  expect(removeDiagramElements(raw, nodes.map(node => node.id), [])).toBe(
    JSON.stringify({ ...original, nodes: [], edges: [] }),
  );
});
