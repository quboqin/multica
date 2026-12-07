import { useEffect, useMemo, useRef } from "react";
import { useStore } from "zustand";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { defaultStorage } from "../platform/storage";
import { issueKeys } from "../issues/queries";
import { createDocumentDraftController } from "./draft-controller";
import { DocumentDraftRepository, type DraftScope } from "./draft-repository";
import type { DocumentContent } from "./schema";
import { draftScopeKey, recordDocumentDraft, useDocumentDraftIndex } from "./draft-presence";

export const documentContentKey = (wsId: string, id: string) => ["documents", wsId, "content", id] as const;

export function useDocumentDraftPresence(scope: DraftScope) {
  const key = draftScopeKey(scope);
  const present = useDocumentDraftIndex((state) => Object.values(state.records).includes(key));
  const { actorId, workspaceId, documentId } = scope;
  useEffect(() => {
    if (!actorId || !workspaceId || !documentId) return;
    try {
      const repository = new DocumentDraftRepository(defaultStorage);
      for (const draft of repository.list({ actorId, workspaceId, documentId }).drafts) recordDocumentDraft(draft.id, draft.scope);
    } catch { /* The editor exposes unreadable local storage and source download. */ }
  }, [actorId, workspaceId, documentId]);
  return present;
}

export function useDocumentSession(scope: DraftScope, documentRevision: number, onAcknowledge?: () => void) {
  const queryClient = useQueryClient();
  const onAcknowledgeRef = useRef(onAcknowledge);
  onAcknowledgeRef.current = onAcknowledge;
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
    const controller = createDocumentDraftController(scope, repository, {
      read: () => queryClient.fetchQuery({
        queryKey: documentContentKey(workspaceId, documentId),
        queryFn: ({ signal }) => api.getDocumentContent(documentId, { workspaceId, signal }),
        staleTime: 0,
      }),
      commit: (input) => api.commitDocumentContent(documentId, input, workspaceId),
      accept: (content) => {
        onAcknowledgeRef.current?.();
        queryClient.setQueryData<DocumentContent>(documentContentKey(workspaceId, documentId), (previous) =>
          previous && previous.version > content.version ? previous : content);
        void queryClient.invalidateQueries({ queryKey: issueKeys.detail(workspaceId, documentId) });
        void queryClient.invalidateQueries({ queryKey: ["documents", workspaceId], refetchType: "none" });
      },
    });
    return { ...controller, repository, scope };
  }, [actorId, workspaceId, documentId, queryClient]);
  const state = useStore(session.store);
  useEffect(() => {
    void queryClient.invalidateQueries({ queryKey: documentContentKey(workspaceId, documentId) });
  }, [workspaceId, documentId, documentRevision, queryClient]);
  useEffect(() => {
    const reconnect = () => { void session.flush(); };
    window.addEventListener("online", reconnect);
    return () => { window.removeEventListener("online", reconnect); };
  }, [session]);
  return { ...state, session, query };
}
