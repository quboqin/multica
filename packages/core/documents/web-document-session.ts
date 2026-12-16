import { createContext } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { api, errorCode } from "../api";
import { useAuthStore } from "../auth";
import { issueKeys } from "../issues/queries";
import type { Issue } from "../types";
import { defaultStorage } from "../platform/storage";
import { documentDraftSchema, DocumentDraftRepository, type ContentDraft, type DraftScope } from "./draft-repository";
import type { DocumentAccess, DocumentContent } from "./schema";

export const documentContentKey = (ws: string, id: string) => ["documents", ws, "content", id] as const;
export const WebDocumentContext = createContext<WebDocumentSession | null>(null);

type Visit = { version: number; revision: number; hash: string; access: number };
// Stable across ordinary refetches. Forgetting a document retires the
// capability permanently, even if the same actor regains access.
export type DocumentEpoch = { readonly id: string; readonly grant: symbol };

// A background tab can finish a save after its view has unmounted. Share
// revocation markers, never editor state or permissions, across the tabs.
const grants = new WeakMap<QueryClient, Map<string, symbol>>();
const grantKey = (workspace: string, id: string) => JSON.stringify([workspace, id]);
type Check = { epoch: DocumentEpoch; access: DocumentAccess; content: DocumentContent };
const sessions = new WeakMap<QueryClient, WebDocumentSession>();

// The shared web session outlives its route. Never create a session (or
// switch workspaces) just to retire a pending operation.
export function forgetWebDocument(client: QueryClient, workspaceId: string, documentId: string) {
  grants.get(client)?.delete(grantKey(workspaceId, documentId));
  const session = sessions.get(client);
  if (session?.workspaceId === workspaceId) session.forget(documentId);
}

export function webDocumentSession(client: QueryClient, actorId: string, workspaceId: string) {
  const current = sessions.get(client);
  if (current && current.actorId === actorId && current.workspaceId === workspaceId) return current;
  current?.invalidate();
  const next = new WebDocumentSession(client, actorId, workspaceId);
  sessions.set(client, next);
  return next;
}

// This is a live page capability. It cannot be reconstructed from storage or a URL.
export class WebDocumentSession {
  private epochs = new Map<string, DocumentEpoch>();
  private opened = new Set<string>();
  private visits = new Map<string, Visit>();
  private local = new Map<string, Map<string, string>>();
  private checks = new Map<string, { task: Promise<Check>; controller: AbortController }>();
  private listeners = new Set<(reason?: number, documentId?: string) => void>();
  private editors = new Map<string, () => boolean>();
  private repository = new DocumentDraftRepository(defaultStorage);

