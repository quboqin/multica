import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { WebDocumentContext, documentContentKey, type DocumentEpoch } from "./web-document-session";
export { WebDocumentContext, WebDocumentSession, documentContentKey, webDocumentSession, observeDocumentGrant } from "./web-document-session";
import { create, useStore } from "zustand";
import { CancelledError, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../api";
import { errorCode } from "../api/client";
import { useAuthStore } from "../auth";
import { defaultStorage } from "../platform/storage";
import { issueKeys } from "../issues/queries";
import { createDocumentDraftController, type DocumentDraftPreflight } from "./draft-controller";
import { DocumentDraftRepository, type DraftScope } from "./draft-repository";
import type { DocumentContent } from "./schema";
import { draftScopeKey, reconcileDocumentDrafts, setActiveDocumentDraft, useDocumentDraftIndex } from "./draft-presence";

// Cookie auth is shared by browser tabs, while each tab has its own auth
// store. Keep this lock local to the stale tab and independent of query data.
const useEditorLock = create<{ actorId: string | null }>(() => ({ actorId: null }));

async function guardEditor<T>(actorId: string, request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    if (errorCode(error) === "document_editor_changed" && useAuthStore.getState().user?.id === actorId) {
      useEditorLock.setState({ actorId });
    }
    throw error;
  }
}

