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

it.each(["move", "resize"])("writes one %s from a single source tree and keeps all other bytes", (gesture) => {
  const source = (x: number, y: number, width: number, height: number) =>
    JSON.stringify({
      schemaVersion: 1, id: "graph", kind: "uml",
      nodes: ["a", "b"].map((id, index) => ({
        id, type: "class", label: "账户", height: index ? height : 80,
        position: { y: index ? y : 30, future: "large", x: index ? x : 10 },
        width: index ? width : 120, extra: { width: "large" },
      })),
      edges: [{ id: "link", source: "b", target: "a", label: "→", relation: "inheritance" }],
    }, null, 2).replaceAll('"large"', "900719925474099312345").replaceAll("\n", "\r\n");
  const raw = source(200, 30, 180, 90);
  const size = gesture === "resize" ? { width: 224, height: 117 } : {};
  vi.mocked(parseTree).mockClear();
  vi.mocked(modify).mockClear();
  const next = updateDiagramNode(raw, "b", { position: { x: -12.25, y: 6.5 }, ...size });
  expect(next).toBe(source(-12.25, 6.5, size.width ?? 180, size.height ?? 90));
  expect([vi.mocked(parseTree).mock.calls.length, vi.mocked(modify).mock.calls.length]).toEqual([1, 0]);
});

it("validates node updates before and after rewriting geometry alongside optional fields", () => {
  const raw = addDiagramNode(createDiagram("uml"), "class", "Before").replace(',"fields":[]', "");
  const id = readDiagram(raw).nodes[0]!.id;
  const position = { x: 17, y: -21 };
  const changed = updateDiagramNode(raw, id, { label: "After", position, fields: ["+value"], height: 70 });
  expect(readDiagram(changed).nodes[0]).toMatchObject({ label: "After", position, fields: ["+value"], height: 70 });
  expect(() => updateDiagramNode(raw, "missing", { position })).toThrow("Unknown diagram node");
  expect(() => updateDiagramNode(raw, id, { position, width: 0 })).toThrow();
  expect(() => updateDiagramNode(raw, id, { position: { x: NaN, y: 1 } })).toThrow();
  expect(() => updateDiagramNode(raw.replace('"width":180', '"width":0'), id, { position, width: 100 })).toThrow();
});

it.each(["fields", "methods"] as const)("preserves untouched %s source bytes when editing one entry", (field) => {
  const raw = addDiagramNode(createDiagram("uml"), "class", "Account").replace(
    `"${field}":[]`,
    `"${field}":[\n  "\\u0061\\r\\nb", "", "tail",  "x\\u002fy"\n]`,
  );
  const node = readDiagram(raw).nodes[0]!;
  expect(node[field]).toEqual(["a\r\nb", "", "tail", "x/y"]);
  const next = updateDiagramNode(raw, node.id, { [field]: ["a\r\nb", "", "tail新", "x/y"] });
  expect(next).toBe(raw.replace('"tail"', '"tail新"'));
});

it("keeps surrounding member escapes when inserting or removing array entries", () => {
  const raw = addDiagramNode(createDiagram("uml"), "class", "Account").replace(
    '"methods":[]',
    '"methods":["\\u0061","b","\\u0063"]',
  );
  const id = readDiagram(raw).nodes[0]!.id;
  for (const methods of [
    [], ["a"], ["c"], ["a", "c"], ["x", "y"],
    ["", "a", "b", "c"], ["a", "b", "c", ""], ["a", "x", "y", "c"],
  ]) {
    const next = updateDiagramNode(raw, id, { methods });
    expect(readDiagram(next).nodes[0]!.methods).toEqual(methods);
    if (methods.includes("a")) expect(next).toContain('"\\u0061"');
    if (methods.includes("c")) expect(next).toContain('"\\u0063"');
  }
});
