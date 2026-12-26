"use client";

import { markDocumentEvent } from "@multica/core/documents/performance";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUp,
  FilePlus,
  FileText,
  Link2,
  MoreHorizontal,
  Pin,
  PinOff,
  Plus,
  Star,
  Trash2,
} from "@multica/ui/icons";
import { api } from "@multica/core/api";
import { useAuthStore } from "@multica/core/auth";
import { documentReadingKey, emptyDocumentReading, updateDocumentReading, useDocumentReading } from "@multica/core/documents/reading";
import { DocumentActionContext } from "./document-render-context";
import { parseDocumentView } from "./document-view-source";
import { documentContentKey, useActiveDocumentDraftBody, useDocumentDraftPresence, useDocumentEditorGuard } from "@multica/core/documents/session";
import { useDocumentReadDenied, useDocumentAccessError } from "./document-read-denied";
import {
  documentAccessOptions,
  documentKeys,
  documentPath,
  documentTreeOptions,
  useDocumentPreferences,
} from "@multica/core/documents";
import {
  issueDetailOptions,
  issueTimelineOptions,
} from "@multica/core/issues/queries";
import { useCurrentWorkspace, useWorkspacePaths } from "@multica/core/paths";
import { useActorName } from "@multica/core/workspace/hooks";
import { DocumentBreadcrumb } from "./document-breadcrumb";
import { downloadSource, UnsavedDocumentContext, type UnsavedDocument } from "./document-draft-recovery";
import { DocumentSharing } from "./document-sharing";
import { DocumentExport } from "./document-export";
import { DocumentVersionPreview, useDocumentHistory } from "./document-history";
import type { Issue } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@multica/ui/components/ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@multica/ui/components/ui/dropdown-menu";
import { cn } from "@multica/ui/lib/utils";
import { ActorAvatar } from "../common/actor-avatar";
import { DocumentNavigator } from "../cortex";
import {
  useCreateDocument,
  useDocumentCommand,
} from "../cortex/use-document-commands";
import { useIssueActions } from "../issues/actions/use-issue-actions";
import { DeleteIssueConfirmModal } from "../modals/delete-issue-confirm";
import { IssueDetail, IssueDetailSkeleton } from "../issues/components/issue-detail";
import { AppLink, useNavigation } from "../navigation";
import { useT, useTimeAgo } from "../i18n";
import { DocumentRail, type DocumentRailTab } from "./document-rail";
import {
  documentLifecycle,
  incomingReferences,
  parseOutline,
  type DocumentLifecycle,
} from "./document-structure";

const emptyIds: string[] = [];

// Storage failures must survive route and editor unmounts, but never a page reload.
const memoryDrafts = new Map<string, UnsavedDocument>();
export function DocumentsPage({ documentId, web = false, verifying = false }: { documentId?: string; web?: boolean; verifying?: boolean }) {
  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      {!verifying && <DocumentNavigator activeDocumentId={documentId} />}
      {documentId ? (
        <DocumentView key={documentId} documentId={documentId} web={web} verifying={verifying} />
      ) : (
        <DocumentsEmptyState />
      )}
    </div>
  );
}

function DocumentsEmptyState() {
  const { t } = useT("issues");
  const ws = useCurrentWorkspace();
  const creator = useCreateDocument(ws?.id ?? "");
  return (
    <main className="hidden min-w-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center md:flex">
      <FileText className="size-8 text-muted-foreground" aria-hidden />
      <h1 className="text-title-sm font-medium">
        {t(($) => $.cortex_docs.empty_title)}
      </h1>
      <Button
        disabled={creator.isPending || !ws}
        aria-busy={creator.isPending}
        onClick={() => void creator.create({}).catch(() => undefined)}
      >
        <Plus />
        {t(($) => $.cortex_docs.new_document)}
      </Button>
      {creator.error && (
        <p role="alert" className="text-caption text-destructive">
          {creator.error.message}
        </p>
      )}
    </main>
  );
}

