import type { Diagram, DiagramNode } from "@multica/core/documents/diagram";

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

function overlaps(a: Box, b: Box): boolean {
  return (
    a.x < b.x + b.width + 4 &&
    a.x + a.width + 4 > b.x &&
    a.y < b.y + b.height + 4 &&
    a.y + a.height + 4 > b.y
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
  const edges = diagram.edges.map((edge) => {
    const a = byID.get(edge.source)!,
      b = byID.get(edge.target)!;
    const ax = a.position.x + a.width / 2,
      ay = a.position.y + a.height / 2;
    const bx = b.position.x + b.width / 2,
      by = b.position.y + b.height / 2;
    const dx = bx - ax,
      dy = by - ay;
    const scale = (node: DiagramNode) =>
      node.type === "decision"
        ? 1 /
          (Math.abs(dx) / (node.width / 2) + Math.abs(dy) / (node.height / 2) ||
            1)
        : Math.min(
            node.width / 2 / (Math.abs(dx) || 1),
            node.height / 2 / (Math.abs(dy) || 1),
          );
    const x1 = ax + dx * scale(a),
      y1 = ay + dy * scale(a);
    const x2 = bx - dx * scale(b),
      y2 = by - dy * scale(b);
    const loop = a.id === b.id,
      right = a.position.x + a.width;
    const anchor = {
      x: loop ? right + 52.5 : (x1 + x2) / 2,
      y: loop ? ay : (y1 + y2) / 2,
    };
    const path = loop
      ? `M${right},${a.position.y + a.height * 0.3} C${right + 70},${a.position.y + a.height * 0.3} ${right + 70},${a.position.y + a.height * 0.7} ${right},${a.position.y + a.height * 0.7}`
      : `M${x1},${y1} L${x2},${y2}`;
    if (loop)
      occupied.push({ x: right, y: a.position.y, width: 70, height: a.height });
    const lines = edge.label
      ? wrapDiagramText(edge.label, 240, 13, measure)
      : [];
    const width = Math.max(0, ...lines.map((line) => measure(line, 13))) + 12;
    const height = lines.length * 17 + 8;
    const label = {
      x: loop ? right + 62 : anchor.x - width / 2,
      y: anchor.y - height - 6,
      width,
      height,
    };
    let moved = false;
    if (lines.length) {
      let collisions = occupied.filter((box) => overlaps(label, box));
      while (collisions.length) {
        label.y = Math.min(...collisions.map((box) => box.y)) - height - 8;
        moved = true;
        collisions = occupied.filter((box) => overlaps(label, box));
      }
      occupied.push(label);
    }
    return { ...edge, path, lines, label, anchor, moved };
  });
  const minX = Math.min(0, ...occupied.map((box) => box.x)) - 24;
  const minY = Math.min(0, ...occupied.map((box) => box.y)) - 24;
  const width =
    Math.max(32, ...occupied.map((box) => box.x + box.width)) - minX + 24;
  const height =
    Math.max(32, ...occupied.map((box) => box.y + box.height)) - minY + 24;
  return { nodes, edges, minX, minY, width, height };
}
