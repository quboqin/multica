import type { Diagram, DiagramNode } from "@multica/core/documents/diagram";
import { curveThrough, edgeLanes } from "../diagram-edge-lanes";

export type TextMeasure = (text: string, fontSize: number) => number;
type Box = { x: number; y: number; width: number; height: number };
const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const words = new Intl.Segmenter(undefined, { granularity: "word" });

export function wrapDiagramText(
  text: string,
  width: number,
  fontSize: number,
  measure: TextMeasure,
): string[] {
  return text.split(/\r\n?|\n/).flatMap((line) => {
    const lines: string[] = [];
    let current = "";
    for (const { segment } of words.segment(line)) {
      if (measure(segment, fontSize) <= width) {
        if (current && measure(current + segment, fontSize) > width) {
          lines.push(current);
          current = "";
        }
        current += segment;
      } else {
        for (const { segment: grapheme } of segmenter.segment(segment)) {
          if (current && measure(current + grapheme, fontSize) > width) {
            lines.push(current);
            current = "";
          }
          current += grapheme;
        }
      }
    }
    lines.push(current);
    return lines;
  });
}

const clearance = 4;

function bottom(box: Box) {
  return box.y + box.height;
}

function insertByBottom(occupied: Box[], box: Box) {
  let low = 0;
  let high = occupied.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (bottom(occupied[mid]!) < bottom(box)) low = mid + 1;
    else high = mid;
  }
  occupied.splice(low, 0, box);
}

// Sweep from the lowest bottom edge upwards. After moving above the
// highest collision, every box already examined is either below the label
// or horizontally disjoint. Only newly reachable boxes need a check.
function placeLabel(occupied: Box[], label: Box) {
  let index = occupied.length - 1;
  let moved = false;
  while (index >= 0) {
    let top = Infinity;
    while (index >= 0 && label.y < bottom(occupied[index]!) + clearance) {
      const box = occupied[index--]!;
      if (
        label.x < box.x + box.width + clearance &&
        label.x + label.width + clearance > box.x &&
        label.y + label.height + clearance > box.y
      ) {
        top = Math.min(top, box.y);
      }
    }
    if (top === Infinity) break;
    label.y = top - label.height - 8;
    moved = true;
  }
  insertByBottom(occupied, label);
  return moved;
}

function boundaryScale(node: DiagramNode, dx: number, dy: number) {
  return node.type === "decision"
    ? 1 / (Math.abs(dx) / (node.width / 2) + Math.abs(dy) / (node.height / 2) || 1)
    : Math.min(
        node.width / 2 / (Math.abs(dx) || 1),
        node.height / 2 / (Math.abs(dy) || 1),
      );
}

