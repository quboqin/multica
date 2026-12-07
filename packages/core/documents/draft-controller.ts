import { createStore } from "zustand/vanilla";
import { documentFormat, parseDocumentSource } from "./source";
import { rebaseDocumentDraft } from "./rebase";
import { type ContentDraft, type DraftBase, type DraftScope, DocumentDraftRepository } from "./draft-repository";
import type { DocumentCommitInput, DocumentContent } from "./schema";
import { recordDocumentDraft } from "./draft-presence";

type SaveStatus = "saved" | "local" | "saving" | "pending-retry" | "conflict" | "unsafe-local";
export interface DraftState { draft: ContentDraft | null; status: SaveStatus; error: string | null }
interface DraftTransport {
  read: () => Promise<DocumentContent>;
  commit: (input: DocumentCommitInput) => Promise<DocumentContent>;
  accept: (content: DocumentContent) => void;
}

/** Request completion belongs to the session, so unmounting a view cannot lose an acknowledgment. */
export function createDocumentDraftController(scope: DraftScope, repository: DocumentDraftRepository, transport: DraftTransport) {
  const store = createStore<DraftState>(() => ({ draft: null, status: "saved", error: null }));
  let active: Promise<void> | null = null;
  const message = (error: unknown) => error instanceof Error ? error.message : String(error);
  function persist(draft: ContentDraft): boolean {
    try {
      repository.save(draft);
      store.setState({ draft, status: active ? "saving" : "local", error: null });
      return true;
    } catch (error) {
      recordDocumentDraft(draft.id, scope);
      store.setState({ draft, status: "unsafe-local", error: message(error) });
      return false;
    }
  }
  function edit(body: string, base: DraftBase, attachmentIds: string[]) {
    const previous = store.getState().draft;
    if (previous?.body === body && JSON.stringify(previous.attachmentIds) === JSON.stringify(attachmentIds)) return;
    const draft: ContentDraft = {
      scope, id: previous?.id ?? crypto.randomUUID(), generation: (previous?.generation ?? 0) + 1,
      body, base: previous?.base ?? base, attachmentIds, operation: previous?.operation ?? null, updatedAt: Date.now(),
    };
    const { status, error } = store.getState();
    if (persist(draft) && status === "conflict") store.setState({ status: "conflict", error });
  }
  async function drain() {
    let draft = store.getState().draft;
    while (draft) {
      try {
        // Reconnect must verify current access/format, while the server still owns the historical base.
        const remote = await transport.read();
        if (![0, 1].includes(remote.document_format)) throw new Error("This document format is read-only");
        draft = store.getState().draft;
        if (!draft) return;
        if (!draft.operation) {
          parseDocumentSource(draft.body);
          draft = { ...draft, operation: { generation: draft.generation, input: {
            mutation_id: crypto.randomUUID(), base_version: draft.base.version,
            expected_document_revision: draft.base.documentRevision, body: draft.body, document_format: documentFormat(draft.body), attachment_ids: draft.attachmentIds,
          } } };
        }
        if (!persist(draft)) return;
        store.setState({ status: "saving" });
        const operation = draft.operation!;
        const saved = await transport.commit(operation.input);
        transport.accept(saved);
        const latest = store.getState().draft;
        if (!latest) return;
        if (latest.generation === operation.generation) {
          repository.remove(scope, latest.id);
          store.setState({ draft: null, status: "saved", error: null });
          return;
        }
        const rebased = rebaseDocumentDraft(operation.input.body, latest.body, saved.body);
        if (rebased === null) {
          if (persist({ ...latest, operation: null })) store.setState({ status: "conflict", error: "New edits overlap the acknowledged version" });
          return;
        }
        draft = { ...latest, body: rebased, base: { body: saved.body, version: saved.version, documentRevision: saved.document_revision }, operation: null };
        if (!persist(draft)) return;
      } catch (error) {
        const status = typeof error === "object" && error !== null && "status" in error ? error.status : undefined;
        store.setState({ status: status === 409 ? "conflict" : "pending-retry", error: message(error) });
        return;
      }
    }
  }
  function flush(): Promise<void> {
    if (active) return active;
    if (!store.getState().draft || store.getState().status === "conflict") return Promise.resolve();
    active = drain().finally(() => { active = null; });
    return active;
  }
  function recover(draft: ContentDraft) {
    if (active || store.getState().draft) throw new Error("Save or resolve the active draft before recovering another");
    if (draft.scope.actorId !== scope.actorId || draft.scope.workspaceId !== scope.workspaceId || draft.scope.documentId !== scope.documentId) throw new Error("Cannot recover a draft from another account or document");
    // Recovery forks the local session; another window may still own the original key.
    persist({ ...draft, id: crypto.randomUUID(), scope, updatedAt: Date.now() });
  }
  function resolve(body: string, base: DraftBase, attachmentIds: string[], requireCurrentVersion = false) {
    if (active) throw new Error("Wait for the current save before resolving a conflict");
    const previous = store.getState().draft;
    const generation = (previous?.generation ?? 0) + 1;
    const operation = requireCurrentVersion ? { generation, input: {
      mutation_id: crypto.randomUUID(), base_version: base.version,
      expected_document_revision: base.documentRevision, body,
      document_format: documentFormat(body), attachment_ids: attachmentIds, require_current_version: true,
    } } : null;
    persist({ scope, id: previous?.id ?? crypto.randomUUID(), generation, body, base, attachmentIds, operation, updatedAt: Date.now() });
  }
  return { store, edit, flush, recover, resolve };
}
