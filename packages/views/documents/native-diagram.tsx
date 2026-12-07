"use client";

import { lazy, Suspense } from "react";
import { useT } from "../i18n";

const Canvas = lazy(() => import("./native-diagram-canvas"));
export function NativeDiagram(props: {
  raw: string;
  onChange?: (raw: string) => void;
}) {
  const { t } = useT("issues");
  return (
    <Suspense fallback={<p role="status">{t(($) => $.cortex_docs.loading)}</p>}>
      <Canvas {...props} />
    </Suspense>
  );
}
