import { useLayoutEffect } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { useAuthStore } from "@multica/core/auth";
import { documentKeys } from "@multica/core/documents";
import { observeDocumentGrant } from "@multica/core/documents/session";
import { issueKeys } from "@multica/core/issues/queries";
import type { Issue } from "@multica/core/types";

// A late success is a receipt, not permission to publish the old payload.
// Keep only its identity until a verified navigator can observe that revision.
type Receipt = {
  actor: string;
  workspace: string;
  id: string;
  revision: number | null; // null is a confirmed delete
  createdUnder?: string;
  reading?: AbortController;
  seen?: boolean;
};
type Ledger = { pending: Map<string, Receipt>; listeners: Set<() => void> };
const ledgers = new WeakMap<QueryClient, Ledger>();

function ledger(client: QueryClient): Ledger {
  let state = ledgers.get(client);
  if (!state) {
    state = { pending: new Map(), listeners: new Set() };
    ledgers.set(client, state);
  }
  return state;
}

export function rememberDocumentResult(client: QueryClient, receipt: Receipt) {
  const state = ledger(client);
  const key = JSON.stringify([receipt.actor, receipt.workspace, receipt.id]);
  const previous = state.pending.get(key);
  // A deletion supersedes all revisions of this id, even on reversed delivery.
  if (previous && (previous.revision === null ||
      (receipt.revision !== null && previous.revision >= receipt.revision))) return;
  previous?.reading?.abort();
  state.pending.set(key, { ...receipt });
  for (const check of state.listeners) check();
}

