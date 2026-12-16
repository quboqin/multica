import { useLayoutEffect } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { useAuthStore } from "@multica/core/auth";
import { documentKeys } from "@multica/core/documents";
import { issueKeys } from "@multica/core/issues/queries";
import type { Issue } from "@multica/core/types";

// A late success is a receipt, not permission to publish the old payload.
// Keep only its identity until a verified navigator can observe that revision.
type Receipt = {
  actor: string;
  workspace: string;
  id: string;
  revision: number | null; // null is a confirmed delete
  reading?: AbortController;
};
type Ledger = { pending: Set<Receipt>; listeners: Set<() => void> };
const ledgers = new WeakMap<QueryClient, Ledger>();

function ledger(client: QueryClient): Ledger {
  let state = ledgers.get(client);
  if (!state) {
    state = { pending: new Set(), listeners: new Set() };
    ledgers.set(client, state);
  }
  return state;
}

export function rememberDocumentResult(client: QueryClient, receipt: Receipt) {
  const state = ledger(client);
  state.pending.add(receipt);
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
    const reconcile = async (item: Receipt) => {
      const { id, revision } = item;
      const detail = issueKeys.detail(workspace, id);
      const controller = new AbortController();
      const { signal } = controller;
      owned.add(item);
      item.reading = controller;
      const current = () => !signal.aborted && active() && state.pending.has(item);
      try {
        const me = await api.getMe();
        if (!current() || me.id !== actor) return;
        await api.getDocumentAccess(id, { workspaceId: workspace, signal });
        if (!current() || revision === null) return;
        const doc = await api.getIssue(id, { workspaceId: workspace, signal });
        if (!current() || doc.id !== id || doc.workspace_id !== workspace || (doc.revision ?? 0) < revision) return;
        state.pending.delete(item);
        client.setQueryData<Issue>(detail, old => (old?.revision ?? 0) > (doc.revision ?? 0) ? old : doc);
        client.setQueryData<Issue[]>(key, rows => {
          if (!rows) return rows;
          if (!rows.some(row => row.id === id)) return [...rows, doc];
          return rows.map(row => row.id === id && (row.revision ?? 0) <= (doc.revision ?? 0) ? doc : row);
        });
      } catch (error) {
        const status = (error as { status?: number } | null)?.status;
        if (!current() || (status !== 403 && status !== 404)) return;
        state.pending.delete(item);
        client.removeQueries({ queryKey: detail, exact: true });
        client.setQueryData<Issue[]>(key, rows => rows?.filter(row => row.id !== id));
      } finally {
        if (item.reading === controller) {
          owned.delete(item);
          item.reading = undefined;
        }
      }
    };
    const check = () => {
      if (!active()) return;
      const tree = client.getQueryState<Issue[]>(key);
      if (!tree?.data || tree.fetchStatus !== "idle") return;
      for (const item of state.pending) {
        if (item.workspace !== workspace || item.actor !== actor || item.reading) continue;
        const row = tree.data.find(doc => doc.id === item.id);
        if (item.revision === null ? !row : row && (row.revision ?? 0) >= item.revision) {
          state.pending.delete(item);
          continue;
        }
        void reconcile(item);
      }
    };
    state.listeners.add(check);
    const stop = client.getQueryCache().subscribe(event => {
      if (event.type === "updated" && event.action.type === "success" &&
          event.query.queryKey[0] === "documents" && event.query.queryKey[1] === workspace &&
          event.query.queryKey[2] === null) check();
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
