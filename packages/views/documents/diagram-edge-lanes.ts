import type { DiagramEdge } from "@multica/core/documents/diagram";

export interface EdgeLane {
  offset: number;
  preceding: number;
  index: number;
  count: number;
}

// Canvas handles are directional. In print both directions share a centre line.
export function edgeLanes(
  edges: readonly DiagramEdge[],
  spans: readonly number[],
  mode: "canvas" | "print",
): EdgeLane[] {
  const groups = new Map<string, number[]>();
  edges.forEach(({ source, target }, index) => {
    const key = JSON.stringify(mode === "print" && source > target
      ? [target, source]
      : [source, target]);
    const group = groups.get(key);
    if (group) group.push(index);
    else groups.set(key, [index]);
  });
  const lanes: EdgeLane[] = [];
  for (const group of groups.values()) {
    const total = group.reduce((sum, i) => sum + spans[i]!, 0);
    // Keep dense bundles within one canvas height. Spreading hundreds of
    // unlabelled arrows at full spacing can exceed the export image limit.
    const scale = Math.min(1, 420 / total);
    let preceding = 0;
    group.forEach((i, index) => {
      const span = spans[i]!;
      lanes[i] = {
        offset: (preceding + (span - total) / 2) * scale,
        preceding: preceding * scale,
        index,
        count: group.length,
      };
      preceding += span;
    });
  }
  return lanes;
}

// Choose the control point so the curve passes through the label at t = 1/2.
export function curveThrough(
  x1: number, y1: number, x2: number, y2: number, x: number, y: number,
) {
  const cx = 2 * x - (x1 + x2) / 2;
  const cy = 2 * y - (y1 + y2) / 2;
  return `M${x1},${y1} Q${cx},${cy} ${x2},${y2}`;
}
