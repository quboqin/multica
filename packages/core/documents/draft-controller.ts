import { DiagramCapacityError, validateDiagramCapacity } from "./capacity";
import { createStore } from "zustand/vanilla";
import { documentFormat, parseDocumentSource } from "./source";
import { rebaseDocumentDraft } from "./rebase";
import { type ContentDraft, type DraftBase, type DraftScope, DocumentDraftRepository } from "./draft-repository";
import type { DocumentCommitInput, DocumentContent, DocumentCopyInput } from "./schema";
import type { Issue } from "../types";
import { recordDocumentDraft } from "./draft-presence";

type SaveStatus = "saved" | "local" | "saving" | "pending-retry" | "invalid-local" | "conflict" | "unsafe-local";
export interface DraftState { draft: ContentDraft | null; status: SaveStatus; error: string | null; copying: boolean }
interface DraftTransport {
  read: () => Promise<DocumentContent>;
  commit: (input: DocumentCommitInput) => Promise<DocumentContent>;
  accept: (content: DocumentContent) => void;
  copy?: (input: DocumentCopyInput) => Promise<Issue>;
}

/** Request completion belongs to the session, so unmounting a view cannot lose an acknowledgment. */
export function createDocumentDraftController(scope: DraftScope, repository: DocumentDraftRepository, transport: DraftTransport) {
  const store = createStore<DraftState>(() => ({ draft: null, status: "saved", error: null, copying: false }));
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
    const operation = previous?.operation;
    const draft: ContentDraft = {
      scope, id: previous?.id ?? crypto.randomUUID(), generation: (previous?.generation ?? 0) + 1,
      body, base: previous?.base ?? base, attachmentIds,
      operation: operation?.rejected && !operation.input.require_current_version ? null : operation ?? null,
      copyOperation: previous?.copyOperation, updatedAt: Date.now(),
    };
    const { status, error } = store.getState();
    if (persist(draft) && status === "conflict") store.setState({ status: "conflict", error });
  }
  async function drain() {
    let draft = store.getState().draft;
    while (draft) {
      let submitted: ContentDraft["operation"] = null;
      try {
        // Reconnect must verify current access/format, while the server still owns the historical base.
        const remote = await transport.read();
        if (![0, 1].includes(remote.document_format)) throw new Error("This document format is read-only");
        draft = store.getState().draft;
        if (!draft) return;
        validateDiagramCapacity(parseDocumentSource(draft.operation?.input.body ?? draft.body));
        if (!draft.operation) {
          draft = { ...draft, operation: { generation: draft.generation, input: {
            mutation_id: crypto.randomUUID(), base_version: draft.base.version,
            expected_document_revision: draft.base.documentRevision, body: draft.body, document_format: documentFormat(draft.body), attachment_ids: draft.attachmentIds,
          } } };
        }
        if (!persist(draft)) return;
        store.setState({ status: "saving" });
        const operation = draft.operation!;
        submitted = operation;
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
        if (error instanceof DiagramCapacityError && draft?.operation) {
          // A rejected local replacement was never sent; require confirmation again after repair.
          const latest = store.getState().draft;
          if (latest && persist({ ...latest, operation: null })) store.setState({ status: "conflict", error: message(error) });
          return;
        }
        const status = typeof error === "object" && error !== null && "status" in error ? error.status : undefined;
        if (submitted && (status === 413 || status === 422)) {
          // Only an explicit refusal releases the immutable request; lost responses still replay it.
          const latest = store.getState().draft;
          if (!latest) return;
          const strict = submitted.input.require_current_version;
          if (!strict && latest.generation !== submitted.generation) {
            draft = { ...latest, operation: null };
            if (!persist(draft)) return;
            continue;
          }
          if (persist({ ...latest, operation: { ...submitted, rejected: true } })) {
            store.setState({ status: strict ? "conflict" : "invalid-local", error: message(error) });
          }
          return;
        }
        store.setState({ status: status === 409 ? "conflict" : "pending-retry", error: message(error) });
        return;
      }
    }
  }
  function flush(): Promise<void> {
    if (active) return active;
    if (!store.getState().draft || store.getState().draft?.copyOperation || store.getState().draft?.operation?.rejected || store.getState().status === "conflict") return Promise.resolve();
    active = drain().finally(() => { active = null; });
    return active;
  }
  function recover(draft: ContentDraft) {
    if (active || store.getState().draft) throw new Error("Save or resolve the active draft before recovering another");
    if (draft.scope.actorId !== scope.actorId || draft.scope.workspaceId !== scope.workspaceId || draft.scope.documentId !== scope.documentId) throw new Error("Cannot recover a draft from another account or document");
    // Recovery forks the local session; another window may still own the original key.
    if (!persist({ ...draft, id: crypto.randomUUID(), scope, updatedAt: Date.now() })) return;
    if (draft.operation?.rejected) store.setState({ status: draft.operation.input.require_current_version ? "conflict" : "invalid-local" });
    if (draft.copyOperation) store.setState({ status: "conflict" });
  }
  function resolve(body: string, base: DraftBase, attachmentIds: string[], requireCurrentVersion = false) {
    if (active || store.getState().draft?.copyOperation) throw new Error("Wait for the current operation before resolving a conflict");
    const previous = store.getState().draft;
    const generation = (previous?.generation ?? 0) + 1;
    const operation = requireCurrentVersion ? { generation, input: {
      mutation_id: crypto.randomUUID(), base_version: base.version,
      expected_document_revision: base.documentRevision, body,
      document_format: documentFormat(body), attachment_ids: attachmentIds, require_current_version: true,
    } } : null;
    persist({ scope, id: previous?.id ?? crypto.randomUUID(), generation, body, base, attachmentIds, operation, updatedAt: Date.now() });
  }
  async function copy(title: string): Promise<{ issue: Issue; cleared: boolean }> {
    if (active || store.getState().copying || !transport.copy) throw new Error("Wait for the current operation");
    const draft = store.getState().draft;
    if (!draft) throw new Error("No retained draft to copy");
    if (draft.copyOperation?.rejected && draft.copyOperation.generation === draft.generation) {
      throw new Error("Edit the refused draft before copying it again");
    }
    const operation = (draft.copyOperation?.rejected ? undefined : draft.copyOperation) ?? { generation: draft.generation, input: {
      mutation_id: crypto.randomUUID(), source_version: draft.base.version,
      title, body: draft.body, document_format: documentFormat(draft.body),
    } };
    validateDiagramCapacity(parseDocumentSource(operation.input.body));
    if (!persist({ ...draft, copyOperation: operation })) throw new Error("Draft is not safely saved");
    store.setState({ copying: true, status: "conflict" });
    try {
      const issue = await transport.copy(operation.input);
      const latest = store.getState().draft;
      const cleared = !!latest && latest.generation === operation.generation;
      if (latest && cleared) {
        repository.remove(scope, latest.id);
        store.setState({ draft: null, status: "saved", error: null });
      } else if (latest) {
        persist({ ...latest, copyOperation: undefined });
        store.setState({ status: "conflict" });
      }
      return { issue, cleared };
    } catch (error) {
      const status = typeof error === "object" && error !== null && "status" in error ? error.status : undefined;
      if (status === 413 || status === 422) {
        const latest = store.getState().draft;
        if (latest && !persist({ ...latest, copyOperation: { ...operation, rejected: true } })) throw error;
      }
      store.setState({ status: "conflict", error: message(error) });
      throw error;
    } finally { store.setState({ copying: false }); }
  }
  return { store, edit, flush, recover, resolve, copy };
}
