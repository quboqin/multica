"use client";

import { createContext } from "react";

// A document page closes its portals without tearing down the editor. Other
// editor hosts (e.g. issues) still use their ordinary editable state.
export const DocumentActionContext = createContext<(() => boolean) | null>(() => true);

export const DocumentRenderContext = createContext<{
  documentId: string;
  workspaceId: string;
  deferPlantUML?: boolean;
  activePlantUMLPreviews?: Set<Promise<unknown>>;
} | null>(null);

export function plantUMLPreviewKey(actorId: string, workspaceId: string, documentId: string) {
  return ["document-plantuml", actorId, workspaceId, documentId] as const;
}
