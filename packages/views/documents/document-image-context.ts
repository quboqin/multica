import { createContext } from "react";
import type { ExcalidrawSourceElement } from "@multica/core/documents/excalidraw";

export const DocumentImageContext = createContext<null | ((sceneId: string, file: File, element: ExcalidrawSourceElement) => Promise<void>)>(null);
