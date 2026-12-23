import { type Edit, applyEdits, findNodeAtLocation, modify, parseTree } from "jsonc-parser";
import { z } from "zod";
import { applySourceEdits, replaceNode } from "./source-edits";
import { rewriteDiagramIdentities } from "./diagram-identities";

const identity = z.string().min(1);
const point = z.object({ x: z.number().finite(), y: z.number().finite() });
const nodeSchema = z.object({
  id: identity,
  type: z.enum(["rectangle", "rounded", "decision", "text", "class"]),
  label: z.string(),
  position: point,
  width: z.number().positive().finite(),
  height: z.number().positive().finite(),
  fields: z.array(z.string()).optional(),
  methods: z.array(z.string()).optional(),
});
const edgeSchema = z.object({
  id: identity,
  source: identity,
  target: identity,
  label: z.string(),
  relation: z.enum(["arrow", "association", "inheritance", "implementation"]),
});
const schema = z.object({
  schemaVersion: z.literal(1),
  id: identity,
  kind: z.enum(["flowchart", "uml"]),
  nodes: z.array(nodeSchema),
  edges: z.array(edgeSchema),
});
export type Diagram = z.infer<typeof schema>;
export type DiagramNode = z.infer<typeof nodeSchema>;
export type DiagramEdge = z.infer<typeof edgeSchema>;

export function readDiagram(raw: string): Diagram {
  const diagram = schema.parse(JSON.parse(raw));
  const ids = new Set(diagram.nodes.map((node) => node.id));
  if (
    ids.size !== diagram.nodes.length ||
    new Set(diagram.edges.map((edge) => edge.id)).size !== diagram.edges.length
  )
    throw new Error("Duplicate diagram identity");
  if (
    diagram.edges.some((edge) => !ids.has(edge.source) || !ids.has(edge.target))
  )
    throw new Error("Diagram edge has no endpoint");
  if (
    diagram.nodes.some((node) =>
      diagram.kind === "uml" ? node.type !== "class" : node.type === "class",
    ) ||
    diagram.edges.some((edge) =>
      diagram.kind === "flowchart"
        ? edge.relation !== "arrow"
        : edge.relation === "arrow",
    )
  )
    throw new Error("Unsupported diagram element");
  return diagram;
}

function patch(raw: string, path: (string | number)[], value: unknown): string {
  return applyEdits(raw, modify(raw, path, value, {}));
}
function checked(raw: string): string {
  readDiagram(raw);
  return raw;
}

export function createDiagram(
  kind: Diagram["kind"],
  id: string = crypto.randomUUID(),
): string {
  return JSON.stringify({ schemaVersion: 1, id, kind, nodes: [], edges: [] });
}
export function addDiagramNode(
  raw: string,
  type: DiagramNode["type"],
  label: string,
): string {
  const diagram = readDiagram(raw);
  const index = diagram.nodes.length;
  return checked(
    patch(raw, ["nodes", index], {
      id: crypto.randomUUID(),
      type,
      label,
      position: { x: (index % 3) * 240, y: Math.floor(index / 3) * 200 },
      width: 180,
      height: type === "class" ? 150 : 100,
      ...(type === "class" ? { fields: [], methods: [] } : {}),
    }),
  );
}
// Keep untouched members verbatim, including JSON escapes and spacing.
function patchMembers(raw: string, path: (string | number)[], members: string[]) {
  const entries = findNodeAtLocation(parseTree(raw)!, path)?.children;
  if (!entries?.length) return patch(raw, path, members);
  if (entries.length === members.length) {
    const edits = entries.flatMap((entry, i) =>
      entry.value === members[i] ? [] : [replaceNode(entry, members[i])],
    );
    return applySourceEdits(raw, edits);
  }

  // An insertion or deletion changes the separators bordering the edit.
  let start = 0;
  while (start < members.length && start < entries.length && entries[start]!.value === members[start])
    start++;
  let end = entries.length;
  let nextEnd = members.length;
  while (end > start && nextEnd > start && entries[end - 1]!.value === members[nextEnd - 1]) {
    end--;
    nextEnd--;
  }
  const left = entries[start - 1];
  const right = entries[end];
  const last = entries[entries.length - 1]!;
  const from = left ? left.offset + left.length : entries[0]!.offset;
  const to = right ? right.offset : last.offset + last.length;
  const parts = members.slice(start, nextEnd).map(member => JSON.stringify(member));
  if (left) parts.unshift("");
  if (right) parts.push("");
  return raw.slice(0, from) + parts.join(",") + raw.slice(to);
}

