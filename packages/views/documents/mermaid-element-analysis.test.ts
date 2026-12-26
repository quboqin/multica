import { afterEach, expect, it } from "vitest";
import mermaid from "mermaid";
import { analyzeMermaidDiagram } from "./mermaid-element-analysis";

afterEach(() => mermaid.mermaidAPI.globalReset());

it("uses the same counter with the browser parser's legacy state model", async () => {
  mermaid.initialize({ startOnLoad: false, securityLevel: "strict", state: { defaultRenderer: "dagre-d3" } });
  const diagram = await mermaid.mermaidAPI.getDiagramFromText("stateDiagram\nA --> B\nnote left of B: hello");
  expect(diagram.type).toBe("state");
  expect(await analyzeMermaidDiagram(diagram)).toMatchObject({ status: "counted", count: 4, categories: { nodes: 2, edges: 1, notes: 1 } });
});

it("takes packet identity from preprocessed Diagram.text in the browser path", async () => {
  mermaid.initialize({ startOnLoad: false, securityLevel: "strict", packet: { bitsPerRow: 16 } });
  const diagram = await mermaid.mermaidAPI.getDiagramFromText('---\ntitle: Packet\n---\npacket-beta\n0-63: "one"');
  expect(diagram.text).not.toContain("---");
  expect(await analyzeMermaidDiagram(diagram)).toMatchObject({ status: "counted", count: 1, categories: { dataItems: 1 } });
});
