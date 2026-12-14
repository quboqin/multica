import { useEffect, useMemo, useRef } from "react";
import { useStore } from "zustand";
import { CancelledError, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { useAuthStore } from "../auth";
import { defaultStorage } from "../platform/storage";
import { issueKeys } from "../issues/queries";
import { createDocumentDraftController, type DocumentDraftPreflight } from "./draft-controller";
import { DocumentDraftRepository, type DraftScope } from "./draft-repository";
import type { DocumentContent } from "./schema";
import { draftScopeKey, reconcileDocumentDrafts, setActiveDocumentDraft, useDocumentDraftIndex } from "./draft-presence";

export const documentContentKey = (wsId: string, id: string) => ["documents", wsId, "content", id] as const;

export function useDocumentDraftPresence(scope: DraftScope) {
  const key = draftScopeKey(scope);
  const present = useDocumentDraftIndex((state) => Object.values(state.records).includes(key) || Object.values(state.active).some((draft) => draft.scope === key));
  const { actorId, workspaceId, documentId } = scope;
  useEffect(() => {
    if (!actorId || !workspaceId || !documentId) return;
    const scope = { actorId, workspaceId, documentId };
    const repository = new DocumentDraftRepository(defaultStorage);
    const refresh = () => {
      try {
        const { drafts, unreadable } = repository.list(scope);
        reconcileDocumentDrafts(scope, [...drafts.map((draft) => draft.id), ...(unreadable ? ["unreadable:" + draftScopeKey(scope)] : [])]);
      }
      catch { /* Keep the previous protection when storage is unavailable. */ }
    };
    const unsubscribe = repository.subscribe(scope, refresh);
    window.addEventListener("focus", refresh);
    refresh();
    return () => { unsubscribe(); window.removeEventListener("focus", refresh); };
  }, [actorId, workspaceId, documentId]);
  return present;
}

export function useActiveDocumentDraftBody(scope: DraftScope) {
  const key = draftScopeKey(scope);
  return useDocumentDraftIndex((state) => Object.values(state.active).reverse().find((draft) => draft.scope === key)?.body);
}

export function useDocumentSession(scope: DraftScope, documentRevision: number, onAcknowledge?: (content: DocumentContent) => void, canEdit = true, preflight?: DocumentDraftPreflight) {
  const queryClient = useQueryClient();
  const canEditRef = useRef(canEdit);
  canEditRef.current = canEdit;
  const onAcknowledgeRef = useRef(onAcknowledge);
  onAcknowledgeRef.current = onAcknowledge;
  const preflightRef = useRef(preflight);
  preflightRef.current = preflight;
  const { actorId, workspaceId, documentId } = scope;
  const query = useQuery({
    queryKey: documentContentKey(workspaceId, documentId),
    queryFn: ({ signal }) => api.getDocumentContent(documentId, { workspaceId, signal }),
    enabled: !!actorId && !!workspaceId && !!documentId,
    refetchInterval: 15000,
  });
  const session = useMemo(() => {
    const scope = { actorId, workspaceId, documentId };
    const repository = new DocumentDraftRepository(defaultStorage);
    const requireActor = () => {
      if (!actorId || useAuthStore.getState().user?.id !== actorId) throw new Error("Document editing session ended");
    };
    const controller = createDocumentDraftController(scope, repository, {
      preflight: async (body, signal, parsed) => {
        requireActor();
        await preflightRef.current?.(body, signal, parsed);
        requireActor();
      },
      read: async () => {
        requireActor();
        const queryKey = documentContentKey(workspaceId, documentId);
        const before = queryClient.getQueryState(queryKey)?.dataUpdateCount ?? 0;
        let read = queryClient.fetchQuery({
          queryKey,
          queryFn: async ({ signal }) => {
            const content = await api.getDocumentContent(documentId, { workspaceId, signal });
            requireActor();
            return content;
          },
          staleTime: 0,
        });
        // Workspace reconnect can cancel verification and start a newer read.
        // Follow only an actual replacement for this query, never a reverted
        // cached value or an extra request initiated by the save.
        const entry = queryClient.getQueryCache().find<DocumentContent>({ queryKey });
        while (true) {
          const pending = entry?.promise;
          try {
            const current = await read;
            if (entry && entry.state.dataUpdateCount > before && entry.promise === pending) {
              requireActor();
              return current;
            }
          } catch (error) {
            if (!(error instanceof CancelledError)) throw error;
          }
          if (!entry?.promise || entry.promise === pending) {
            throw new DOMException("Document refresh cancelled", "AbortError");
          }
          read = entry.promise;
        }
      },
      commit: (input) => {
        requireActor();
        if (!canEditRef.current) throw new Error("Document is read-only. Your draft is preserved.");
        return api.commitDocumentContent(documentId, input, workspaceId);
      },
      copy: async (input) => {
        requireActor();
        const issue = await api.copyDocument(documentId, input, workspaceId);
        requireActor();
        void queryClient.invalidateQueries({ queryKey: ["issues", workspaceId] });
        void queryClient.invalidateQueries({ queryKey: ["documents", workspaceId] });
        return issue;
      },
      accept: (content) => {
        requireActor();
        onAcknowledgeRef.current?.(content);
        queryClient.setQueryData<DocumentContent>(documentContentKey(workspaceId, documentId), (previous) =>
          previous && previous.version > content.version ? previous : content);
        void queryClient.invalidateQueries({ queryKey: issueKeys.detail(workspaceId, documentId) });
        void queryClient.invalidateQueries({ queryKey: ["documents", workspaceId], refetchType: "none" });
      },
    });
    return { ...controller, repository, scope, id: crypto.randomUUID() };
  }, [actorId, workspaceId, documentId, queryClient]);
  const state = useStore(session.store);
  useEffect(() => {
    const refresh = () => setActiveDocumentDraft(session.id, session.store.getState().draft);
    const unsubscribe = session.store.subscribe(refresh);
    refresh();
    return () => { unsubscribe(); setActiveDocumentDraft(session.id, null); };
  }, [session]);
  useEffect(() => {
    void queryClient.invalidateQueries({ queryKey: documentContentKey(workspaceId, documentId) });
  }, [workspaceId, documentId, documentRevision, queryClient]);
  useEffect(() => {
    const reconnect = () => { if (canEditRef.current) void session.flush(); };
    window.addEventListener("online", reconnect);
    window.addEventListener("focus", reconnect);
    return () => { window.removeEventListener("online", reconnect); window.removeEventListener("focus", reconnect); };
  }, [session]);
  return { ...state, session, query };
}
