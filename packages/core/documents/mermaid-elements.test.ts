// @vitest-environment node
import { expect, it } from "vitest";
import { countMermaidElements } from "./mermaid-elements";

it("does not turn unadapted families or changed parser models into zero elements", () => {
  for (const diagram of [null, { type: "future", db: {} }, { type: "er", db: { getEntities: () => [] } }]) {
    expect(countMermaidElements(diagram)).toMatchObject({ status: "unsupported", count: null, categories: null });
  }
});

it("counts explicit groups once when a referenced group also appears in vertices", () => {
  expect(countMermaidElements({ type: "flowchart-v2", db: {
    getVertices: () => new Map([["group", {}], ["A", {}], ["B", {}]]),
    getSubGraphs: () => [{ id: "group" }],
    getEdges: () => [{ start: "A", end: "B" }, { start: "A", end: "B" }],
  } })).toMatchObject({ status: "counted", count: 5, categories: { nodes: 2, containers: 1, edges: 2 } });
});
