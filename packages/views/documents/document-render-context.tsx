"use client";

import { createContext } from "react";

export const DocumentRenderContext = createContext<{
  documentId: string;
  workspaceId: string;
} | null>(null);
