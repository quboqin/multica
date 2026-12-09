// @vitest-environment node
import { expect, it } from "vitest";
import { analyzeMermaidSource } from "./mermaid-elements.mjs";

it.each([
  ["gantt until dependencies", 'gantt\ndateFormat YYYY-MM-DD\nFirst :a, 2024-01-01, until b c\nSecond :b, 2024-01-03, 1d\nThird :c, 2024-01-04, 1d', 5, { nodes: 3, edges: 2 }],
  ["packet", 'packet-beta\n0-47: "same"\n48-63: "same"', 2, { dataItems: 2 }],
  ["packet frontmatter", '---\nconfig:\n  packet:\n    bitsPerRow: 16\n---\npacket\n0-63: "field"', 1, { dataItems: 1 }],
  ["state legacy", 'stateDiagram\n[*] --> A\nA --> B\nnote left of B: note\nB --> [*]', 8, { nodes: 4, edges: 3, notes: 1 }],
  ["state parallel", 'stateDiagram-v2\nstate G {\n[*] --> A\n--\n[*] --> B\n}', 9, { nodes: 4, containers: 3, edges: 2 }],
  ["gantt implicit dependency and click", 'gantt\ndateFormat YYYY-MM-DD\nFirst :a, 2024-01-01, 1d\nSecond :1d\nThird :c, 2024-01-05, 1d\nclick a href "https://example.com"', 4, { nodes: 3, edges: 1 }],
  ["pie merged label", 'pie\n"same": 1\n"same": 2', 1, { dataItems: 1 }],
  ["block space", 'block-beta\na space:3 b\na --> a\na --> b\na --> b', 5, { nodes: 2, edges: 3 }],
  ["gantt", "gantt\ndateFormat YYYY-MM-DD\nsection One\nFirst :a, 2024-01-01, 1d\nSecond :b, after a, 1d\nThird :c, after a b, 1d", 7, {"nodes": 3, "containers": 1, "edges": 3}],
  ["state", "stateDiagram-v2\n[*] --> A\nstate Group {\nA --> B\nnote right of B: hello\n}\nGroup --> [*]", 9, {"nodes": 4, "containers": 1, "notes": 1, "edges": 3}],
  ["requirement", "requirementDiagram\nrequirement R {\nid: 1\ntext: hello\nrisk: low\nverifymethod: test\n}\nelement E {\ntype: machine\n}\nE - satisfies -> R", 3, {"nodes": 2, "edges": 1}],
  ["c4", "C4Context\nPerson(a, \"A\")\nSystem_Boundary(g, \"Group\") {\nSystem(b, \"B\")\nSystem_Boundary(h, \"Inner\") {\nSystem(c, \"C\")\n}\n}\nRel(a,b,\"uses\")", 6, {"nodes": 3, "containers": 2, "edges": 1}],
  ["architecture", "architecture-beta\ngroup g(cloud)[Group]\nservice a(server)[A] in g\nservice b(database)[B]\njunction j\na:R -- L:b", 5, {"nodes": 3, "containers": 1, "edges": 1}],
  ["block", "block-beta\ncolumns 3\na space b\nblock:g:2\nc d\nend\na --> b", 6, {"nodes": 4, "containers": 1, "edges": 1}],
  ["mindmap", "mindmap\n  root((Root))\n    A\n      B\n    C", 7, {"nodes": 4, "edges": 3}],
  ["treeView", "treeView-beta\n\"root\"\n  \"child\"\n    \"leaf\"", 5, {"nodes": 3, "edges": 2}],
  ["ishikawa", "ishikawa-beta\nProblem\n  Cause\n    Subcause\n  Other", 7, {"nodes": 4, "edges": 3}],
  ["kanban", "kanban\n  todo[Todo]\n    a[First]\n    b[Second]\n  done[Done]\n    c[Third]", 5, {"nodes": 3, "containers": 2}],
  ["timeline", "timeline\nsection First\n2024 : one : two\nsection Next\n2025 : three", 7, {"nodes": 2, "containers": 2, "events": 3}],
  ["journey", "journey\nsection One\nTask: 5: A, B\nOther: 3: A\nsection Two\nLast: 4: B", 7, {"nodes": 2, "containers": 2, "events": 3}],
  ["git", "gitGraph\ncommit\nbranch develop\ncheckout develop\ncommit\ncheckout main\nmerge develop", 8, {"nodes": 3, "containers": 2, "edges": 3}],
  ["pie", "pie\n\"One\": 1\n\"Two\": 2", 2, {"dataItems": 2}],
  ["quadrant", "quadrantChart\nA: [0.1, 0.2]\nB: [0.5, 0.6]", 2, {"dataItems": 2}],
  ["xy", "xychart-beta\nx-axis [a,b,c]\nbar [1,2,3]\nline [4,5,6]", 8, {"series": 2, "dataItems": 6}],
  ["radar", "radar-beta\naxis A, B, C\ncurve X{1,2,3}\ncurve Y{4,5,6}", 11, {"nodes": 3, "series": 2, "dataItems": 6}],
  ["sankey", "sankey-beta\nA,B,10\nB,C,5", 5, {"nodes": 3, "edges": 2}],
  ["treemap", "treemap-beta\n\"Group\"\n    \"A\": 10\n    \"B\": 20", 3, {"nodes": 3}],
  ["venn", "venn-beta\nset A\nset B\nunion A,B", 3, {"dataItems": 3}],
  ["wardley", "wardley-beta\ncomponent A [0.5, 0.2]\ncomponent B [0.2, 0.7]\nA->B", 3, {"nodes": 2, "edges": 1}],
  ["info", "info", 1, {"nodes": 1}],
])("counts author objects in the locked %s model", async (_family, source, count, categories) => {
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