export function useDocumentReconciliation(client: QueryClient, actor: string | undefined, workspace: string, page?: string) {
  useLayoutEffect(() => {
    if (!actor || !workspace) return;
    const state = ledger(client);
    const key = documentKeys.tree(workspace);
    const owned = new Set<Receipt>();
    const active = () => {
      const auth = useAuthStore.getState();
      return !document.hidden && navigator.onLine && auth.status === "authenticated" && auth.user?.id === actor;
    };
    const cancel = () => {
      for (const item of owned) {
        item.reading?.abort();
        item.reading = undefined;
      }
      owned.clear();
    };
    const reconcile = async (slot: string, item: Receipt, allowRecheck = true) => {
      const { id, revision } = item;
      const detail = issueKeys.detail(workspace, id);
      const controller = new AbortController();
      const { signal } = controller;
      owned.add(item);
      item.reading = controller;
      const grant = observeDocumentGrant(client, actor, workspace, id);
      const initial = client.getQueryState(detail)?.dataUpdateCount;
      let recheck = false;
      const current = () => !signal.aborted && active() && state.pending.get(slot) === item &&
        grant.current() && client.getQueryState(detail)?.dataUpdateCount === initial;
      try {
        // Failure of /me says nothing about the existence of this target.
        const me = await api.getMe().catch(() => undefined);
        if (!current() || me?.id !== actor) return;
        // A refresh started during the identity check may already settle this
        // receipt. A list failure is not a denial of the target.
        const list = client.getQueryCache().find({ queryKey: key, exact: true });
        if (list?.state.fetchStatus === "fetching") {
          await list.promise?.catch(() => undefined);
          if (!current()) return;
        }
        const treeUpdates = client.getQueryState(key)?.dataUpdateCount;
        await api.getDocumentAccess(id, { workspaceId: workspace, signal });
        if (!current() || revision === null) return;
        const doc = await api.getIssue(id, { workspaceId: workspace, signal });
        if (!current() || doc.id !== id || doc.workspace_id !== workspace || (doc.revision ?? 0) < revision) return;
        // A newly created document can be absent in both snapshots. A newer
        // list without it invalidates this read, not the original command.
        const tree = client.getQueryState<Issue[]>(key);
        if (!tree?.data || (tree.dataUpdateCount !== treeUpdates && !tree.data.some(row => row.id === id))) {
          recheck = true;
          // Both details were superseded. For a new child only, the parent's
          // permission-filtered list can supply a fresh row without another
          // detail read. Never publish the discarded detail or refresh the tree.
          const parent = item.createdUnder;
          if (!allowRecheck && parent && tree?.fetchStatus === "idle" &&
              tree.data?.some(row => row.id === parent)) {
            item.createdUnder = undefined; // one parent lookup per creation receipt
            const parentGrant = observeDocumentGrant(client, actor, workspace, parent);
            // A parent lookup failure says nothing about the child's grant.
            const result = await api.listChildIssues(parent, { workspaceId: workspace, signal }).catch(() => undefined);
            const latest = client.getQueryState<Issue[]>(key);
            if (!result || !current() || !parentGrant.current() || latest !== tree) return;
            const child = result.issues.find(row => row.id === id);
            if (!child || child.workspace_id !== workspace || child.kind !== "doc" ||
                child.parent_issue_id !== parent || (child.revision ?? 0) < (doc.revision ?? 0)) return;
            state.pending.delete(slot);
            client.setQueryData(key, [...tree.data, child]);
          }
          return;
        }
        state.pending.delete(slot);
        client.setQueryData<Issue>(detail, old => (old?.revision ?? 0) > (doc.revision ?? 0) ? old : doc);
        client.setQueryData<Issue[]>(key, rows => {
          if (!rows) return rows;
          if (!rows.some(row => row.id === id)) return [...rows, doc];
          return rows.map(row => row.id === id && (row.revision ?? 0) <= (doc.revision ?? 0) ? doc : row);
        });
      } catch (error) {
        const status = (error as { status?: number } | null)?.status;
        if (!current() || (status !== 403 && status !== 404)) return;
        state.pending.delete(slot);
        // The list may have started before the denial. Stop it before
        // publishing the removal so it cannot put the denied row back.
        void client.cancelQueries({ queryKey: key, exact: true });
        grant.deny(status);
        client.removeQueries({ queryKey: detail, exact: true });
        client.setQueryData<Issue[]>(key, rows => rows?.filter(row => row.id !== id));
      } finally {
        if (item.reading === controller) {
          owned.delete(item);
          item.reading = undefined;
          // Coalesce intervening lists into one fresh read. If it too is
          // superseded, leave the receipt pending for the next tree refresh.
          if (recheck && allowRecheck && client.getQueryState(key)?.fetchStatus === "idle") {
            void reconcile(slot, item, false);
          }
        }
      }
    };
    const check = () => {
      if (!active()) return;
      const tree = client.getQueryState<Issue[]>(key);
      if (!tree?.data) return;
      for (const [slot, item] of state.pending) {
        if (item.workspace !== workspace || item.actor !== actor) continue;
        const row = tree.data.find(doc => doc.id === item.id);
        // An initially missing create may be added. A row removed by a
        // subsequent tree publication must never be resurrected by that read.
        const removed = !row && (item.seen || item.revision === null);
        const published = row && item.revision !== null && (row.revision ?? 0) >= item.revision;
        if (removed || published) {
          state.pending.delete(slot);
          item.reading?.abort();
          if (removed) {
            // A published removal can precede a fetch started on the old
            // tree. Revert that fetch to the latest manual publication.
            if (tree.fetchStatus !== "idle") void client.cancelQueries({ queryKey: key, exact: true });
            client.removeQueries({ queryKey: issueKeys.detail(workspace, item.id), exact: true });
            if (item.revision === null) observeDocumentGrant(client, actor, workspace, item.id).deny(404);
          }
          continue;
        }
        if (row) item.seen = true;
        if (tree.fetchStatus === "idle" && !item.reading) void reconcile(slot, item);
      }
    };
    state.listeners.add(check);
    const stop = client.getQueryCache().subscribe(event => {
      if (event.type === "updated" && event.action.type === "success" &&
          event.query.queryKey[0] === "documents" && event.query.queryKey[1] === workspace &&
          event.query.queryKey[2] === null) {
        check();
      }
    });
    const visibility = () => document.hidden ? cancel() : check();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("offline", cancel);
    window.addEventListener("multica:document-access", cancel);
    check();
    return () => {
      state.listeners.delete(check);
      stop();
      cancel();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("offline", cancel);
      window.removeEventListener("multica:document-access", cancel);
    };
  }, [client, actor, workspace, page]);
}
