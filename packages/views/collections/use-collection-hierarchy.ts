"use client";

import { useEffect, useMemo, useState } from "react";
import { useQueries } from "@tanstack/react-query";
import {
  collectionRecordPageOptions,
  flattenCollectionTree,
  type CollectionQuery,
  type CollectionRecord,
} from "@multica/core/collections";

interface Expansion {
  scope: string;
  expanded: Set<string>;
  cursors: Record<string, (string | null)[]>;
  all?: boolean;
}

/** Each expanded branch has independent pages; collapsing never loses edits. */
export function useCollectionHierarchy(
  wsId: string,
  collectionId: string,
  query: CollectionQuery,
  roots: CollectionRecord[],
  enabled: boolean,
) {
  const scope = JSON.stringify([wsId, collectionId, query]);
  const [state, setState] = useState<Expansion>({
    scope, expanded: new Set(), cursors: {}, all: true,
  });
  const empty = useMemo<Expansion>(() => ({ scope, expanded: new Set(), cursors: {}, all: true }), [scope]);
  const current = state.scope === scope ? state : empty;
  const requests = useMemo(() => enabled
    ? [...current.expanded].flatMap((parentId) =>
        (current.cursors[parentId] ?? [null]).map((cursor) => ({ parentId, cursor })),
      )
    : [], [enabled, current.expanded, current.cursors]);
  const pages = useQueries({
    queries: requests.map(({ parentId, cursor }) =>
      collectionRecordPageOptions(wsId, collectionId, { ...query, parent_id: parentId }, cursor),
    ),
  });
  const children = useMemo(() => {
    const children = new Map<string, CollectionRecord[]>();
    requests.forEach(({ parentId }, index) => {
      const records = children.get(parentId) ?? [];
      records.push(...(pages[index]?.data?.records ?? []));
      children.set(parentId, records);
    });
    return children;
  }, [requests, pages]);
  useEffect(() => {
    if (!enabled || !current.all) return;
    const parents = [...roots, ...children.values()].flat().filter((record) => record.child_count);
    const additions = parents.filter((record) => !current.expanded.has(record.id));
    const nextPages = requests.flatMap(({ parentId }, index) => {
      const cursor = pages[index]?.data?.next_cursor;
      return cursor && !(current.cursors[parentId] ?? []).includes(cursor) ? [{ parentId, cursor }] : [];
    });
    if (!additions.length && !nextPages.length) return;
    setState((previous) => {
      const base = previous.scope === scope ? previous : empty;
      if (!base.all) return previous;
      const expanded = new Set(base.expanded);
      additions.forEach((record) => expanded.add(record.id));
      const cursors = { ...base.cursors };
      nextPages.forEach(({ parentId, cursor }) => {
        cursors[parentId] = [...new Set([...(cursors[parentId] ?? [null]), cursor])];
      });
      return { ...base, expanded, cursors };
    });
  }, [enabled, current.all, current.expanded, current.cursors, roots, children, requests, pages, scope, empty]);
  const toggle = (parentId: string, open?: boolean) =>
    setState((previous) => {
      const base = previous.scope === scope ? previous : empty;
      const expanded = new Set(base.expanded);
      if (open ?? !expanded.has(parentId)) expanded.add(parentId);
      else expanded.delete(parentId);
      return { ...base, expanded, all: false };
    });
  const branch = (parentId: string) => {
    const indices = requests.flatMap((request, index) => request.parentId === parentId ? [index] : []);
    const last = pages[indices.at(-1) ?? -1];
    const error = indices.map((index) => pages[index]?.error).find(Boolean);
    return {
      expanded: enabled && current.expanded.has(parentId),
      loading: indices.some((index) => pages[index]?.isFetching),
      error,
      hasMore: !!last?.data?.next_cursor,
      retry: () => indices.forEach((index) => {
        if (pages[index]?.error) void pages[index]!.refetch();
      }),
      loadMore: () => {
        const cursor = last?.data?.next_cursor;
        if (cursor) setState((previous) => ({
          ...previous,
          cursors: {
            ...previous.cursors,
            [parentId]: [...new Set([...(previous.cursors[parentId] ?? [null]), cursor])],
          },
        }));
      },
    };
  };
  return {
    ...(enabled ? flattenCollectionTree(roots, current.expanded, children) : { records: roots, depths: new Map<string, number>() }),
    branch, toggle,
    allExpanded: enabled && !!current.all,
    loading: pages.some((page) => page.isFetching),
    expandAll: () => setState({ ...current, all: true }),
    collapseAll: () => setState({ scope, expanded: new Set(), cursors: {}, all: false }),
  };
}
