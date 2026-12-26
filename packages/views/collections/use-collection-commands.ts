"use client";

import { useCallback, useRef } from "react";
import {
  useMutation,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { api, ApiError } from "@multica/core/api";
import { useT } from "../i18n";
import {
  collectionKeys,
  type CollectionFieldPatch,
  type CollectionDateReminder,
  type CollectionRecord,
} from "@multica/core/collections";

type RecordPatch = (record: CollectionRecord) => CollectionRecord;

/**
 * Applies a patch to every cached copy of one record: paged lists (any
 * filter/group/sort), the focused single-record read and the record sheet.
 */
function patchCachedRecord(
  qc: QueryClient,
  wsId: string,
  collectionId: string,
  recordId: string,
  patch: RecordPatch,
) {
  qc.setQueriesData(
    { queryKey: [...collectionKeys.all(wsId), collectionId] },
    (data: unknown) => {
      if (!data || typeof data !== "object") return data;
      if ("pages" in data && Array.isArray(data.pages)) {
        return {
          ...data,
          pages: data.pages.map((page: { records?: CollectionRecord[] }) =>
            Array.isArray(page?.records)
              ? {
                  ...page,
                  records: page.records.map((record) =>
                    record.id === recordId ? patch(record) : record,
                  ),
                }
              : page,
          ),
        };
      }
      if ("id" in data && data.id === recordId && "fields" in data)
        return patch(data as CollectionRecord);
      if ("records" in data && Array.isArray(data.records))
        return {
          ...data,
          records: data.records.map((record: CollectionRecord) =>
            record.id === recordId ? patch(record) : record,
          ),
        };
      return data;
    },
  );
}

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export function useCollectionCommands(
  wsId: string,
  collectionId: string,
  describeValue: (fieldId: string, value: unknown) => string = (_, value) =>
    value == null ? "—" : String(value),
) {
  const qc = useQueryClient();
  const { t } = useT("issues");
  // Writes to one cell run in order: each carries the value the previous one
  // produced as its expected value, so fast multi-select toggles never race
  // each other into a conflict.
  const chains = useRef(new Map<string, Promise<unknown>>());
  // The value the last queued write for a cell will leave on the server.
  const queued = useRef(new Map<string, unknown>());
  const refresh = useCallback(
    () =>
      qc.invalidateQueries({
        queryKey: [...collectionKeys.all(wsId), collectionId],
      }),
    [qc, wsId, collectionId],
  );
  const refreshAll = useCallback(
    () => qc.invalidateQueries({ queryKey: collectionKeys.all(wsId) }),
    [qc, wsId],
  );

  const enqueue = useCallback(
    <Result,>(key: string, run: () => Promise<Result>) => {
      const previous = chains.current.get(key) ?? Promise.resolve();
      const next = previous.catch(() => undefined).then(run);
      chains.current.set(key, next);
      void next
        .finally(() => {
          if (chains.current.get(key) === next) {
            chains.current.delete(key);
            queued.current.delete(key);
            void refresh();
          }
        })
        .catch(() => undefined);
      return next;
    },
    [refresh],
  );

  const setField = useCallback(
    (record: CollectionRecord, fieldId: string, value: unknown, expectedValue?: unknown) => {
      const key = `${record.id}:${fieldId}`;
      const expected = queued.current.has(key)
        ? queued.current.get(key)
        : expectedValue === undefined ? (record.fields[fieldId] ?? null) : expectedValue;
      queued.current.set(key, value ?? null);
      patchCachedRecord(qc, wsId, collectionId, record.id, (current) => {
        const fields = { ...current.fields };
        if (value === undefined || value === null) delete fields[fieldId];
        else fields[fieldId] = value;
        return { ...current, fields };
      });
      const write = (): Promise<unknown> =>
        enqueue(key, () =>
          api.setCollectionRecordField(
            collectionId,
            record.id,
            fieldId,
            value ?? null,
            expected,
          ),
        ).catch(async (error: unknown) => {
          void refresh();
          if (!(error instanceof ApiError) || error.status !== 409) {
            toast.error(errorMessage(error));
            return;
          }
          // Someone else changed this cell first. Keep the user's value in
          // the toast so it can be written over the current one on purpose.
          const latest = await api
            .listCollectionRecords(collectionId, { record_id: record.id }, null, undefined, wsId)
            .then((page) => page.records[0])
            .catch(() => undefined);
          toast.error(t(($) => $.cortex_table.conflict_title), {
            description: t(($) => $.cortex_table.conflict_current, {
              value: describeValue(fieldId, latest?.fields[fieldId]),
            }),
            action: latest
              ? {
                  label: t(($) => $.cortex_table.conflict_overwrite, {
                    value: describeValue(fieldId, value),
                  }),
                  onClick: () => void setFieldRef.current(latest, fieldId, value),
                }
              : undefined,
          });
        });
      return write();
    },
    [qc, wsId, collectionId, enqueue, refresh, describeValue, t],
  );
  const setDate = useCallback(async (record: CollectionRecord, fieldId: string, value: string | null, reminder: CollectionDateReminder | null) => {
    const saved = await enqueue(`${record.id}:${fieldId}`, () => api.setCollectionRecordField(collectionId, record.id, fieldId, value, record.fields[fieldId] ?? null, { config: reminder, expected_key: record.reminders?.[fieldId]?.key ?? "" }));
    patchCachedRecord(qc, wsId, collectionId, record.id, () => saved);
    await refresh();
  }, [collectionId, enqueue, qc, wsId, refresh]);
  const setFieldRef = useRef(setField);
  setFieldRef.current = setField;

  const setTitle = useCallback(
    (record: CollectionRecord, title: string) => {
      const base = record.title;
      if (title === base) return Promise.resolve();
      patchCachedRecord(qc, wsId, collectionId, record.id, (current) => ({
        ...current,
        title,
      }));
      return enqueue(`${record.id}:title`, () =>
        api.updateCollectionRecord(collectionId, record.id, title, base),
      ).catch((error: unknown) => {
        toast.error(errorMessage(error));
        void refresh();
      });
    },
    [qc, wsId, collectionId, enqueue, refresh],
  );

  // Relation cells are edges with their own endpoints, not values. The server
  // answers with the record as it now stands; only its links and revision are
  // taken from that, so a value edit still in flight on the same row keeps its
  // optimistic state.
  const applyLinks = useCallback(
    (updated: CollectionRecord) => {
      patchCachedRecord(qc, wsId, collectionId, updated.id, (current) => ({
        ...current,
        links: updated.links,
        revision: Math.max(current.revision, updated.revision),
      }));
      // The paired table can also be open in another tab.
      void refreshAll();
      // The other side lists what points at it.
      void qc.invalidateQueries({ queryKey: collectionKeys.backlinks(wsId) });
    },
    [qc, wsId, collectionId, refreshAll],
  );
  // Both resolve to whether the write landed; a failure has already been shown.
  const linkWrite = useCallback(
    (key: string, write: () => Promise<CollectionRecord>) =>
      enqueue(key, () => write().then(applyLinks))
        .then(() => true)
        .catch((error: unknown) => {
          toast.error(errorMessage(error));
          void refresh();
          return false;
        }),
    [enqueue, applyLinks, refresh],
  );
  const linkRecord = useCallback(
    (recordId: string, fieldId: string, toId: string) =>
      linkWrite(`${recordId}:${fieldId}`, () =>
        api.linkCollectionRecord(collectionId, recordId, fieldId, toId),
      ),
    [collectionId, linkWrite],
  );
  const unlinkRecord = useCallback(
    (recordId: string, fieldId: string, linkId: string) =>
      linkWrite(`${recordId}:${fieldId}`, () =>
        api.unlinkCollectionRecord(collectionId, recordId, linkId),
      ),
    [collectionId, linkWrite],
  );

  const createRecord = useMutation({
    mutationFn: ({
      title,
      fields,
      parentId,
    }: {
      title: string;
      fields?: Record<string, unknown>;
      parentId?: string;
    }) => api.createCollectionRecord(collectionId, title, fields, parentId),
    onSuccess: () => refreshAll(),
    onError: (error) => toast.error(errorMessage(error)),
  });

  const deleteRecord = useMutation({
    mutationFn: (recordId: string) =>
      api.deleteCollectionRecord(collectionId, recordId),
    onSuccess: () => refreshAll(),
    onError: (error) => toast.error(errorMessage(error)),
  });

  const restoreRecord = useMutation({
    mutationFn: (recordId: string) =>
      api.restoreCollectionRecord(collectionId, recordId),
    onSuccess: () => refreshAll(),
    onError: (error) => toast.error(errorMessage(error)),
  });

  const createField = useMutation({
    mutationFn: (field: Parameters<typeof api.createCollectionField>[1]) =>
      api.createCollectionField(collectionId, field),
    onSuccess: () => refreshAll(),
  });

  const moveRecord = useMutation({
    mutationFn: ({ recordId, targetId, placement }: { recordId: string; targetId: string; placement: "before" | "after" }) =>
      api.moveCollectionRecord(collectionId, recordId, targetId, placement),
    onSuccess: () => refresh(),
    onError: (error) => toast.error(errorMessage(error)),
  });

  const addOption = useCallback(async (fieldId: string, name: string) => {
    const field = await api.addCollectionFieldOption(collectionId, fieldId, name);
    const option = field.config.options.find((item) => item.name.toLowerCase() === name.trim().toLowerCase());
    if (!option) throw new Error("Invalid option response");
    await refresh();
    return option.id;
  }, [collectionId, refresh]);

  const deleteOption = useCallback(async (fieldId: string, optionId: string) => {
    await api.deleteCollectionFieldOption(collectionId, fieldId, optionId);
    await refresh();
  }, [collectionId, refresh]);

  const updateField = useMutation({
    mutationFn: ({
      fieldId,
      patch,
    }: {
      fieldId: string;
      patch: CollectionFieldPatch;
    }) => api.updateCollectionField(collectionId, fieldId, patch),
    onSuccess: () => refresh(),
  });

  const renameCollection = useMutation({
    mutationFn: (name: string) => api.updateCollection(collectionId, { name }),
    onSuccess: () => refreshAll(),
    onError: (error) => toast.error(errorMessage(error)),
  });

  // The title column is not a catalog field: its label is stored on the table.
  const renameTitleColumn = useMutation({
    mutationFn: (titleName: string) =>
      api.updateCollection(collectionId, { title_name: titleName }),
    onSuccess: () => refreshAll(),
  });

  return {
    setField,
    setDate,
    setTitle,
    linkRecord,
    unlinkRecord,
    createRecord,
    deleteRecord,
    restoreRecord,
    createField,
    moveRecord,
    addOption,
    deleteOption,
    updateField,
    renameCollection,
    renameTitleColumn,
    refresh,
  };
}

export type CollectionCommands = ReturnType<typeof useCollectionCommands>;
