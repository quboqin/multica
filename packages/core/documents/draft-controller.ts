import { DiagramCapacityError, validateDiagramCapacity } from "./capacity";
import { createStore } from "zustand/vanilla";
import { errorCode } from "../api/client";
import { documentFormat, parseDocumentSource, type DocumentSource } from "./source";
import { rebaseDocumentDraft } from "./rebase";
import { type ContentDraft, type DraftBase, type DraftScope, DocumentDraftRepository } from "./draft-repository";
import type { DocumentCommitInput, DocumentContent, DocumentCopyInput } from "./schema";
import type { Issue } from "../types";
import { recordDocumentDraft } from "./draft-presence";

type SaveStatus = "saved" | "local" | "saving" | "pending-retry" | "invalid-local" | "conflict";
export interface DraftState { draft: ContentDraft | null; status: SaveStatus; storageError: string | null; error: string | null; copying: boolean }
export type DocumentDraftPreflight = (body: string, signal: AbortSignal, source: DocumentSource) => Promise<void>;
interface DraftTransport {
  preflight?: DocumentDraftPreflight;
  read: () => Promise<DocumentContent>;
  commit: (input: DocumentCommitInput) => Promise<DocumentContent>;
  requireActor?: () => void;
  accept: (content: DocumentContent) => void;
  copy?: (input: DocumentCopyInput) => Promise<Issue>;
}

