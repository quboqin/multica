// @vitest-environment node
import { expect, it } from "vitest";
import { mermaidFamilyCases } from "./mermaid-element-cases";
import { analyzeMermaidSource } from "./mermaid-elements.mjs";

it.each(mermaidFamilyCases)("counts author objects in the locked %s model", async (_family, source, count, categories) => {
  expect(await analyzeMermaidSource(source)).toMatchObject({ status: "counted", count, categories });
}, 15000);

it.each([1000, 1001])("counts %i original packet fields across word boundaries", async (size) => {
  const source = "packet-beta\n" + Array.from({ length: size }, (_, i) => `${i * 48}-${i * 48 + 47}: "same"`).join("\n");
  expect(await analyzeMermaidSource(source)).toMatchObject({ status: "counted", count: size, categories: { dataItems: size } });
}, 15000);

it.each([1000, 1001])("counts %i distinct pie slices even when values match", async (size) => {
  const source = "pie\n" + Array.from({ length: size }, (_, i) => `"slice${i}": 1`).join("\n");
  expect(await analyzeMermaidSource(source)).toMatchObject({ status: "counted", count: size, categories: { dataItems: size } });
}, 15000);

it("returns invalid for the official AST parser's syntax errors without diagnostics", async () => {
  const result = await analyzeMermaidSource('packet-beta\nPRIVATE_SECRET broken syntax');
  expect(result).toMatchObject({ status: "invalid", count: null });
  expect(JSON.stringify(result)).not.toContain("PRIVATE_SECRET");
});

it.each([
  ['flowchart-elk TB\nA --> B', 'flowchart-elk'],
  ['---\nconfig:\n  state:\n    defaultRenderer: dagre-d3\n---\nstateDiagram\nA --> B', 'stateDiagram'],
])("accepts renderer-specific semantic model IDs: %s", async (source, kind) => {
  expect(await analyzeMermaidSource(source)).toMatchObject({ kind, status: "counted", count: 3, categories: { nodes: 2, edges: 1 } });
}, 15000);
