"use client";

import { lazy, Suspense, type ReactNode } from "react";
import { readExcalidrawSource } from "@multica/core/documents/excalidraw";
import { useT } from "../i18n";
import { useBlockModel } from "./use-block-model";

const Canvas = lazy(() => import("./native-excalidraw-canvas"));

export function NativeExcalidraw({ raw, onChange, fallback }: {
  raw: string;
  onChange?: (raw: string) => void;
  fallback?: ReactNode;
}) {
  const { t } = useT("issues");
  const scene = useBlockModel(raw, readExcalidrawSource, fallback !== undefined);
  if (!scene) return fallback;
  return (
    <Suspense fallback={<p role="status">{t(($) => $.cortex_docs.loading)}</p>}>
      <Canvas raw={raw} scene={scene} onChange={onChange} />
    </Suspense>
  );
}
