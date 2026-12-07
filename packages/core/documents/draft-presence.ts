import { create } from "zustand";
import type { DraftScope } from "./draft-repository";

export const draftScopeKey = (scope: DraftScope) => JSON.stringify([scope.actorId, scope.workspaceId, scope.documentId]);
/** Client-owned pointers let history protect drafts even when the editor is unmounted. */
export const useDocumentDraftIndex = create<{ records: Record<string, string> }>(() => ({ records: {} }));
export function recordDocumentDraft(id: string, scope: DraftScope | null) {
  useDocumentDraftIndex.setState((state) => {
    const records = { ...state.records };
    if (scope) records[id] = draftScopeKey(scope);
    else delete records[id];
    return { records };
  });
}
