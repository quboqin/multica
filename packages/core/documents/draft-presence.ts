import { create } from "zustand";
import type { ContentDraft, DraftScope } from "./draft-repository";

export const draftScopeKey = (scope: DraftScope) => JSON.stringify([scope.actorId, scope.workspaceId, scope.documentId]);
/** Client-owned pointers let history protect drafts even when the editor is unmounted. */
export const useDocumentDraftIndex = create<{
  records: Record<string, string>;
  active: Record<string, { scope: string; body: string }>;
}>(() => ({ records: {}, active: {} }));
export function recordDocumentDraft(id: string, scope: DraftScope | null) {
  useDocumentDraftIndex.setState((state) => {
    const records = { ...state.records };
    if (scope) records[id] = draftScopeKey(scope);
    else delete records[id];
    return { records };
  });
}

export function reconcileDocumentDrafts(scope: DraftScope, ids: string[]) {
  const key = draftScopeKey(scope);
  useDocumentDraftIndex.setState((state) => ({
    records: { ...Object.fromEntries(Object.entries(state.records).filter(([, value]) => value !== key)), ...Object.fromEntries(ids.map((id) => [id, key])) },
  }));
}

export function setActiveDocumentDraft(sessionId: string, draft: ContentDraft | null) {
  useDocumentDraftIndex.setState((state) => {
    const active = { ...state.active };
    if (draft) active[sessionId] = { scope: draftScopeKey(draft.scope), body: draft.body };
    else delete active[sessionId];
    return { active };
  });
}
