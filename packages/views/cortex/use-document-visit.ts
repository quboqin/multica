import { useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { useAuthStore } from "@multica/core/auth";
import type { DocumentAccess } from "@multica/core/documents";
import { observeDocumentGrant } from "@multica/core/documents/session";
import { rememberDocumentResult, useDocumentReconciliation } from "./document-reconciliation";

export interface DocumentIntent {
  current: () => boolean;
  verify: () => Promise<void>;
  reject: (error: unknown) => void;
  reconcile: (id: string, revision: number | null, createdUnder?: string) => void;
}

// A row can be unrelated to the editor. Never use the editor's grant for it.
export function useDocumentVisit(workspaceId: string, activeId?: string) {
  const actor = useAuthStore(s => s.user?.id);
  const client = useQueryClient();
  useDocumentReconciliation(client, actor, workspaceId, activeId);
  const visit = useRef({ generation: 0 });
  const [, refresh] = useState(0);
  useLayoutEffect(() => {
    const token = visit.current;
    const retire = () => {
      token.generation++;
      refresh(value => value + 1);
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
    let retired = false;
    const reject = (error: unknown) => {
      const status = (error as { status?: number } | null)?.status;
      if (status !== 401 && status !== 403 && status !== 404 && status !== 412) return;
      if (retired || start !== visit.current.generation) return;
      retired = true;
      refresh(value => value + 1);
    };
    const grants = new Map<string, number>();
    const current = () => {
      const auth = useAuthStore.getState();
      if (retired || !actor || !workspaceId || start !== visit.current.generation || document.hidden ||
          !navigator.onLine || auth.status !== "authenticated" || auth.user?.id !== actor) return false;
      for (const [id, revision] of grants) {
        const snapshot = client.getQueryData<DocumentAccess>(["documents", workspaceId, "access", id]);
        if (snapshot && (snapshot.revision > revision || !snapshot.can_manage)) return false;
      }
      return true;
    };
    const check = (allowed = true) => {
      if (!allowed) reject({ status: 403 });
      if (!allowed || !current()) throw new DOMException("Document access changed", "AbortError");
    };
    return {
      current,
      reject,
      reconcile: (id, revision, createdUnder) => {
        if (actor) rememberDocumentResult(client, { actor, workspace: workspaceId, id, revision, createdUnder });
      },
      verify: async () => {
        try {
          check();
          check((await api.getMe()).id === actor);
          for (const id of new Set(targets)) {
            const grant = observeDocumentGrant(client, actor!, workspaceId, id);
            const access = await api.getDocumentAccess(id, { workspaceId }).catch(error => {
              grant.deny(error?.status);
              throw error;
            });
            check(grant.current());
            grants.set(id, access.revision);
            check(access.can_manage && access.owner_id === actor);
          }
        } catch (error) {
          reject(error);
          throw error;
        }
      },
    };
  };
}
