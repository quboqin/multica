import { countMermaidElements } from "@multica/core/documents/mermaid-elements";

/** Shared by browser and private-worker callers after Mermaid's safe preprocessing. */
export async function analyzeMermaidDiagram(diagram: { type: string; text: string; db: unknown }) {
  // PacketDB splits fields across words for layout and loses original field identity.
  // Use the same locked AST parser on Diagram.text, never the unprocessed input.
  const packet = diagram.type === "packet"
    ? await (await import("@mermaid-js/parser")).parse("packet", diagram.text)
    : undefined;
  return countMermaidElements(diagram, packet);
}
