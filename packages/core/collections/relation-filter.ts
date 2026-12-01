import { queryOptions } from "@tanstack/react-query";
import { api } from "../api";

interface FilterRelationTarget {
  to_type: string;
  collection_id?: string;
}

export interface RelationFilterTarget {
  id: string;
  title: string;
  identifier?: string;
}

export function relationFilterTargetsOptions(wsId: string, target: FilterRelationTarget | undefined, search: string) {
  const recordTarget = target?.to_type === "record";
  const collectionId = target?.collection_id ?? "";
  return queryOptions({
    queryKey: ["collections", wsId, "filter-targets", target?.to_type ?? "", collectionId, search],
    queryFn: async ({ signal }): Promise<RelationFilterTarget[]> => {
      if (recordTarget) {
        const page = await api.listCollectionRecords(collectionId, search ? { search } : {}, null, signal, wsId);
        return page.records.map(({ id, title }) => ({ id, title }));
      }
      const page = await api.searchIssues({ q: search, kind: "task", include_closed: true, limit: 20, signal, workspaceId: wsId });
      return page.issues.map(({ id, title, identifier }) => ({ id, title, identifier }));
    },
    enabled: !!wsId && (recordTarget ? !!collectionId : target?.to_type === "issue" && !!search),
  });
}

/** Resolve a saved UUID even when its target is outside the current search page. */
export function relationFilterSelectionOptions(wsId: string, target: FilterRelationTarget | undefined, id: string) {
  const recordTarget = target?.to_type === "record";
  const collectionId = target?.collection_id ?? "";
  return queryOptions({
    queryKey: ["collections", wsId, "filter-selection", target?.to_type ?? "", collectionId, id],
    queryFn: async ({ signal }): Promise<RelationFilterTarget | null> => {
      if (recordTarget) {
        const page = await api.listCollectionRecords(collectionId, { record_id: id }, null, signal, wsId);
        const record = page.records[0];
        return record ? { id: record.id, title: record.title } : null;
      }
      const issue = await api.getIssue(id, { signal, workspaceId: wsId });
      return { id: issue.id, title: issue.title, identifier: issue.identifier };
    },
    enabled: !!wsId && !!id && (recordTarget ? !!collectionId : target?.to_type === "issue"),
  });
}
