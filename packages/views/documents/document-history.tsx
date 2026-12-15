"use client";

import { useId, useState } from "react";
import {
  useInfiniteQuery,
  useIsFetching,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { ArrowLeft } from "@multica/ui/icons";
import { api, ApiError, errorCode } from "@multica/core/api";
import { documentKeys } from "@multica/core/documents";
import { useAuthStore } from "@multica/core/auth";
import { useActiveDocumentDraftBody, useDocumentDraftPresence } from "@multica/core/documents/session";
import { documentFormat } from "@multica/core/documents/source";
import {
  issueAttachmentsOptions,
  issueKeys,
} from "@multica/core/issues/queries";
import { useActorName } from "@multica/core/workspace/hooks";
import type { Issue } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import { Switch } from "@multica/ui/components/ui/switch";
import { cn } from "@multica/ui/lib/utils";
import { useDocumentReadDenied } from "./document-read-denied";
import { plantUMLPreviewKey } from "./document-render-context";
import { DocumentContent } from "./document-content";
import { DocumentVersionComparison } from "./document-version-comparison";
import { useT } from "../i18n";

// One controller connects the rail selection to the page preview. Server data
// stays in Query; browsing history never replaces the live editor's draft.
export function useDocumentHistory(issue: Issue | undefined, enabled: boolean, memoryDraft = false) {
  const qc = useQueryClient();
  const [selected, setSelected] = useState<number | null>(null);
  const [compare, setCompare] = useState(false);
  const [rightSelected, setRightSelected] = useState<number | null>(null);
  const [restoreRevision, setRestoreRevision] = useState<number | null>(null);
  const wsId = issue?.workspace_id ?? "";
  const id = issue?.id ?? "";
  const actorId = useAuthStore((state) => state.user?.id ?? "");
  const hasDraft = useDocumentDraftPresence({ actorId, workspaceId: wsId, documentId: id }) || memoryDraft;
  const versionsKey = ["documents", wsId, "versions", id] as const;
  const versions = useInfiniteQuery({
    queryKey: versionsKey,
    initialPageParam: undefined as number | undefined,
    queryFn: ({ pageParam }) => api.listDocumentVersions(id, wsId, pageParam),
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    enabled: enabled && !!id,
    retry: false,
  });
  const rows = versions.data?.pages.flatMap((page) => page.versions) ?? [];
  const current = selected ?? rows[0]?.version;
  const snapshot = useQuery({
    queryKey: ["documents", wsId, "version", id, current],
    queryFn: () => api.getDocumentVersion(id, current!, wsId),
    enabled: enabled && !!id && current !== undefined,
    retry: false,
  });
  const rightVersion = rightSelected ?? rows[0]?.version;
  const rightSnapshot = useQuery({
    queryKey: ["documents", wsId, "version", id, rightVersion],
    queryFn: () => api.getDocumentVersion(id, rightVersion!, wsId),
    enabled: enabled && compare && !!id && rightVersion !== undefined,
    retry: false,
  });
  const listDenied = useDocumentReadDenied(versions.error);
  const previewDenied = useDocumentReadDenied(snapshot.error);
  const comparisonDenied = useDocumentReadDenied(rightSnapshot.error);
  const denied = listDenied || previewDenied || (compare && comparisonDenied);
  // A later successful refresh must not reactivate an old confirmation.
  if ((denied || versions.isRefetchError || memoryDraft) && restoreRevision !== null) setRestoreRevision(null);
  const restore = useMutation({
    mutationFn: () =>
      api.restoreDocumentVersion(id, current!, restoreRevision!, 1),
    onError: async (error) => {
      // A lost response can follow a committed restore. Reconcile reads without replaying the write.
      if (error instanceof ApiError && errorCode(error) !== "document_conflict") return;
      setRestoreRevision(null);
      await Promise.all([
        qc.invalidateQueries({ queryKey: issueKeys.detail(wsId, id) }),
        qc.invalidateQueries({ queryKey: versionsKey }),
      ]);
    },
    onSuccess: async (updated) => {
      qc.setQueryData(issueKeys.detail(wsId, id), updated);
      await qc.invalidateQueries({ queryKey: documentKeys.all(wsId) });
      setRestoreRevision(null);
      setSelected(null);
    },
  });
  return {
    versions,
    denied, listDenied,
    rows,
    current,
    snapshot,
    rightSnapshot, rightVersion, setRightSelected,
    restore,
    compare,
    setCompare,
    hasDraft, memoryDraft,
    formatSupported: [0, 1].includes(documentFormat(snapshot.data?.body ?? "")) && [0, 1].includes(documentFormat(issue?.description ?? "")),
    latest: rows[0]?.version === current,
    confirming: restoreRevision !== null,
    beginRestore: () => {
      restore.reset();
      setRestoreRevision(issue?.revision ?? 1);
    },
    cancelRestore: () => setRestoreRevision(null),
    select: (version: number) => {
      setSelected(version);
      setRestoreRevision(null);
      restore.reset();
    },
  };
}
export type DocumentHistoryState = ReturnType<typeof useDocumentHistory>;

export function DocumentVersionList({
  history,
}: {
  history: DocumentHistoryState;
}) {
  const { t } = useT("issues");
  const { getActorName } = useActorName();
  const { versions, rows, current, compare, setCompare } = history;
  const olderVersionsErrorId = useId();
  const listLoadFailed = versions.isLoadingError || versions.isRefetchError;
  if (history.listDenied) return <p role="alert">{versions.error?.message}</p>;

  function versionOptions(selected: number | undefined) {
    const numbers = rows.map((row) => row.version);
    // A new save can push the selected snapshot past the last loaded page.
    // Without a matching option, the browser displays the newest version.
    if (selected !== undefined && !numbers.includes(selected)) numbers.push(selected);
    return numbers.map((version) => (
      <option key={version} value={version}>
        {t(($) => $.deliverables.version_short, { version })}
      </option>
    ));
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <label className="flex shrink-0 cursor-pointer items-center justify-between gap-3 border-b px-3 py-3 text-caption">
        {t(($) => $.document_history.compare_versions)}
        <Switch
          size="sm"
          checked={compare}
          onCheckedChange={setCompare}
          disabled={!history.snapshot.data}
        />
      </label>
      {compare && <div className="space-y-2 p-3">
        <label className="block text-caption">{t(($) => $.document_history.left_version)}
          <select aria-label={t(($) => $.document_history.left_version)} disabled={history.restore.isPending} className="w-full rounded-md border bg-background p-2" value={current ?? ""} onChange={(event) => history.select(Number(event.target.value))}>
            {versionOptions(current)}
          </select>
        </label>
        <label className="block text-caption">{t(($) => $.document_history.right_version)}
          <select aria-label={t(($) => $.document_history.right_version)} disabled={history.restore.isPending} className="w-full rounded-md border bg-background p-2" value={history.rightVersion ?? ""} onChange={(event) => history.setRightSelected(Number(event.target.value))}>
            {versionOptions(history.rightVersion)}
          </select>
        </label>
      </div>}
      {listLoadFailed && (
        <div className="shrink-0 space-y-2 border-b p-3">
          <p role="alert" className="text-caption text-destructive">
            {t(($) => versions.isLoadingError
              ? $.document_history.list_failed
              : $.document_history.stale_versions)}
          </p>
          <Button
            variant="outline"
            size="sm"
            disabled={versions.isFetching}
            onClick={() => void versions.refetch()}
          >
            {t(($) => $.document_history.refresh_versions)}
          </Button>
        </div>
      )}
      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-3">
        {versions.isLoading && (
          <p role="status" className="text-caption">
            {t(($) => $.cortex_docs.loading)}
          </p>
        )}
        {versions.isSuccess && rows.length === 0 && (
          <p className="text-caption text-muted-foreground">
            {t(($) => $.cortex_docs.no_versions)}
          </p>
        )}
        {rows.map((row) => (
          <button
            key={row.version}
            type="button"
            aria-pressed={row.version === current}
            disabled={history.restore.isPending}
            onClick={() => history.select(row.version)}
            className={cn(
              "w-full space-y-1 rounded-md border px-3 py-3 text-left text-body",
              row.version === current
                ? "border-brand bg-brand/10 hover:bg-brand/15"
                : "border-transparent hover:bg-accent",
            )}
          >
            <span className="block font-medium">
              {`v${row.version}`} · {new Date(row.created_at).toLocaleString()}
            </span>
            <span className="block truncate text-caption text-muted-foreground">
              {row.actor_id
                ? getActorName(row.actor_type, row.actor_id)
                : t(($) => $.cortex_docs.history_baseline)}
            </span>
            <span className="block text-caption">
              {row.action === "restore"
                ? t(($) => $.cortex_docs.restored_from, {
                    version: row.restored_from,
                  })
                : row.action === "baseline"
                  ? t(($) => $.cortex_docs.history_baseline)
                  : row.action === "create"
                    ? t(($) => $.cortex_docs.version_created)
                    : t(($) => $.cortex_docs.version_edited)}
            </span>
          </button>
        ))}
      </div>
      {versions.hasNextPage && (
        <div className="shrink-0 space-y-1 border-t px-3 py-2">
          {versions.isFetchNextPageError && (
            <p id={olderVersionsErrorId} role="alert" className="text-caption text-destructive">
              {t(($) => $.document_history.older_versions_failed)}
            </p>
          )}
          <Button
            variant="ghost"
            size="sm"
            aria-describedby={versions.isFetchNextPageError ? olderVersionsErrorId : undefined}
            disabled={versions.isFetchingNextPage || versions.isRefetchError}
            onClick={() => void versions.fetchNextPage()}
          >
            {t(($) => $.cortex_docs.more_versions)}
          </Button>
        </div>
      )}
    </div>
  );
}

export function DocumentVersionPreview({
  issue,
  history,
  onClose,
}: {
  issue: Issue;
  history: DocumentHistoryState;
  onClose: () => void;
}) {
  const { t } = useT("issues");
  const actorId = useAuthStore((state) => state.user?.id ?? "");
  const activeDraft = useActiveDocumentDraftBody({
    actorId,
    workspaceId: issue.workspace_id,
    documentId: issue.id,
  });
  const rendering = useIsFetching({
    queryKey: plantUMLPreviewKey(actorId, issue.workspace_id, issue.id),
  }) > 0;
  const { data: attachments } = useQuery(issueAttachmentsOptions(issue.id));
  const { snapshot, rightSnapshot, restore, compare, latest, hasDraft, confirming } = history;
  const previewLoadFailed = !history.denied && snapshot.isLoadingError;
  const rightLoadFailed = compare && !history.denied && rightSnapshot.isLoadingError;
  const retrySnapshot = previewLoadFailed ? snapshot : rightLoadFailed ? rightSnapshot : null;
  const previewError = (previewLoadFailed ? null : snapshot.error)
    ?? restore.error
    ?? (compare && !rightLoadFailed ? rightSnapshot.error : null);
  let errorMessage = previewError?.message;
  if (restore.error && previewError === restore.error) {
    if (!(restore.error instanceof ApiError)) {
      errorMessage = t(($) => $.cortex_docs.restore_unconfirmed);
    } else if (errorCode(restore.error) === "document_conflict") {
      errorMessage = t(($) => $.cortex_docs.restore_conflict);
    }
  }
  return (
    <section
      aria-label={t(($) => $.cortex_docs.version_preview)}
      className="@container flex min-h-0 flex-1 flex-col"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
        <Button
          variant="ghost"
          size="sm"
          disabled={restore.isPending}
          onClick={onClose}
        >
          <ArrowLeft />
          {t(($) => $.cortex_docs.back_to_document)}
        </Button>
        <Button
          size="sm"
          disabled={confirming || history.denied || history.versions.isRefetchError || !snapshot.data || latest || hasDraft || restore.isPending || !history.formatSupported}
          onClick={history.beginRestore}
        >
          {t(($) => $.cortex_docs.restore_version)}
        </Button>
        {hasDraft && (
          <p className="w-full text-caption text-muted-foreground">
            {history.memoryDraft
              ? t(($) => $.document_editing.unsaved_blocks_restore)
              : activeDraft !== undefined
              ? t(($) => $.cortex_docs.unsaved_blocks_transition)
              : t(($) => $.cortex_docs.local_drafts_block_restore)}
          </p>
        )}
      </div>
      {confirming && !history.denied && (
        <div className="space-y-2 border-b px-4 py-3">
          <p className="text-body">
            {t(($) => $.cortex_docs.restore_consequence)}
          </p>
          {rendering && <p role="status" className="text-caption text-muted-foreground">{t(($) => $.native_diagram.render_pending)}</p>}
          <div className="flex gap-2">
            <Button
              size="sm"
              disabled={restore.isPending || rendering || hasDraft || !history.formatSupported}
              onClick={() => restore.mutate()}
            >
              {t(($) => $.cortex_docs.confirm_restore)}
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={restore.isPending}
              onClick={history.cancelRestore}
            >
              {t(($) => $.cortex_docs.cancel_sharing)}
            </Button>
          </div>
        </div>
      )}
      {retrySnapshot && (
        <div role="alert" className="flex flex-wrap items-center gap-2 px-4 py-2">
          <p className="text-caption text-destructive">
            {t(($) => previewLoadFailed
              ? $.document_history.preview_failed
              : $.document_history.right_version_failed)}
          </p>
          <Button
            variant="outline"
            size="sm"
            disabled={retrySnapshot.isFetching}
            onClick={() => void retrySnapshot.refetch()}
          >
            {t(($) => previewLoadFailed
              ? $.document_history.retry_preview
              : $.document_history.retry_right_version)}
          </Button>
        </div>
      )}
      {previewError && (
        <p role="alert" className="px-4 py-2 text-caption text-destructive">
          {errorMessage}
        </p>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div
          className={cn(
            "mx-auto w-full space-y-6 px-4 py-8 md:px-8",
            compare
              ? "max-w-[1400px]"
              : "max-w-[784px]",
          )}
        >
          {!history.denied && (snapshot.data ? (
            compare ? rightSnapshot.data ? <DocumentVersionComparison
              left={snapshot.data} right={rightSnapshot.data}
              documentId={issue.id} workspaceId={issue.workspace_id} attachments={attachments}
            /> : rightSnapshot.isLoading && (
              <p role="status">{t(($) => $.cortex_docs.loading)}</p>
            ) : <article className="min-w-0">
              <p className="mb-3 text-caption text-muted-foreground">{t(($) => $.deliverables.version_short, { version: snapshot.data.version })} · {new Date(snapshot.data.created_at).toLocaleString()}</p>
              <h1 className="mb-4 break-words text-title-lg font-semibold">{snapshot.data.title}</h1>
              <DocumentContent content={snapshot.data.body} documentId={issue.id} workspaceId={issue.workspace_id} historyVersion={snapshot.data.version} snapshot={snapshot.data} attachments={attachments} />
            </article>
          ) : (
            !snapshot.error && !history.versions.isLoadingError && (
              <p role="status">
                {t(($) =>
                  history.versions.isSuccess && history.rows.length === 0
                    ? $.cortex_docs.no_versions
                    : $.cortex_docs.loading,
                )}
              </p>
            )
          ))}
        </div>
      </div>
    </section>
  );
}
