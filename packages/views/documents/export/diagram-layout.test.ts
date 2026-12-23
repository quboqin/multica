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

it.each(["horizontal", "vertical"] as const)("retains separate %s routes for parallel, reverse and loop relationships", (axis) => {
  const raw: Diagram = {
    schemaVersion: 1, id: "d", kind: "uml",
    nodes: ["a", "b"].map((id, index) => ({
      id, type: "class", label: id, width: 150, height: 120,
      position: { x: axis === "horizontal" ? index * 500 : 0, y: axis === "vertical" ? index * 500 : 0 },
    })),
    edges: ["a", "a", "b", "a", "a"].map((source, i) => ({
      id: String(i), source, target: i < 2 ? "b" : "a",
      relation: i === 1 ? "implementation" : "inheritance",
      label: i < 2 ? "相同\nLabel" : i === 2 ? "" : "Retry",
    })),
  };
  const copy = structuredClone(raw);
  const layout = layoutDiagram(raw, measure);
  expect(raw).toEqual(copy);
  expect(layout.edges.map(edge => edge.id)).toEqual(["0", "1", "2", "3", "4"]);
  expect(new Set(layout.edges.map(edge => edge.path)).size).toBe(5);
  expect(new Set(layout.edges.map(edge => JSON.stringify(edge.anchor))).size).toBe(5);
  for (const edge of layout.edges) {
    expect(edge.anchor.x).toBeGreaterThan(layout.minX);
    expect(edge.anchor.x).toBeLessThan(layout.minX + layout.width);
    expect(edge.anchor.y).toBeGreaterThan(layout.minY);
    expect(edge.anchor.y).toBeLessThan(layout.minY + layout.height);
  }
});

describe("edge label clearance in print", () => {
  function labelWithObstacles(boxes: [number, number][]) {
    const node = (id: string, x: number, y: number, height: number) => ({
      id, type: "class" as const, label: id, width: 128, position: { x, y }, height,
    });
    const diagram: Diagram = {
      schemaVersion: 1, id: "d", kind: "uml",
      nodes: [
        node("a", 0, 0, 96), node("b", 480, 0, 96),
        ...boxes.map(([y, height], i) => node(String(i), 240, y, height)),
      ],
      edges: [{ id: "e", source: "a", target: "b", label: "X", relation: "association" }],
    };
    return layoutDiagram(diagram, measure).edges[0]!;
  }

  it("clears all simultaneous collisions before checking the next row", () => {
    const boxes: [number, number][] = [[-1.5, 100], [-3.75, 60], [-3.75, 80]];
    for (const order of [boxes, [...boxes].reverse()]) {
      const edge = labelWithObstacles(order);
      expect(edge.moved).toBe(true);
      expect(edge.label.y).toBe(-3.75 - 25 - 8);
    }
  });

  it("checks a tall box reached only after moving up and preserves exact four unit gaps", () => {
    // The initial label spans y=17..42. A bottom edge at 13 just clears it.
    expect(labelWithObstacles([[-87, 100]])).toMatchObject({ moved: false, label: { y: 17 } });
    const edge = labelWithObstacles([[-3.75, 80], [-164.125, 125], [-301.125, 100]]);
    expect(edge.label.y).toBe(-197.125);
  });
});
