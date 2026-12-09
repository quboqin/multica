// @vitest-environment node
import { expect, it } from "vitest";
import { countMermaidElements } from "./mermaid-elements";

it("does not turn unadapted families or changed parser models into zero elements", () => {
  for (const diagram of [null, { type: "future", db: {} }, { type: "er", db: { getEntities: () => [] } }, { type: "pie", db: { getSections: () => ({}) } }, { type: "packet", db: { getPacket: () => [] } }]) {
    expect(countMermaidElements(diagram)).toMatchObject({ status: "unsupported", count: null, categories: null });
  }
});

it("rejects cyclic trees instead of producing a count or looping", () => {
  const root: { children: unknown[] } = { children: [] };
  root.children.push(root);
  expect(countMermaidElements({ type: "mindmap", db: { getMindmap: () => root } })).toMatchObject({ status: "unsupported", count: null });
});

it("deduplicates Venn region identity without deduplicating independent text", () => {
  expect(countMermaidElements({ type: "venn", db: {
    getSubsetData: () => [{ sets: ["B", "A"] }, { sets: ["A", "B"] }, { sets: ["A"] }],
    getTextData: () => [{ text: "same" }, { text: "same" }],
  } })).toMatchObject({ status: "counted", count: 4, categories: { dataItems: 2, notes: 2 } });
});

it("counts explicit groups once when a referenced group also appears in vertices", () => {
  expect(countMermaidElements({ type: "flowchart-v2", db: {
    getVertices: () => new Map([["group", {}], ["A", {}], ["B", {}]]),
    getSubGraphs: () => [{ id: "group" }],
    getEdges: () => [{ start: "A", end: "B" }, { start: "A", end: "B" }],
  } })).toMatchObject({ status: "counted", count: 5, categories: { nodes: 2, containers: 1, edges: 2 } });
});
