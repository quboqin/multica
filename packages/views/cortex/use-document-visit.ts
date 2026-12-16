import { useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { useAuthStore } from "@multica/core/auth";
import type { DocumentAccess } from "@multica/core/documents";

export interface DocumentIntent {
  current: () => boolean;
  verify: () => Promise<void>;
}

// A row can be unrelated to the editor. Never use the editor's grant for it.
export function useDocumentVisit(workspaceId: string, activeId?: string) {
  const actor = useAuthStore(s => s.user?.id);
  const client = useQueryClient();
  const visit = useRef({ generation: 0 });
  const [, refresh] = useState(0);
  useLayoutEffect(() => {
    const token = visit.current;
    const retire = () => {
      token.generation++;
      refresh(token.generation);
    };
    const hide = () => { if (document.hidden) retire(); };
    // A grant can change and be restored before a pending mutation settles.
    // Retire the intent synchronously, even if React batches those renders.
    const stop = client.getQueryCache().subscribe(event => {
      const { queryKey: key, state } = event.query;
      if (key[0] !== "documents" || key[1] !== workspaceId || key[2] !== "access") return;
      if (event.type === "updated" && event.action.type === "error" &&
          [401, 403, 404].includes((state.error as { status?: number })?.status ?? 0)) retire();
    });
    window.addEventListener("multica:document-access", retire);
    window.addEventListener("offline", retire);
    window.addEventListener("online", retire, true);
    document.addEventListener("visibilitychange", hide);
    return () => {
      token.generation++;
      stop();
      window.removeEventListener("multica:document-access", retire);
      window.removeEventListener("offline", retire);
      window.removeEventListener("online", retire, true);
      document.removeEventListener("visibilitychange", hide);
    };
  }, [actor, workspaceId, activeId, client]);

  return (...targets: string[]): DocumentIntent => {
    const start = visit.current.generation;
    const grants = new Map<string, number>();
    const current = () => {
      const auth = useAuthStore.getState();
      if (!actor || !workspaceId || start !== visit.current.generation || document.hidden ||
          !navigator.onLine || auth.status !== "authenticated" || auth.user?.id !== actor) return false;
      for (const [id, revision] of grants) {
        const snapshot = client.getQueryData<DocumentAccess>(["documents", workspaceId, "access", id]);
        if (snapshot && (snapshot.revision > revision || !snapshot.can_manage)) return false;
      }
      return true;
    };
    const check = (allowed = true) => {
      if (!allowed || !current()) throw new DOMException("Document access changed", "AbortError");
    };
    return {
      current,
      verify: async () => {
        check();
        check((await api.getMe()).id === actor);
        for (const id of new Set(targets)) {
          const access = await api.getDocumentAccess(id, { workspaceId });
          grants.set(id, access.revision);
          check(access.can_manage && access.owner_id === actor);
        }
      },
    };
  };
}