export function useDocumentEditorGuard(actorId: string, accessFailed = false) {
  const web = useContext(WebDocumentContext);
  const [concealed, setConcealed] = useState(false);
  const [pendingActor, setPendingActor] = useState<string | null>(null);
  const locked = useEditorLock((state) => state.actorId === actorId);
  useEffect(() => {
    if (!actorId || web) return;
    // A grant can arrive over the socket before the desktop session is
    // checked again. Don't expose the previous user's drafts on that event.
    if (accessFailed) {
      setPendingActor(actorId);
      return;
    }
    let generation = 0;
    const check = async () => {
      const current = ++generation;
      if (document.hidden) {
        // Hide the mounted editor before the tab can be shown under another cookie.
        setConcealed(true);
        return;
      }
      const before = useEditorLock.getState();
      try {
        const user = await api.getMe();
        if (current !== generation || useAuthStore.getState().user?.id !== actorId || !user.id) return;
        // A late /me response must not clear a newer server rejection.
        if (user.id !== actorId) useEditorLock.setState({ actorId });
        else {
          if (before.actorId === actorId && before === useEditorLock.getState()) useEditorLock.setState({ actorId: null });
          setPendingActor(null);
        }
      } catch {
        // Network loss alone must not disable offline editing or clear a lock.
      } finally {
        if (current === generation) setConcealed(false);
      }
    };
    window.addEventListener("focus", check);
    window.addEventListener("online", check);
    document.addEventListener("visibilitychange", check);
    void check();
    return () => {
      generation++;
      window.removeEventListener("focus", check);
      window.removeEventListener("online", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [actorId, web, accessFailed]);
  return {
    locked: !web && (locked || (!accessFailed && pendingActor === actorId)), concealed,
    canRead: (id: string) => web ? web.canRead(id) : !locked && pendingActor !== actorId && !concealed && !accessFailed && useAuthStore.getState().user?.id === actorId,
  };
}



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

export function useDocumentSession(scope: DraftScope, documentRevision: number, onAcknowledge?: (content: DocumentContent) => void, canEdit = true, preflight?: DocumentDraftPreflight, prepare?: () => void) {
  const web = useContext(WebDocumentContext);
  const prepareRef = useRef(prepare);
  prepareRef.current = prepare;
  const queryClient = useQueryClient();
  const canEditRef = useRef(canEdit);
  canEditRef.current = canEdit;
  const onAcknowledgeRef = useRef(onAcknowledge);
  onAcknowledgeRef.current = onAcknowledge;
  const preflightRef = useRef(preflight);
  preflightRef.current = preflight;
  const { actorId, workspaceId, documentId } = scope;
  const locked = useEditorLock((state) => state.actorId === actorId);
  const editorChanged = !web && locked;
  const query = useQuery({
    queryKey: documentContentKey(workspaceId, documentId),
    queryFn: ({ signal }) => web ? web.verify(documentId).then(result => result.content) : guardEditor(actorId, api.getDocumentContent(documentId, { workspaceId, editorId: actorId, signal })),
    enabled: !editorChanged && !!actorId && !!workspaceId && !!documentId,
    refetchInterval: 15000,
  });
  const session = useMemo(() => {
    const scope = { actorId, workspaceId, documentId };
    const repository = new DocumentDraftRepository(defaultStorage);
    let epoch: DocumentEpoch | undefined;
    // A controller cannot adopt a later grant just because another check
    // completed while its write or preflight was in flight.
    const verify = async (session: NonNullable<typeof web>) => {
      if (epoch) session.requireCurrent(epoch);
      const result = await session.verify(documentId);
      session.require(result.epoch);
      epoch = result.epoch;
      return result;
    };
    const requireActor = () => {
      if (web) return web.require(epoch);
      if (!actorId || useEditorLock.getState().actorId === actorId || useAuthStore.getState().user?.id !== actorId) throw new Error("Document editing session ended");
    };
    const controller = createDocumentDraftController(scope, repository, {
      requireActor,
      preflight: async (body, signal, parsed) => {
        if (web && controller.store.getState().copying) await verify(web);
        requireActor();
        try {
          await preflightRef.current?.(body, signal, parsed);
        } catch (error) {
          if (web && epoch && !signal.aborted) web.rejectWrite(epoch, error);
          throw error;
        }
        requireActor();
      },
      read: async () => {
        if (web) {
          const verified = await verify(web);
          requireActor();
          if (!verified.access.can_edit) throw new Error("Document is read-only");
          return verified.content;
        }
        requireActor();
        const queryKey = documentContentKey(workspaceId, documentId);
        const before = queryClient.getQueryState(queryKey)?.dataUpdateCount ?? 0;
        let read = queryClient.fetchQuery({
          queryKey,
          queryFn: async ({ signal }) => {
            const content = await guardEditor(actorId, api.getDocumentContent(documentId, { workspaceId, editorId: actorId, signal }));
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
        const request = api.commitDocumentContent(documentId, input, workspaceId, actorId);
        if (!web) return guardEditor(actorId, request);
        return request.catch(error => {
          if (epoch) web.rejectWrite(epoch, error);
          throw error;
        });
      },
      copy: async (input) => {
        if (web) await verify(web);
        requireActor();
        const copying = api.copyDocument(documentId, input, workspaceId, actorId);
        const issue = await (web ? copying.catch(error => {
          if (epoch) web.rejectWrite(epoch, error);
          throw error;
        }) : guardEditor(actorId, copying));
        requireActor();
        void queryClient.invalidateQueries({ queryKey: ["issues", workspaceId] });
        void queryClient.invalidateQueries({ queryKey: ["documents", workspaceId] });
        return issue;
      },
      accept: (content) => {
        requireActor();
        web?.acknowledge(documentId, controller.store.getState().draft?.id, content);
        onAcknowledgeRef.current?.(content);
        queryClient.setQueryData<DocumentContent>(documentContentKey(workspaceId, documentId), (previous) =>
          previous && previous.version > content.version ? previous : content);
        void queryClient.invalidateQueries({ queryKey: issueKeys.detail(workspaceId, documentId) });
        void queryClient.invalidateQueries({ queryKey: ["documents", workspaceId], refetchType: "none" });
      },
    });
    return {
      ...controller, repository, scope, requireActor, id: crypto.randomUUID(),
      canRead: () => web ? web.canRead(documentId) : useAuthStore.getState().user?.id === actorId && useEditorLock.getState().actorId !== actorId,
      allowed: web?.matches.bind(web, scope),
      discarded: web?.discard.bind(web, documentId),
    };
  }, [actorId, workspaceId, documentId, queryClient, web]);
  const state = useStore(session.store);
  useEffect(() => {
    const refresh = () => {
      const {draft, storageError} = session.store.getState();
      if (!storageError) web?.track(session.scope, draft);
      setActiveDocumentDraft(session.id, draft);
    };
    const detach = web?.register(session.scope.documentId, () => {
      prepareRef.current?.();
      const {draft,storageError} = session.store.getState();
      return !draft || (!storageError && web.matches(session.scope,draft));
    });
    const unsubscribe = session.store.subscribe(refresh);
    refresh();
    return () => { detach?.(); unsubscribe(); setActiveDocumentDraft(session.id, null); };
  }, [session, web]);
  useEffect(() => {
    void queryClient.invalidateQueries({ queryKey: documentContentKey(workspaceId, documentId) });
  }, [workspaceId, documentId, documentRevision, queryClient]);
  useEffect(() => {
    const reconnect = () => {
      if (canEditRef.current && (web ? !document.hidden && navigator.onLine : useEditorLock.getState().actorId !== session.scope.actorId)) void session.flush();
    };
    window.addEventListener("online", reconnect);
    window.addEventListener("focus", reconnect);
    return () => { window.removeEventListener("online", reconnect); window.removeEventListener("focus", reconnect); };
  }, [session, web]);
  return { ...state, session, query, editorChanged };
}
