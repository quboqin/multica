"use client";

import { createContext } from "react";

export const DocumentRenderContext = createContext<{
  documentId: string;
  workspaceId: string;
  deferPlantUML?: boolean;
} | null>(null);

export function plantUMLPreviewKey(actorId: string, workspaceId: string, documentId: string) {
  return ["document-plantuml", actorId, workspaceId, documentId] as const;
}
