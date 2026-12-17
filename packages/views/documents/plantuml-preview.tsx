"use client";

import { useContext, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { useAuthStore } from "@multica/core/auth";
import { Button } from "@multica/ui/components/ui/button";
import { useT } from "../i18n";
import { DocumentRenderContext, plantUMLPreviewKey } from "./document-render-context";

export function PlantUMLPreview({ source }: { source: string }) {
  const scope = useContext(DocumentRenderContext);
  // Non-document code blocks remain source-only and never send their content.
  if (!scope) return null;
  return <ScopedPreview key={`${scope.workspaceId}:${scope.documentId}`} {...scope} source={source} />;
}

function ScopedPreview({ source, documentId, workspaceId, deferPlantUML, activePlantUMLPreviews }: {
  source: string; documentId: string; workspaceId: string; deferPlantUML?: boolean;
  activePlantUMLPreviews?: Set<Promise<unknown>>;
}) {
  const { t } = useT("issues");
  const actorId = useAuthStore((state) => state.user?.id ?? "");
  const [debounced, setDebounced] = useState("");
  // Include the initial mount: a canceled request still occupies the private
  // renderer until its process exits, so effect replay must not start work.
  useEffect(() => {
    // Rendering and save validation share one slot. Keep the previous query
    // key until this edit settles, including when validation rejects it.
    if (deferPlantUML) return;
    const timer = setTimeout(() => setDebounced(source), 500);
    return () => clearTimeout(timer);
  }, [source, deferPlantUML]);
  const query = useQuery({
    queryKey: [...plantUMLPreviewKey(actorId, workspaceId, documentId), debounced],
    queryFn: async ({ signal }) => {
      const request = api.renderDocumentPlantUML(documentId, debounced, { workspaceId, signal });
      activePlantUMLPreviews?.add(request);
      try { return await request; }
      finally { activePlantUMLPreviews?.delete(request); }
    },
    enabled: !!actorId && !!debounced.trim(),
    gcTime: 0,
    retry: (count, error) => count < 2 && "status" in error && [503, 504].includes(Number(error.status)),
    retryDelay: 1000,
    refetchOnWindowFocus: false,
  });
  const pending = source !== debounced || query.isPending || query.isPaused;
  return <div data-document-plantuml="" className="my-2 max-h-[32rem] overflow-auto rounded-md border p-2" aria-label={t(($) => $.native_diagram.plantuml)}>
    {pending ? <p role="status">{t(($) => $.native_diagram.render_pending)}</p> : query.isError ? <div role="alert">
      <p>{t(($) => $.native_diagram.render_failed)}</p>
      <Button size="sm" variant="outline" disabled={query.isFetching} onClick={() => void query.refetch()}>{t(($) => $.native_diagram.render_retry)}</Button>
    </div> : query.data ? <img alt={t(($) => $.native_diagram.plantuml)} className="max-w-full" src={`data:image/png;base64,${query.data.png}`} /> : null}
  </div>;
}