const LIFECYCLE_DOT: Record<DocumentLifecycle, string> = {
  draft: "bg-muted-foreground/60",
  reviewing: "bg-info",
  published: "bg-success",
};
const LIFECYCLE_CHIP: Record<DocumentLifecycle, string> = {
  draft: "bg-muted text-muted-foreground",
  reviewing: "bg-info/10 text-info",
  published: "bg-success/10 text-success",
};

function DocumentView({ documentId, web, verifying }: { documentId: string; web: boolean; verifying: boolean }) {
  useLayoutEffect(() => { markDocumentEvent("route-commit"); }, []);
  const { t } = useT("issues");
  const ws = useCurrentWorkspace();
  const wsId = ws?.id ?? "";
  const paths = useWorkspacePaths();
  const navigation = useNavigation();
  const queryClient = useQueryClient();
  const timeAgo = useTimeAgo();
  const { getActorName } = useActorName();
  const { data: documents = [] } = useQuery({
    ...documentTreeOptions(wsId), enabled: !!wsId && !verifying,
  });
  const { data: issue, isError: issueError } = useQuery({
    ...issueDetailOptions(wsId, documentId), enabled: !verifying,
  });
  const accessQuery = useQuery(
    documentAccessOptions(wsId, documentId, !verifying),
  );
  // The editor owns the content query. A second observer with a disabled
  // query function can interfere with the editor's refresh after a restore.
  const subscribe = useCallback((notify: () => void) => queryClient.getQueryCache().subscribe(notify), [queryClient]);
  const contentError = useSyncExternalStore(subscribe, () =>
    queryClient.getQueryState(documentContentKey(wsId, documentId))?.error, () => null);
  const contentDenied = useDocumentReadDenied(contentError);
  const { data: access } = accessQuery;
  const { denied: accessDenied, unavailable: accessError } = useDocumentAccessError(documentId, accessQuery);
  useEffect(() => {
    // Offline deletion can miss the socket event and leave a stale title
    // in the navigator until its next periodic refresh.
    if (web || !wsId || (!accessDenied && !contentDenied)) return;
    void queryClient.invalidateQueries({ queryKey: documentKeys.tree(wsId), exact: true });
    if (contentDenied && !accessDenied) {
      void queryClient.invalidateQueries({ queryKey: documentAccessOptions(wsId, documentId).queryKey, exact: true });
    }
  }, [accessDenied, contentDenied, web, wsId, documentId, queryClient]);
  const { data: timeline = [] } = useQuery(issueTimelineOptions(documentId));
  const actions = useIssueActions(issue ?? null);
  const command = useDocumentCommand(wsId);
  const creator = useCreateDocument(wsId);
  const [tab, setTab] = useState<DocumentRailTab>("outline");
  const historyOpen = tab === "versions" && access?.can_edit === true;
  const visit = useDocumentPreferences((state) => state.visit);
  const favorites = useDocumentPreferences(
    (state) => state.favorites[wsId] ?? emptyIds,
  );
  const toggleFavorite = useDocumentPreferences(
    (state) => state.toggleFavorite,
  );
  const actorId = useAuthStore((state) => state.user?.id ?? "");
  const draftScope = useMemo(
    () => ({ actorId, workspaceId: wsId, documentId }),
    [actorId, wsId, documentId],
  );
  const warningId = useId();
  const { locked: editorChanged, concealed, canRead } = useDocumentEditorGuard(actorId, issueError || accessError);
  const [discarding, setDiscarding] = useState<UnsavedDocument | null>(null);
  const [unsaved, dispatchUnsaved] = useReducer(
    (drafts: UnsavedDocument[], draft: UnsavedDocument | { discard: UnsavedDocument }) =>
      "discard" in draft
        ? drafts.filter((item) => item !== draft.discard)
        : [draft, ...drafts.filter((item) => item.scope !== draft.scope || item.id !== draft.id)],
    web ? Array.from(memoryDrafts.values()) : [],
  );
  const keepUnsaved = useCallback((item: UnsavedDocument | { discard: UnsavedDocument }) => {
    if (web) {
      const draft = "discard" in item ? item.discard : item;
      const key = draft.scope + ":" + draft.id;
      if ("discard" in item) memoryDrafts.delete(key);
      else memoryDrafts.set(key,draft);
    }
    dispatchUnsaved(item);
  }, [web]);
  const readingScope = documentReadingKey(draftScope);
  const pageDrafts = unsaved.filter((draft) => draft.scope === readingScope);
  const allowDialogs = !verifying && !concealed && !editorChanged && !issueError && !accessError;
  const history = useDocumentHistory(issue, historyOpen && allowDialogs, pageDrafts.length > 0);
  const hasDraft = useDocumentDraftPresence(draftScope) || pageDrafts.length > 0;
  const draftBody = useActiveDocumentDraftBody(draftScope);
  useEffect(() => {
    if (wsId) visit(wsId, documentId);
  }, [documentId, wsId, visit]);

  const trail = documentPath(documents, documentId);
  const children = documents.filter(
    (doc) => doc.parent_issue_id === documentId,
  );
  const incoming = useMemo(
    () => incomingReferences(documents, documentId),
    [documents, documentId],
  );
  const incomingCount = incoming.reduce((sum, entry) => sum + entry.count, 0);
  const commentCount = timeline.filter(
    (entry) => entry.type === "comment",
  ).length;
  const favorite = favorites.includes(documentId);
  const lifecycle = issue ? documentLifecycle(issue) : "draft";
  const canManage = access?.can_manage === true;
  const body = (access?.can_edit ? draftBody : undefined) ?? issue?.description ?? "";
  const reading = useDocumentReading((state) => state.views[readingScope] ?? emptyDocumentReading);
  const readOnly = access?.can_edit !== true;
  const unavailable = !issue || issueError || accessError;
  const documentSource = useMemo(() => {
    if (unavailable) return undefined;
    try { return parseDocumentView(body, readingScope, readOnly); }
    catch { return undefined; }
  }, [body, readingScope, readOnly, unavailable]);
  const headings = documentSource?.headings ?? [];
  const headingIds = headings.flatMap(({ id }) => id ? [id] : []);

  const moveTarget = useMemo(() => {
    if (!issue || !canManage) return null;
    const siblings = documents.filter(
      (item) =>
        item.parent_issue_id === issue.parent_issue_id &&
        item.project_id === issue.project_id,
    );
    const index = siblings.findIndex((item) => item.id === issue.id);
    const previous = siblings[index - 1];
    if (!previous) return null;
    const before = siblings[index - 2];
    return {
      beforeId: previous.id,
      position: before
        ? (before.position + previous.position) / 2
        : previous.position - 1,
    };
  }, [canManage, documents, issue]);

  // A queued command or late response belongs to the visit that started it.
  // Reauthorizing the same document must never revive the old operation.
  const visitScope = useMemo(() => ({ draftScope, allowed: allowDialogs, revision: access?.revision }),
    [draftScope, allowDialogs, access?.revision]);
  const [deleteVisit, setDeleteVisit] = useState<typeof visitScope | null>(null);
  const live = useRef<typeof visitScope | null>(null);
  useLayoutEffect(() => {
    live.current = visitScope;
    return () => { live.current = null; };
  }, [visitScope]);
  const canAct = () => live.current === visitScope && allowDialogs && canRead(documentId);
  const canManageNow = () => canManage && canAct();

  const moveUp = () => {
    if (!issue || !moveTarget || !canManageNow()) return;
    command.mutate({
      current: canManageNow,
      run: () => api.moveDocument(
        issue.id,
        issue.parent_issue_id,
        moveTarget.position,
        moveTarget.beforeId,
      ),
    });
  };
  const scrollToDiscussion = () =>
    document
      .querySelector("[data-document-discussion]")
      ?.scrollIntoView({ behavior: "smooth", block: "start" });

  const lifecycleLabel =
    access?.scope === "workspace"
      ? t(($) => $.cortex_docs.workspace_share)
      : access?.scope === "project"
        ? t(($) => $.cortex_docs.project_share)
        : access?.collaborators.length || (access && !access.can_manage)
          ? t(($) => $.cortex_docs.only_collaborators)
          : t(($) => $.cortex_docs.owner_only);
  const primaryAction =
    allowDialogs && access && canManage ? (
      <DocumentSharing
        id={documentId}
        wsId={wsId}
        access={access}
        canRead={canRead}
        disabled={hasDraft}
      />
    ) : null;
  if (editorChanged) {
    return <main className="min-w-0 flex-1 p-8"><p role="alert">{t(($) => $.document_editing.editor_changed)}</p></main>;
  }
  // Keep both kinds of draft in place while access is unresolved. A local
  // account match alone does not authorize reading or discarding the source.
  const unsavedDownload = issue && access && !contentDenied && actorId && wsId && pageDrafts.length > 0 && (
    <div role="alert" className="max-h-40 shrink-0 space-y-2 overflow-y-auto border-l-2 border-destructive bg-muted p-3 text-caption">
      <p id={warningId}>{t(($) => $.document_editing.unsaved_download)}</p>
      {pageDrafts.map((draft) => {
        const timeId = warningId + "-" + draft.id;
        return (
          <div key={draft.id} className="flex flex-wrap items-center gap-2">
            <span id={timeId}>{new Date(draft.updatedAt).toLocaleString()}</span>
            <Button
              variant="outline"
              size="sm"
              aria-describedby={warningId + " " + timeId}
              onClick={() => { if (canRead(documentId)) downloadSource(draft.body); }}
            >
              {t(($) => $.document_editing.download_source)}
            </Button>
            {discarding === draft ? (
              <>
                <Button size="sm" variant="destructive" aria-describedby={warningId + " " + timeId}
                  onClick={() => { if (!canRead(documentId)) return; keepUnsaved({ discard: draft }); setDiscarding(null); }}>
                  {t(($) => $.document_editing.confirm_discard)}
                </Button>
                <Button size="sm" variant="outline" onClick={() => setDiscarding(null)}>
                  {t(($) => $.cortex_docs.cancel_sharing)}
                </Button>
              </>
            ) : (
              <Button size="sm" variant="ghost" aria-describedby={warningId + " " + timeId} onClick={() => setDiscarding(draft)}>
                {t(($) => $.document_editing.discard_unsaved)}
              </Button>
            )}
          </div>
        );
      })}
    </div>
  );
  if (issueError || accessError)
    return (
      <main inert={concealed} className={cn("min-w-0 flex-1 space-y-4 overflow-y-auto p-8", concealed && "invisible")}>
        <p role="alert">{t(($) => $.cortex_docs.document_unavailable)}</p>
      </main>
    );

  return (
    <DocumentActionContext.Provider value={allowDialogs ? canAct : null}>
    {deleteVisit === visitScope && allowDialogs && canManage && (
      <DeleteIssueConfirmModal
        data={{ issueId: documentId, onDeletedFallbackPath: paths.documents() }}
        current={canManageNow}
        onClose={() => setDeleteVisit(null)}
      />
    )}
    {verifying && <main role="status">{t($ => $.document_editing.verify_online)}</main>}
    <div inert={concealed || verifying} className={cn("flex min-h-0 min-w-0 flex-1 flex-col md:flex-row", concealed && "invisible", verifying && "hidden")} onKeyDown={(event) => {
      if (!historyOpen && !event.defaultPrevented && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        const find = event.currentTarget.querySelector<HTMLInputElement>("[data-document-find]");
        if (find) { event.preventDefault(); find.focus(); find.select(); }
      }
    }}>
      <main className="@container/document-pane flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex min-h-12 shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2">
          <DocumentBreadcrumb trail={trail} />
          {issue && (
            <span
              className={cn(
                "shrink-0 rounded-md px-2 py-0.5 text-caption font-medium",
                LIFECYCLE_CHIP[lifecycle],
              )}
            >
              {lifecycleLabel}
            </span>
          )}
          {primaryAction}
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  disabled={!issue}
                  aria-label={t(($) =>
                    actions.isPinned
                      ? $.detail.unpin_tooltip
                      : $.detail.pin_tooltip,
                  )}
                  aria-pressed={actions.isPinned}
                  className={cn(
                    "text-muted-foreground",
                    actions.isPinned && "bg-accent text-foreground",
                  )}
                  onClick={actions.togglePin}
                >
                  {actions.isPinned ? <PinOff /> : <Pin />}
                </Button>
              }
            />
            <TooltipContent side="bottom">
              {t(($) =>
                actions.isPinned
                  ? $.detail.unpin_tooltip
                  : $.detail.pin_tooltip,
              )}
            </TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={!issue}
                  className="text-muted-foreground"
                  onClick={() => void actions.copyLink()}
                >
                  <Link2 />
                  <span className="max-2xl:sr-only">
                    {t(($) => $.actions.copy_link)}
                  </span>
                </Button>
              }
            />
            <TooltipContent side="bottom" className="2xl:hidden">
              {t(($) => $.actions.copy_link)}
            </TooltipContent>
          </Tooltip>
          {allowDialogs && <DocumentExport documentId={documentId} workspaceId={wsId} canRead={canRead} />}
          {allowDialogs && <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground"
                  aria-label={t(($) => $.cortex_docs.more)}
                >
                  <MoreHorizontal />
                </Button>
              }
            />
            <DropdownMenuContent align="end" className="w-48">
              <DropdownMenuItem disabled={!headingIds.length || !!reading.query} onClick={() => updateDocumentReading(readingScope, { collapsed: headingIds })}>
                {t(($) => $.document_reading.collapse_all)}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!reading.collapsed.length || !!reading.query} onClick={() => updateDocumentReading(readingScope, { collapsed: [] })}>
                {t(($) => $.document_reading.expand_all)}
              </DropdownMenuItem>
              <DropdownMenuItem
                onClick={() => toggleFavorite(wsId, documentId)}
              >
                <Star className={cn(favorite && "fill-current")} />
                {t(($) =>
                  favorite ? $.cortex_docs.unfavorite : $.cortex_docs.favorite,
                )}
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!issue || !canManage || creator.isPending}
                onClick={() => {
                  if (issue && canManageNow())
                    void creator
                      .create({ parent: issue, current: canManageNow })
                      .catch(() => undefined);
                }}
              >
                <FilePlus />
                {t(($) => $.cortex_docs.add_child)}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!moveTarget} onClick={moveUp}>
                <ArrowUp />
                {t(($) => $.cortex_docs.move_up)}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabled={!issue || !canManage}
                onClick={() => { if (canManageNow()) setDeleteVisit(visitScope); }}
              >
                <Trash2 />
                {t(($) => $.cortex_docs.delete)}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>}
        </header>
        {unsavedDownload}
        {(command.error || creator.error) && (
          <p
            role="alert"
            className="border-b px-4 py-2 text-caption text-destructive"
          >
            {(command.error ?? creator.error)?.message}
          </p>
        )}
        {historyOpen && issue && (
          <DocumentVersionPreview
            key={readingScope}
            issue={issue}
            history={history}
            onClose={() => {
              history.cancelRestore();
              setTab("outline");
            }}
          />
        )}
        <div
          className={cn(
            "min-h-0 flex-1 flex-col",
            historyOpen ? "hidden" : "flex",
          )}
        >
          <UnsavedDocumentContext.Provider value={keepUnsaved}>
            {issue && access ? <IssueDetail
              issueId={documentId}
              documentSource={documentSource}
              variant="document"
              defaultSidebarOpen={false}
              onDelete={() => {
                void queryClient.invalidateQueries({
                  queryKey: documentKeys.all(wsId),
                });
                navigation.push(paths.documents());
              }}
              documentSlots={
                issue
                  ? {
                      beforeTitle: (
                        <div className="mb-3 flex items-center gap-2 text-caption text-muted-foreground">
                          <span className="inline-flex items-center gap-1.5">
                            <span
                              aria-hidden
                              className={cn(
                                "size-2 rounded-full",
                                LIFECYCLE_DOT[lifecycle],
                              )}
                            />
                            {lifecycleLabel}
                          </span>
                          <span aria-hidden>·</span>
                          <span className="rounded-sm bg-brand/10 px-1.5 py-0.5 font-mono text-micro text-brand">
                            {t(($) => $.cortex_docs.kind_doc)}
                          </span>
                        </div>
                      ),
                      afterTitle: (
                        <AuthorLine
                          issue={issue}
                          authorName={getActorName(
                            issue.creator_type,
                            issue.creator_id,
                          )}
                          edited={timeAgo(issue.updated_at)}
                          childCount={children.length}
                          referenceCount={incomingCount}
                          onReferences={() => setTab("backlinks")}
                        />
                      ),
                      afterBody:
                        children.length > 0 ? (
                          <ChildPages pages={children} />
                        ) : undefined,
                    }
                  : undefined
              }
            /> : <IssueDetailSkeleton sidebar={false} />}
          </UnsavedDocumentContext.Provider>
        </div>
      </main>
      {issue && access && (
        <DocumentRail
          readingScope={readingScope}
          body={body}
          headings={parseOutline(body, headings)}
          documents={documents}
          incoming={incoming}
          canEdit={access.can_edit}
          history={history}
          commentCount={commentCount}
          tab={tab}
          onTabChange={(nextTab) => {
            history.cancelRestore();
            setTab(nextTab);
          }}
          onJumpToComments={scrollToDiscussion}
        />
      )}
    </div>
    </DocumentActionContext.Provider>
  );
}

