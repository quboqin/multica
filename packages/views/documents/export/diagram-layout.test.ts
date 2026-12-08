// @vitest-environment node
import { describe, expect, it } from "vitest";
import { layoutDiagram, wrapDiagramText } from "./diagram-layout";
import { sheetPrintBands } from "./sheet-format";
import type { Diagram } from "@multica/core/documents/diagram";

const measure = (text: string) => [...text].length * 14;
describe("document reading layouts", () => {
  it("wraps whole graphemes and preserves all text, whitespace and blank lines", () => {
    const text = "中文 WIDE e\u0301 👩‍👩‍👧‍👦\n\nFinish";
    const lines = wrapDiagramText(text, 80, 14, measure);
    expect(lines.join("")).toBe(text.replaceAll("\n", ""));
    expect(lines.some((line) => line.includes("e\u0301"))).toBe(true);
    expect(lines.some((line) => line.includes("👩‍👩‍👧‍👦"))).toBe(true);
    expect(lines).toContain("");
  });
  it("grows narrow nodes in the reading projection, keeps later gaps and contains long labels", () => {
    const raw: Diagram = {
      schemaVersion: 1,
      id: "d",
      kind: "flowchart",
      nodes: [
        {
          id: "a",
          type: "decision",
          label: "中文 long decision ".repeat(5),
          position: { x: -30, y: -20 },
          width: 20,
          height: 20,
        },
        {
          id: "b",
          type: "rounded",
          label: "Next",
          position: { x: 120, y: 100 },
          width: 100,
          height: 50,
        },
      ],
      edges: [
        {
          id: "e",
          source: "a",
          target: "b",
          label: "long relation ".repeat(12),
          relation: "arrow",
        },
      ],
    };
    const original = JSON.stringify(raw);
    const layout = layoutDiagram(raw, measure);
    expect(JSON.stringify(raw)).toBe(original);
    const [a, b] = layout.nodes;
    expect(a!.lines.join("")).toBe(raw.nodes[0]!.label);
    expect(b!.position.x - (a!.position.x + a!.width)).toBe(130);
    expect(b!.position.y - (a!.position.y + a!.height)).toBe(100);
    const edge = layout.edges[0]!;
    expect(edge.lines.join("")).toBe(raw.edges[0]!.label);
    expect(edge.label.x).toBeGreaterThanOrEqual(layout.minX);
    expect(edge.label.y).toBeGreaterThanOrEqual(layout.minY);
    expect(edge.label.x + edge.label.width).toBeLessThan(
      layout.minX + layout.width,
    );
    expect(edge.label.y + edge.label.height).toBeLessThan(
      layout.minY + layout.height,
    );
  });
  it("keeps every column once at readable width, including a single oversized column", () => {
    const widths = [50000, ...Array(100).fill(1860)];
    const bands = sheetPrintBands(widths);
    expect(
      bands.flatMap((band) =>
        Array.from({ length: band.end - band.start }, (_, i) => i + band.start),
      ),
    ).toEqual(widths.map((_, i) => i));
    for (const band of bands) {
      expect(
        band.widths.reduce((sum, width) => sum + width, 480),
      ).toBeLessThanOrEqual(9000);
      expect(Math.min(...band.widths)).toBeGreaterThanOrEqual(900);
    }
    expect(sheetPrintBands([1200, 3300])).toEqual([
      { start: 0, end: 2, widths: [1200, 3300], split: false },
    ]);
  });
});