export function layoutDiagram(diagram: Diagram, measure: TextMeasure) {
  const nodes = diagram.nodes.map((node) => {
    const sourceLines = [
      node.label,
      ...(node.fields ?? []),
      ...(node.methods ?? []),
    ];
    const desiredTextWidth = Math.min(
      220,
      Math.max(
        80,
        ...sourceLines.flatMap((text) =>
          text.split(/\r\n?|\n/).map((line) => measure(line, 14)),
        ),
      ),
    );
    const width = Math.max(
      node.width,
      (desiredTextWidth + 20) * (node.type === "decision" ? 2 : 1),
    );
    const textWidth = (node.type === "decision" ? width / 2 : width) - 20;
    const lines = sourceLines.flatMap((text) =>
      wrapDiagramText(text, textWidth, 14, measure),
    );
    const textHeight = lines.length * 18;
    const height = Math.max(
      node.height,
      (textHeight + 20) * (node.type === "decision" ? 2 : 1),
    );
    return {
      ...node,
      position: { ...node.position },
      width,
      height,
      lines,
      textHeight,
    };
  });
  // Expand only the reading projection. Nodes beyond a grown box retain their
  // original gap, and parallel boxes sharing an edge contribute growth once.
  for (const [axis, size] of [
    ["x", "width"],
    ["y", "height"],
  ] as const) {
    const growth = new Map<number, number>();
    diagram.nodes.forEach((node, index) => {
      const end = node.position[axis] + node[size];
      growth.set(
        end,
        Math.max(growth.get(end) ?? 0, nodes[index]![size] - node[size]),
      );
    });
    nodes.forEach((node) => {
      const origin = node.position[axis];
      for (const [end, extra] of growth)
        if (end <= origin) node.position[axis] += extra;
    });
  }
  const byID = new Map(nodes.map((node) => [node.id, node]));
  const occupied: Box[] = nodes.map((node) => ({
    ...node.position,
    width: node.width,
    height: node.height,
  }));
  occupied.sort((a, b) => bottom(a) - bottom(b));
  const curveBounds: Box[] = [];
  const labels = diagram.edges.map(edge => {
    const a = byID.get(edge.source)!;
    const b = byID.get(edge.target)!;
    const dx = b.position.x + b.width / 2 - (a.position.x + a.width / 2);
    const dy = b.position.y + b.height / 2 - (a.position.y + a.height / 2);
    const horizontal = Math.abs(dx) >= Math.abs(dy);
    const lines = edge.label ? wrapDiagramText(edge.label, 240, 13, measure) : [];
    const width = Math.max(0, ...lines.map(line => measure(line, 13))) + 12;
    const height = lines.length * 17 + 8;
    return { a, b, dx, dy, horizontal, lines, width, height };
  });
  const lanes = edgeLanes(diagram.edges, labels.map(({ horizontal, width, height }) =>
    (horizontal ? height : width) + 18,
  ), "print");
  const edges = diagram.edges.map((edge, index) => {
    const { a, b, dx, dy, horizontal, lines, width, height } = labels[index]!;
    const { offset, count, index: lane } = lanes[index]!;
    const ax = a.position.x + a.width / 2;
    const ay = a.position.y + a.height / 2;
    const loop = a.id === b.id;
    const right = a.position.x + a.width;
    let anchor: { x: number; y: number };
    let path: string;
    if (loop) {
      // Each loop gets its own interval on the right side of the node.
      const slot = a.height / count;
      const y = a.position.y + slot * (lane + 0.5);
      const reach = (ay + offset - y) * 4 / 3;
      const top = y - slot * 0.2;
      const bottom = y + slot * 0.2;
      anchor = { x: right + 52.5, y: ay + offset };
      path = `M${right},${top} C${right + 70},${top + reach} ${right + 70},${bottom + reach} ${right},${bottom}`;
      insertByBottom(occupied, { x: right, y: a.position.y, width: 70, height: a.height });
      curveBounds.push({ x: right, y: Math.min(top, top + reach), width: 70, height: bottom - top + Math.abs(reach) });
    } else {
      const bx = ax + dx;
      const by = ay + dy;
      const sx = horizontal ? 0 : offset;
      const sy = horizontal ? offset : 0;
      const start = boundaryScale(a, dx + 2 * sx, dy + 2 * sy);
      const end = boundaryScale(b, -dx + 2 * sx, -dy + 2 * sy);
      const x1 = ax + (dx + 2 * sx) * start;
      const y1 = ay + (dy + 2 * sy) * start;
      const x2 = bx + (-dx + 2 * sx) * end;
      const y2 = by + (-dy + 2 * sy) * end;
      anchor = { x: (x1 + x2) / 2 + sx, y: (y1 + y2) / 2 + sy };
      path = offset === 0
        ? `M${x1},${y1} L${x2},${y2}`
        : curveThrough(x1, y1, x2, y2, anchor.x, anchor.y);
      if (offset !== 0)
        curveBounds.push({ x: anchor.x + sx, y: anchor.y + sy, width: 0, height: 0 });
    }
    const label = {
      x: loop ? right + (count > 1 ? 76 : 62) : anchor.x - width / 2,
      y: count > 1 ? anchor.y - height / 2 : anchor.y - height - 6,
      width,
      height,
    };
    const moved = lines.length > 0 && placeLabel(occupied, label);
    return { ...edge, path, lines, label, anchor, moved };
  });
  occupied.push(...curveBounds);
  const minX = Math.min(0, ...occupied.map((box) => box.x)) - 24;
  const minY = Math.min(0, ...occupied.map((box) => box.y)) - 24;
  const width =
    Math.max(32, ...occupied.map((box) => box.x + box.width)) - minX + 24;
  const height =
    Math.max(32, ...occupied.map((box) => box.y + box.height)) - minY + 24;
  return { nodes, edges, minX, minY, width, height };
}
