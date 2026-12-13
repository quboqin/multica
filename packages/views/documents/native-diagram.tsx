"use client";

import { lazy, Suspense, type ReactNode } from "react";
import { readDiagram } from "@multica/core/documents/diagram";
import { useT } from "../i18n";
import { useBlockModel } from "./use-block-model";

const Canvas = lazy(() => import("./native-diagram-canvas"));

export function NativeDiagram({ raw, onChange, fallback }: {
  raw: string;
  onChange?: (raw: string) => void;
  fallback?: ReactNode;
}) {
  const { t } = useT("issues");
  const diagram = useBlockModel(raw, readDiagram, fallback !== undefined);
  if (!diagram) return fallback;
  return (
    <Suspense fallback={<p role="status">{t(($) => $.cortex_docs.loading)}</p>}>
      <Canvas raw={raw} diagram={diagram} onChange={onChange} />
    </Suspense>
  );
}