  constructor(private client: QueryClient, readonly actorId: string, readonly workspaceId: string,
    private isOpen: () => boolean = () => true) {}
  subscribe = (fn: (reason?: number, documentId?: string) => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
  // Keep verified visits for the live page, but never reuse a verification
  // across a network break or a trip to the background.
  interrupt = () => {
    for (const { controller } of this.checks.values()) controller.abort();
    this.checks.clear();
  };
  rejectWrite(epoch: DocumentEpoch, error: unknown) {
    if (!this.valid(epoch) || !this.isOpen()) return;
    const status = (error as { status?: number })?.status;
    if (status === 401 || status === 412 || errorCode(error) === "document_editor_changed") {
      this.invalidate();
    } else if (status === 403 || status === 404) {
      // A missing attachment and a missing document can both return 404.
      // Recheck read access before enabling even purely local actions.
      this.forget(epoch.id);
      this.listeners.forEach(fn => fn(status, epoch.id));
    }
  }
  invalidate = (reason?: number) => {
    this.epochs.clear();
    this.interrupt();
    this.opened.clear();
    this.visits.clear();
    this.local.clear();
    this.listeners.forEach(fn => fn(reason));
  };
  register(id: string, prepare: () => boolean) {
    this.opened.add(id);
    this.editors.set(id, prepare);
    return () => { if (this.editors.get(id) === prepare) this.editors.delete(id); };
  }
  private current() {
    return this.isOpen() && !document.hidden && !!this.actorId && !!this.workspaceId
      && useAuthStore.getState().user?.id === this.actorId && useAuthStore.getState().status === "authenticated";
  }
  private valid(epoch: DocumentEpoch) {
    return this.epochs.get(epoch.id) === epoch &&
      grants.get(this.client)?.get(grantKey(this.workspaceId, epoch.id)) === epoch.grant;
  }
  require(epoch: DocumentEpoch | undefined) {
    if (!epoch || !this.valid(epoch) || !this.current()) throw new DOMException("Document session expired", "AbortError");
  }
  canRead(id: string) {
    const epoch = this.epochs.get(id);
    return !!epoch && this.valid(epoch) && this.current() && this.visits.has(id);
  }
  canOpen(id: string) {
    const visit = this.visits.get(id);
    if (!visit || !this.opened.has(id) || !this.canRead(id)) return false;
    const ws = this.workspaceId;
    const access = this.client.getQueryData<DocumentAccess>(["documents", ws, "access", id]);
    const baseline = this.client.getQueryData<DocumentContent>(documentContentKey(ws, id));
    const issue = this.client.getQueryData<Issue>(issueKeys.detail(ws, id));
    return issue?.id === id && issue.workspace_id === ws && access?.can_edit === true &&
      access.revision === visit.access && baseline?.version === visit.version &&
      baseline.document_revision === visit.revision && baseline.source_hash === visit.hash &&
      (baseline.document_format === 0 || baseline.document_format === 1);
  }
  forget(id: string) {
    this.epochs.delete(id);
    this.checks.get(id)?.controller.abort();
    this.checks.delete(id);
    this.opened.delete(id);
    this.visits.delete(id);
    this.local.delete(id);
  }
  discard(id: string, key: string) {
    this.local.get(id)?.delete(key);
  }
  canLeave(id: string) {
    return this.editors.get(id)?.() ?? true;
  }
  track(scope: DraftScope, draft: ContentDraft | null) {
    if (!draft || !this.current() || !this.visits.has(scope.documentId)) return;
    const records = this.local.get(scope.documentId) ?? new Map<string, string>();
    records.set(draft.id, JSON.stringify(documentDraftSchema.parse(draft)));
    this.local.set(scope.documentId, records);
  }
  matches(scope: DraftScope, draft: ContentDraft) {
    if (scope.actorId !== this.actorId || scope.workspaceId !== this.workspaceId || !this.canRead(scope.documentId)) return false;
    try {
      const current = this.repository.read(scope, draft.id);
      const expected = this.local.get(scope.documentId)?.get(draft.id);
      return !!current && JSON.stringify(current) === JSON.stringify(documentDraftSchema.parse(draft)) &&
        (expected === undefined ? navigator.onLine : expected === JSON.stringify(current));
    } catch { return false; }
  }
  intact(id: string) {
    const scope = { actorId: this.actorId, workspaceId: this.workspaceId, documentId: id };
    try {
      const { drafts, unreadable } = this.repository.list(scope);
      return !unreadable && drafts.every(d => this.matches(scope, d)) &&
        [...(this.local.get(id)?.keys() ?? [])].every(key => drafts.some(d => d.id === key));
    } catch { return false; }
  }
  acknowledge(id: string, draftId: string | undefined, content: DocumentContent) {
    const visit = this.visits.get(id);
    if (visit && visit.version <= content.version) {
      this.visits.set(id, { ...visit, version: content.version, revision: content.document_revision, hash: content.source_hash });
    }
    if (draftId) this.local.get(id)?.delete(draftId);
  }
  verify(id: string): Promise<Check> {
    const existing = this.checks.get(id);
    if (existing) return existing.task;
    const markers = grants.get(this.client) ?? new Map<string, symbol>();
    grants.set(this.client, markers);
    const key = grantKey(this.workspaceId, id);
    const grant = markers.get(key) ?? Symbol();
    markers.set(key, grant);
    const current = this.epochs.get(id);
    const epoch = current?.grant === grant ? current : { id, grant };
    this.epochs.set(id, epoch);
    const controller = new AbortController();
    const task = this.read(id, epoch, controller.signal).finally(() => {
      if (this.checks.get(id)?.controller === controller) this.checks.delete(id);
    });
    this.checks.set(id, { task, controller });
    return task;
  }
  private async read(id: string, epoch: DocumentEpoch, signal: AbortSignal): Promise<Check> {
    const requireOnline = () => {
      this.require(epoch);
      if (signal.aborted || !navigator.onLine) throw new DOMException("Verification interrupted", "AbortError");
    };
    requireOnline();
    const workspaceId = this.workspaceId;
    try {
      const me = await api.getMe();
      requireOnline();
      if (me.id !== this.actorId) throw Object.assign(new Error("Account changed"), { status: 412 });
      const access = await api.getDocumentAccess(id, { workspaceId, signal });
      requireOnline();
      const content = await api.getDocumentContent(id, { workspaceId, editorId: this.actorId, signal });
      requireOnline();
      const key = documentContentKey(workspaceId, id);
      const previous = this.client.getQueryData<DocumentContent>(key);
      if (previous && previous.version > content.version) throw new DOMException("Stale document read", "AbortError");
      this.client.setQueryData(["documents", workspaceId, "access", id], access);
      this.client.setQueryData(key, content);
      this.visits.set(id, { version: content.version, hash: content.source_hash, revision: content.document_revision, access: access.revision });
      return { epoch, access, content };
    } catch (error) {
      if (!signal.aborted) this.rejectWrite(epoch, error);
      throw error;
    }
  }
}
