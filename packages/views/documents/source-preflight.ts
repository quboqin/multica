import { api } from "@multica/core/api";
import { documentSourceDiagrams, type DocumentSource } from "@multica/core/documents/source";
import { preflightMermaid } from "./mermaid-browser";
import { DiagramCapacityError } from "@multica/core/documents/capacity";

export async function preflightDocumentDiagrams(source: DocumentSource, documentId: string, workspaceId: string, signal: AbortSignal) {
  for (const diagram of documentSourceDiagrams(source)) {
    signal.throwIfAborted();
    if (diagram.language === "plantuml") {
      await api.analyzeDocumentPlantUML(documentId, diagram.source, { workspaceId, signal });
    } else {
      try { await preflightMermaid(diagram.source, signal); }
      catch (error) {
        signal.throwIfAborted();
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), { status: error instanceof DiagramCapacityError ? 413 : 422 });
      }
    }
    signal.throwIfAborted();
  }
}