/** Request completion belongs to the session, so unmounting a view cannot lose an acknowledgment. */
export function createDocumentDraftController(scope: DraftScope, repository: DocumentDraftRepository, transport: DraftTransport) {
  const store = createStore<DraftState>(() => ({ draft: null, status: "saved", storageError: null, error: null, copying: false }));
  let active: Promise<void> | null = null;
  let analysis: AbortController | null = null;
  async function preflight(body: string) {
    const current = new AbortController();
    analysis = current;
    try {
      const source = parseDocumentSource(body);
      validateDiagramCapacity(source);
      await transport.preflight?.(body, current.signal, source);
      current.signal.throwIfAborted();
    } catch (error) {
      current.signal.throwIfAborted();
      throw error;
    } finally { if (analysis === current) analysis = null; }
  }
  const message = (error: unknown) => error instanceof Error ? error.message : String(error);
  function persist(draft: ContentDraft): boolean {
    try {
      repository.save(draft);
      store.setState({ draft, status: active ? "saving" : "local", storageError: null, error: null });
      return true;
    } catch (error) {
      recordDocumentDraft(draft.id, scope);
      // Conflict controls and the retry barrier must survive a failed local write.
      store.setState((state) => ({
        draft, storageError: message(error),
        status: state.status === "conflict" ? "conflict" : "pending-retry",
      }));
      return false;
    }
  }
  function edit(body: string, base: DraftBase, attachmentIds: string[]) {
    const previous = store.getState().draft;
    if (previous?.body === body && JSON.stringify(previous.attachmentIds) === JSON.stringify(attachmentIds)) return;
    analysis?.abort();
    const operation = previous?.operation;
    const draft: ContentDraft = {
      scope, id: previous?.id ?? crypto.randomUUID(), generation: (previous?.generation ?? 0) + 1,
      body, base: previous?.base ?? base, attachmentIds,
      operation: (operation?.rejected || operation?.analysisRefused) && !operation.input.require_current_version ? null : operation ?? null,
      acknowledgedConflict: previous?.acknowledgedConflict,
      replacementConflict: previous?.replacementConflict,
      copyOperation: previous?.copyOperation, updatedAt: Date.now(),
    };
    const { status, error } = store.getState();
    if (persist(draft) && status === "conflict") store.setState({ status: "conflict", error });
  }
  async function drain() {
    let draft = store.getState().draft;
    while (draft) {
      let submitted: ContentDraft["operation"] = null;
      let checking = false;
      let checkedGeneration = draft.generation;
      const replacing = draft.operation?.preflightPending && draft.operation.input.require_current_version;
      const pauseReplacement = (reason: string) => {
        const latest = store.getState().draft;
        if (!latest) return;
        // Nothing was sent. The persisted pending record is itself a barrier
        // if this update also fails (e.g. quota or abrupt close).
        persist({ ...latest, operation: null });
        store.setState({ status: "conflict", error: reason });
      };
      try {
        // Reconnect must verify current access/format, while the server still owns the historical base.
        const remote = await transport.read();
        if (![0, 1].includes(remote.document_format)) throw new Error("This document format is read-only");
        draft = store.getState().draft;
        if (!draft) return;
        // An existing sent identity may already have a successful receipt. Never
        // make its replay depend on a new parser result or analyzer availability.
        if (!draft.operation || draft.operation.preflightPending) {
          if (replacing && draft.operation?.generation !== draft.generation) {
            pauseReplacement("Draft changed before analysis");
            return;
          }
          if (!persist(draft)) {
            if (replacing) pauseReplacement("Draft is not safely saved");
            return;
          }
          checking = true;
          checkedGeneration = draft.generation;
          store.setState({ status: "saving" });
          await preflight(draft.operation?.input.body ?? draft.body);
          if (store.getState().draft?.generation !== checkedGeneration) throw new DOMException("Draft changed during analysis", "AbortError");
          checking = false;
          if (draft.operation) draft = { ...draft, operation: { ...draft.operation, preflightPending: undefined } };
        }
        if (!draft.operation) {
          draft = { ...draft, operation: { generation: draft.generation, input: {
            mutation_id: crypto.randomUUID(), base_version: draft.base.version,
            expected_document_revision: draft.base.documentRevision, body: draft.body, document_format: documentFormat(draft.body), attachment_ids: draft.attachmentIds,
          } } };
        } else if (draft.operation.analysisRefused) {
          // The unchanged request keeps its identity. Its next response could be lost.
          draft = { ...draft, operation: { ...draft.operation, analysisRefused: undefined } };
        }
        transport.requireActor?.();
        if (!persist(draft)) {
          if (replacing) pauseReplacement("Draft is not safely saved");
          return;
        }
        store.setState({ status: "saving" });
        const operation = draft.operation!;
        submitted = operation;
        const saved = await transport.commit(operation.input);
        transport.accept(saved);
        transport.requireActor?.();
        const latest = store.getState().draft;
        if (!latest) return;
        if (latest.generation === operation.generation) {
          repository.remove(scope, latest.id);
          store.setState({ draft: null, status: "saved", storageError: null, error: null });
          return;
        }
        const rebased = rebaseDocumentDraft(operation.input.body, latest.body, saved.body);
        if (rebased === null) {
          persist({ ...latest, operation: null, replacementConflict: undefined, acknowledgedConflict: {
            body: saved.body, version: saved.version, documentRevision: saved.document_revision,
          } });
          store.setState({ status: "conflict", error: "New edits overlap the acknowledged version" });
          return;
        }
        draft = { ...latest, body: rebased, base: { body: saved.body, version: saved.version, documentRevision: saved.document_revision }, operation: null, replacementConflict: undefined };
        if (!persist(draft)) return;
      } catch (error) {
        const status = typeof error === "object" && error !== null && "status" in error ? error.status : undefined;
        if (replacing && !submitted) {
          pauseReplacement(message(error));
          return;
        }
        if (checking) {
          const latest = store.getState().draft;
          if (!latest) return;
          if (latest.generation !== checkedGeneration) { draft = latest; continue; }
          store.setState({ status: status === 413 || status === 422 || error instanceof DiagramCapacityError ? "invalid-local" : "pending-retry", error: message(error) });
          return;
        }
        if (submitted && !submitted.input.require_current_version && status === 503 && errorCode(error) === "diagram_analysis_unavailable") {
          // This explicit pre-write refusal lets a newer edit supersede the request.
          // A generic 503 leaves the outcome unknown and must still replay it.
          const latest = store.getState().draft;
          if (!latest) return;
          const operation = latest.generation === submitted.generation ? { ...submitted, analysisRefused: true as const } : null;
          if (!persist({ ...latest, operation })) return;
        }
        if (submitted && status === 409) {
          // Keep the refusal with the immutable request, even if the user has edited ahead.
          const latest = store.getState().draft;
          if (latest) persist({ ...latest, operation: { ...submitted, conflicted: true } });
        }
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
          persist({ ...latest, operation: { ...submitted, rejected: true } });
          store.setState({ status: strict ? "conflict" : "invalid-local", error: message(error) });
          return;
        }
        store.setState({ status: status === 409 ? "conflict" : "pending-retry", error: message(error) });
        return;
      }
    }
  }
  function flush(): Promise<void> {
    if (active) return active;
    if (store.getState().copying) return Promise.resolve();
    if (!store.getState().draft || store.getState().draft?.copyOperation || store.getState().draft?.operation?.rejected || store.getState().status === "conflict") return Promise.resolve();
    active = drain().finally(() => { active = null; });
    return active;
  }
  function recover(draft: ContentDraft) {
    if (active || store.getState().draft) throw new Error("Save or resolve the active draft before recovering another");
    if (draft.scope.actorId !== scope.actorId || draft.scope.workspaceId !== scope.workspaceId || draft.scope.documentId !== scope.documentId) throw new Error("Cannot recover a draft from another account or document");
    // Never resume a confirmation that did not make it past preflight.
    // Older pending records stored the reviewed version in base.
    if (draft.operation?.preflightPending) {
      draft = { ...draft, operation: null, replacementConflict: draft.replacementConflict ?? draft.base };
    }
    // Recovery forks the local session; another window may still own the original key.
    const saved = persist({ ...draft, id: crypto.randomUUID(), scope, updatedAt: Date.now() });
    if (draft.acknowledgedConflict || draft.operation?.conflicted ||
        (draft.replacementConflict && !draft.operation)) store.setState({ status: "conflict" });
    if (!saved) return;
    if (draft.operation?.rejected) store.setState({ status: draft.operation.input.require_current_version ? "conflict" : "invalid-local" });
    if (draft.copyOperation) store.setState({ status: "conflict" });
  }
  function resolve(body: string, base: DraftBase, attachmentIds: string[], requireCurrentVersion = false) {
    if (active || store.getState().copying || store.getState().draft?.copyOperation) throw new Error("Wait for the current operation before resolving a conflict");
    const previous = store.getState().draft;
    const generation = (previous?.generation ?? 0) + 1;
    const operation = requireCurrentVersion ? { generation, preflightPending: true, input: {
      mutation_id: crypto.randomUUID(), base_version: base.version,
      expected_document_revision: base.documentRevision, body,
      document_format: documentFormat(body), attachment_ids: attachmentIds, require_current_version: true,
    } } : null;
    const saved = persist({
      scope, id: previous?.id ?? crypto.randomUUID(), generation, body, attachmentIds, operation,
      base: requireCurrentVersion && previous ? previous.base : base,
      replacementConflict: requireCurrentVersion ? base : undefined, updatedAt: Date.now(),
    });
    if (!saved && requireCurrentVersion) store.setState({ status: "conflict" });
  }
  async function copy(title: string): Promise<{ issue: Issue; cleared: boolean }> {
    if (active || store.getState().copying || !transport.copy) throw new Error("Wait for the current operation");
    const draft = store.getState().draft;
    if (!draft) throw new Error("No retained draft to copy");
    if (draft.copyOperation?.rejected && draft.copyOperation.generation === draft.generation) {
      throw new Error("Edit the refused draft before copying it again");
    }
    const replay = draft.copyOperation && !draft.copyOperation.rejected;
    const operation = (replay ? draft.copyOperation : undefined) ?? { generation: draft.generation, input: {
      mutation_id: crypto.randomUUID(), source_version: draft.base.version,
      title, body: draft.body, document_format: documentFormat(draft.body),
    } };
    const previousStatus = store.getState().status;
    if (!persist(draft)) throw new Error("Draft is not safely saved");
    store.setState({ copying: true, status: previousStatus });
    let submitted = false;
    try {
      if (!replay) {
        await preflight(operation.input.body);
        if (store.getState().draft?.generation !== operation.generation) throw new DOMException("Draft changed during analysis", "AbortError");
      }
      const current = store.getState().draft;
      if (!current || !persist({ ...current, copyOperation: operation })) throw new Error("Draft is not safely saved");
      store.setState({ status: "conflict" });
      submitted = true;
      const issue = await transport.copy(operation.input);
      transport.requireActor?.();
      const latest = store.getState().draft;
      const cleared = !!latest && latest.generation === operation.generation;
      if (latest && cleared) {
        repository.remove(scope, latest.id);
        store.setState({ draft: null, status: "saved", storageError: null, error: null });
      } else if (latest) {
        persist({ ...latest, copyOperation: undefined });
        store.setState({ status: "conflict" });
      }
      return { issue, cleared };
    } catch (error) {
      if (!submitted && store.getState().draft?.generation !== operation.generation) throw error;
      const status = typeof error === "object" && error !== null && "status" in error ? error.status : undefined;
      const refused = status === 413 || status === 422;
      if (refused) {
        const latest = store.getState().draft;
        if (latest && !persist({ ...latest, copyOperation: { ...operation, rejected: true } })) throw error;
      }
      store.setState({ ...(submitted || refused ? { status: "conflict" as const } : {}), error: message(error) });
      throw error;
    } finally { store.setState({ copying: false }); }
  }
  return { store, edit, flush, recover, resolve, copy };
}
