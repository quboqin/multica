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
const mounted = new WeakMap<QueryClient, Set<WebDocumentSession>>();

// A sidebar read bypasses the access query. Bind its outcome to the grant
// and last successful access publication that existed when it started.
export function observeDocumentGrant(client: QueryClient, actor: string, workspace: string, id: string) {
  const markers = grants.get(client) ?? new Map<string, symbol>();
  grants.set(client, markers);
  const key = grantKey(workspace, id);
  const grant = markers.get(key) ?? Symbol();
  markers.set(key, grant);
  const access = ["documents", workspace, "access", id];
  const snapshot = client.getQueryState(access);
  const current = () => {
    const auth = useAuthStore.getState();
    const latest = client.getQueryState(access);
    return auth.status === "authenticated" && auth.user?.id === actor &&
      markers.get(key) === grant && latest?.dataUpdateCount === snapshot?.dataUpdateCount &&
      latest?.dataUpdatedAt === snapshot?.dataUpdatedAt;
  };
  return {
    current,
    deny(status: number) {
      if (!current() || (status !== 403 && status !== 404)) return;
      forgetWebDocument(client, workspace, id);
      for (const session of mounted.get(client) ?? []) {
        if (session.workspaceId === workspace && session.actorId === actor) session.denyRead(id, status);
      }
      client.removeQueries({ queryKey: documentContentKey(workspace, id), exact: true });
      client.removeQueries({ queryKey: access, exact: true });
    },
  };
}

// The independent query can see a denial while both the realtime event
// and the editor's own check are still in flight.
export async function refreshDocumentAccess(client: QueryClient, workspaceId: string, id: string, signal: AbortSignal) {
  const key = grantKey(workspaceId, id);
  const grant = grants.get(client)?.get(key);
  const queryKey = ["documents", workspaceId, "access", id];
  const before = client.getQueryState(queryKey)?.dataUpdateCount ?? 0;
  try {
    return await api.getDocumentAccess(id, { workspaceId, signal });
  } catch (error) {
    const status = (error as { status?: number })?.status;
    const current = grants.get(client)?.get(key);
    if (!signal.aborted && current && current !== grant) {
      // A new grant has already published a verified access snapshot. Do not
      // mark it unavailable because the previous grant's request arrived late.
      const fresh = client.getQueryState<DocumentAccess>(queryKey);
      if (fresh?.data && fresh.dataUpdateCount > before) return fresh.data;
    }
    if (!signal.aborted && grant && grant === current &&
        (status === 401 || status === 403 || status === 404)) {
      forgetWebDocument(client, workspaceId, id);
      for (const session of mounted.get(client) ?? []) {
        if (session.workspaceId === workspaceId) session.denyRead(id, status);
      }
    }
    throw error;
  }
}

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
  private reconnecting = new Set<string>();
  private gateListeners = new Set<() => void>();
  subscribeGate = (notify: () => void) => {
    this.gateListeners.add(notify);
    return () => { this.gateListeners.delete(notify); };
  };
  private endReconnect(id: string) {
    if (this.reconnecting.delete(id)) this.gateListeners.forEach(fn => fn());
  }
  private repository = new DocumentDraftRepository(defaultStorage);

  constructor(private client: QueryClient, readonly actorId: string, readonly workspaceId: string,
    private isOpen: () => boolean = () => true) {}
  subscribe = (fn: (reason?: number, documentId?: string) => void) => {
    const active = mounted.get(this.client) ?? new Set<WebDocumentSession>();
    mounted.set(this.client, active);
    active.add(this);
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
      if (!this.listeners.size) active.delete(this);
    };
  };
  denyRead(id: string, status: number) {
    this.forget(id);
    this.listeners.forEach(fn => fn(status, id));
  }
  beginReconnect(id: string) {
    // Duplicate online events must join the pending check used by the
    // draft flush. A real disconnect still aborts it via interrupt().
    if (this.reconnecting.has(id)) return;
    this.interrupt();
    this.reconnecting.add(id);
    this.gateListeners.forEach(fn => fn());
  }
  awaitingIdentity(id: string) {
    return this.reconnecting.has(id);
  }
  // Keep verified visits for the live page, but never reuse a verification
  // across a network break or a trip to the background.
  interrupt = () => {
    for (const { controller } of this.checks.values()) controller.abort();
    this.checks.clear();
  };
  // End the page read at route cleanup, not the document grant. Previously
  // opened drafts and already dispatched writes outlive the active view.
  leavePage(id: string) {
    const check = this.checks.get(id);
    if (!check) return;
    this.checks.delete(id);
    check.controller.abort();
  }
  rejectWrite(epoch: DocumentEpoch, error: unknown) {
    if (!this.valid(epoch) || !this.isOpen()) return;
    const status = (error as { status?: number })?.status;
    if (status === 401 || status === 412 || errorCode(error) === "document_editor_changed") {
      this.invalidate();
    } else if (status === 403 || status === 404) {
      // A missing attachment and a missing document can both return 404.
      // Recheck read access before enabling even purely local actions.
      this.denyRead(epoch.id, status);
    }
  }
  invalidate = (reason?: number) => {
    for (const epoch of this.epochs.values()) {
      if (this.valid(epoch)) grants.get(this.client)?.delete(grantKey(this.workspaceId, epoch.id));
    }
    this.epochs.clear();
    this.reconnecting.clear();
    this.gateListeners.forEach(fn => fn());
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
    if (!epoch || this.reconnecting.has(epoch.id)) throw new DOMException("Awaiting verification", "AbortError");
    this.requireCurrent(epoch);
  }
  requireCurrent(epoch: DocumentEpoch) {
    if (!this.valid(epoch) || !this.current()) throw new DOMException("Document session expired", "AbortError");
  }
  canRead(id: string) {
    const epoch = this.epochs.get(id);
    return !!epoch && !this.reconnecting.has(id) && this.valid(epoch) && this.current() && this.visits.has(id);
  }
  canVerify(id: string) {
    const epoch = this.epochs.get(id);
    return !!epoch && this.valid(epoch) && this.current();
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
    this.endReconnect(id);
    this.epochs.delete(id);
    this.leavePage(id);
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
      this.requireCurrent(epoch);
      if (signal.aborted || !navigator.onLine) {
        throw new DOMException("Verification interrupted", "AbortError");
      }
    };
    requireOnline();
    const workspaceId = this.workspaceId;
    try {
      const me = await api.getMe();
      requireOnline();
      if (me.id !== this.actorId) throw Object.assign(new Error("Account changed"), { status: 412 });
      const access = await api.getDocumentAccess(id, { workspaceId, signal });
      requireOnline();
      if (this.reconnecting.has(id)) {
        this.client.setQueryData(["documents", workspaceId, "access", id], access);
        this.endReconnect(id);
      }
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
