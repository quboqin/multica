// @vitest-environment node
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { analyzeMermaidSource } from "./mermaid-elements.mjs";

it.each([
  ["flowchart TB\nA[Same] --> B[Same] --> C\nA --> A\nA --> B", 7, { nodes: 3, edges: 4 }],
  ["flowchart TB\nsubgraph outer\nsubgraph inner\nA\nend\nend\nouter --> B", 5, { nodes: 2, containers: 2, edges: 1 }],
  ["sequenceDiagram\nparticipant A\nparticipant B\nalt first\nA->>B: hello\nelse other\nB->>A: again\nend", 6, { nodes: 2, edges: 2, containers: 1, branches: 1 }],
  ["sequenceDiagram\nautonumber\nbox Team\nparticipant A\nparticipant B\nend\nA->>+B: hello\nNote over B: note\nB-->>-A: reply\ndestroy B\nA->>B: bye", 9, { nodes: 2, edges: 3, containers: 1, activations: 1, notes: 1, destructions: 1 }],
  ['classDiagram\nnamespace Group {\nclass A {\n+String name\n+run()\n}\nclass B\n}\nA --> B\nnote for A "note"', 5, { nodes: 2, containers: 1, edges: 1, notes: 1 }],
  ['classDiagram\nA --() I\nA --() I', 5, { nodes: 3, edges: 2 }],
  ['erDiagram\nA {\nstring name\nint id PK\n}\nA ||--o{ B : owns', 3, { nodes: 2, edges: 1 }],
])("counts the actual locked parser's semantic model: %s", async (source, count, categories) => {
  expect(await analyzeMermaidSource(source)).toMatchObject({
    contract: "diagram-elements-v1", parser: "mermaid@11.14.0", status: "counted", count, categories,
    sourceHash: createHash("sha256").update(source).digest("hex"),
  });
}, 15000);

it.each([1000, 1001])("preserves the exact %i-node boundary instead of counting source lines", async (size) => {
  const source = "flowchart TB\n" + Array.from({ length: size }, (_, index) => `n${index}`).join(";");
  expect(await analyzeMermaidSource(source)).toMatchObject({ status: "counted", count: size });
}, 15000);

it.each([998, 999])("counts %i parallel edges, ignoring a frontmatter attempt to change the limit", async (edges) => {
  const source = "---\nconfig:\n  maxEdges: 1\n---\nflowchart TB\n" + "A --> B\n".repeat(edges);
  expect(await analyzeMermaidSource(source)).toMatchObject({ status: "counted", count: edges + 2 });
}, 15000);

it("does not expose syntax errors or report unknown families as zero", async () => {
  expect(await analyzeMermaidSource("flowchart TB\nA[PRIVATE_SECRET")).toMatchObject({ status: "invalid", count: null });
  expect(JSON.stringify(await analyzeMermaidSource("not a diagram PRIVATE_SECRET"))).not.toContain("PRIVATE_SECRET");
  expect(await analyzeMermaidSource('pie\n"one": 1')).toMatchObject({ status: "unsupported", kind: "pie", count: null });
}, 15000);

it("bounds input and waits for cancellation to reap the actual worker", async () => {
  await expect(analyzeMermaidSource("x".repeat(2097153))).rejects.toThrow("source_size");
  const controller = new AbortController();
  const result = analyzeMermaidSource("flowchart TB\nA --> B", { signal: controller.signal });
  controller.abort();
  await expect(result).rejects.toThrow("cancelled");
});
