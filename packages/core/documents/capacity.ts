import { documentBlocks, type DocumentSource } from "./source";

export const maxDiagramElements = 1000;

/** Count visible native objects; whiteboard tombstones remain in source for undo. */
export function diagramElementCount(data: Record<string, unknown>): number {
  if ((data.kind === "flowchart" || data.kind === "uml") && Array.isArray(data.nodes) && Array.isArray(data.edges)) return data.nodes.length + data.edges.length;
  if (data.kind === "excalidraw" && Array.isArray(data.elements)) return data.elements.filter((element: unknown) => typeof element !== "object" || element === null || !("isDeleted" in element) || element.isDeleted !== true).length;
  return 0;
}

export class DiagramCapacityError extends Error {
  constructor(blockId: string, count: number) {
    super(`Diagram ${blockId} has ${count} elements; the limit is ${maxDiagramElements}. Your draft is retained.`);
    this.name = "DiagramCapacityError";
  }
}

export function validateDiagramCapacity(source: DocumentSource): void {
  for (const block of documentBlocks(source)) {
    if (block.kind !== "multica-diagram" || block.readOnly || !block.data) continue;
    const count = diagramElementCount(block.data);
    if (count > maxDiagramElements) throw new DiagramCapacityError(block.id, count);
  }
}