function AuthorLine({
  issue,
  authorName,
  edited,
  childCount,
  referenceCount,
  onReferences,
}: {
  issue: Issue;
  authorName: string;
  edited: string;
  childCount: number;
  referenceCount: number;
  onReferences: () => void;
}) {
  const { t } = useT("issues");
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-muted-foreground">
      <span className="inline-flex items-center gap-1.5">
        <ActorAvatar
          actorType={issue.creator_type}
          actorId={issue.creator_id}
          size="sm"
        />
        <span className="text-foreground">{authorName}</span>
      </span>
      <span aria-hidden>·</span>
      <span>{t(($) => $.cortex_docs.edited_ago, { time: edited })}</span>
      {childCount > 0 && (
        <>
          <span aria-hidden>·</span>
          <span>
            {t(($) => $.cortex_docs.child_count, { count: childCount })}
          </span>
        </>
      )}
      <span aria-hidden>·</span>
      <button
        type="button"
        className="text-brand hover:underline"
        onClick={onReferences}
      >
        {t(($) => $.cortex_docs.reference_count, { count: referenceCount })}
      </button>
    </div>
  );
}

function ChildPages({ pages }: { pages: Issue[] }) {
  const { t } = useT("issues");
  const paths = useWorkspacePaths();
  return (
    <section className="mt-10" aria-labelledby="document-child-pages">
      <h2
        id="document-child-pages"
        className="mb-2 text-caption font-medium text-muted-foreground"
      >
        {t(($) => $.cortex_docs.child_pages)}
      </h2>
      <ul className="divide-y rounded-lg border">
        {pages.map((page) => (
          <li key={page.id}>
            <AppLink
              href={paths.documentDetail(page.id)}
              className="flex items-center gap-2 px-3 py-2 text-body transition-colors hover:bg-accent/50"
            >
              <FileText className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">
                {page.title || t(($) => $.cortex_docs.untitled)}
              </span>
              <span
                aria-hidden
                className={cn(
                  "size-2 rounded-full",
                  LIFECYCLE_DOT[documentLifecycle(page)],
                )}
              />
            </AppLink>
          </li>
        ))}
      </ul>
    </section>
  );
}