export function updateDiagramNode(
  raw: string,
  id: string,
  changes: Partial<Omit<DiagramNode, "id" | "type">>,
): string {
  const index = readDiagram(raw).nodes.findIndex((node) => node.id === id);
  if (index < 0) throw new Error("Unknown diagram node");
  // A drag or resize updates required scalars. Keep unknown position fields
  // and use offsets only while the input is unchanged.
  let remaining = changes;
  if (changes.position) {
    const { position, width, height, ...other } = changes;
    const node = findNodeAtLocation(parseTree(raw)!, ["nodes", index])!;
    const edits = [
      replaceNode(findNodeAtLocation(node, ["position", "x"])!, position.x),
      replaceNode(findNodeAtLocation(node, ["position", "y"])!, position.y),
    ];
    if ("width" in changes)
      edits.push(replaceNode(findNodeAtLocation(node, ["width"])!, width));
    if ("height" in changes)
      edits.push(replaceNode(findNodeAtLocation(node, ["height"])!, height));
    raw = applySourceEdits(raw, edits);
    remaining = other;
  }
  for (const [field, value] of Object.entries(remaining))
    raw = (field === "fields" || field === "methods") && Array.isArray(value)
      ? patchMembers(raw, ["nodes", index, field], value)
      : patch(raw, ["nodes", index, field], value);
  return checked(raw);
}
export function addDiagramEdge(
  raw: string,
  source: string,
  target: string,
  relation: DiagramEdge["relation"],
): string {
  const diagram = readDiagram(raw);
  return checked(
    patch(raw, ["edges", diagram.edges.length], {
      id: crypto.randomUUID(),
      source,
      target,
      relation,
      label: "",
    }),
  );
}
export function updateDiagramEdge(
  raw: string,
  id: string,
  changes: Partial<Pick<DiagramEdge, "label" | "relation">>,
): string {
  const index = readDiagram(raw).edges.findIndex((edge) => edge.id === id);
  if (index < 0) throw new Error("Unknown diagram edge");
  for (const [field, value] of Object.entries(changes))
    raw = patch(raw, ["edges", index, field], value);
  return checked(raw);
}
export function removeDiagramElements(
  raw: string,
  nodeIds: string[],
  edgeIds: string[],
): string {
  const diagram = readDiagram(raw);
  const nodes = new Set(nodeIds);
  const edges = new Set(edgeIds);
  const root = parseTree(raw)!;
  const edits: Edit[] = [];

  // Keep each surviving object verbatim, including extension fields. Take the
  // comma before a survivor only when another survivor precedes it.
  function filterArray(key: "edges" | "nodes", remove: (index: number) => boolean) {
    const array = findNodeAtLocation(root, [key])!;
    const children = array.children!;
    const parts: string[] = [];
    children.forEach((child, index) => {
      if (remove(index)) return;
      const previous = children[index - 1];
      const start = parts.length && previous
        ? previous.offset + previous.length
        : child.offset;
      parts.push(raw.slice(start, child.offset + child.length));
    });
    if (parts.length === children.length) return;
    const last = children[children.length - 1]!;
    const offset = parts.length ? children[0]!.offset : array.offset + 1;
    const end = parts.length ? last.offset + last.length : array.offset + array.length - 1;
    edits.push({ offset, length: end - offset, content: parts.join("") });
  }

  filterArray("edges", (index) => {
    const edge = diagram.edges[index]!;
    return edges.has(edge.id) || nodes.has(edge.source) || nodes.has(edge.target);
  });
  filterArray("nodes", (index) => nodes.has(diagram.nodes[index]!.id));
  return checked(applyEdits(raw, edits));
}
export function duplicateDiagram(
  raw: string,
  id: string = crypto.randomUUID(),
): string {
  const diagram = readDiagram(raw),
    ids = new Map<string, string>();
  const result = rewriteDiagramIdentities(raw, (replaceId) => {
    replaceId(["id"], id);
    diagram.nodes.forEach((node, index) => {
      const next = crypto.randomUUID();
      ids.set(node.id, next);
      replaceId(["nodes", index, "id"], next);
    });
    diagram.edges.forEach((edge, index) => {
      replaceId(["edges", index, "id"], crypto.randomUUID());
      replaceId(["edges", index, "source"], ids.get(edge.source)!);
      replaceId(["edges", index, "target"], ids.get(edge.target)!);
    });
  });
  return checked(result);
}
