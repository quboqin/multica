import type { DocumentSourceBlock } from "@multica/core/documents/source";

// This selects a decoder only. Each decoder still validates the complete payload.
export function nativeGraphicKind(block: DocumentSourceBlock) {
  if (block.kind !== "multica-diagram" || block.readOnly) return;
  const kind = block.data?.kind;
  return kind === "uml" || kind === "flowchart" || kind === "excalidraw" ? kind : undefined;
}
