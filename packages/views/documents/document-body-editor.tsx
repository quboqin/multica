"use client";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { useAuthStore } from "@multica/core/auth";
import { useDocumentSession } from "@multica/core/documents/session";
import { DocumentSourceError } from "@multica/core/documents/source";
import type { Issue } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import { ContentEditor, type ContentEditorRef } from "../editor";
import { useT } from "../i18n";
import { appendExcalidrawImage, documentSceneAttachmentIds } from "@multica/core/documents/excalidraw";
import { DocumentAnchorPicker } from "./document-anchor-picker";
import { DocumentReplaceAction } from "./document-replace-action";
import { DocumentCopyAction } from "./document-copy-action";
import { DocumentReadingSurface } from "./document-reading-surface";
import { DocumentTranslation } from "./document-translation";
import { documentReadingKey } from "@multica/core/documents/reading";
import { useDocumentReadDenied } from "./document-read-denied";
import { DocumentContent } from "./document-content";
import { parseDocumentView } from "./document-view-source";
import { ensureDocumentHeadingIds } from "@multica/core/documents/headings";
import { documentBlock, documentSourceHeader } from "@multica/core/documents/source";
import { DocumentImageContext } from "./document-image-context";
import { DocumentRenderContext } from "./document-render-context";
import { DocumentCalculationProvider } from "./native-sheet";
import { preflightDocumentDiagrams } from "./source-preflight";
import { MermaidPreflightError } from "./mermaid-browser";
import { DiagramCapacityError } from "@multica/core/documents/capacity";

function downloadSource(body: string) {
  const url = URL.createObjectURL(new Blob([body], { type: "text/markdown;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "document.source.md";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function DocumentBodyEditor({ issue, attachmentIds, onCopyCreated, readOnly = false, documentSource, ...editorProps }: {
  issue: Issue;
  attachmentIds: (markdown: string) => string[];
  onCopyCreated?: (id: string) => void;
  readOnly?: boolean;
} & Omit<ComponentProps<typeof ContentEditor>, "value" | "defaultValue" | "onUpdate" | "ref">) {
  const { t } = useT("issues");
  const { t: editorT } = useT("editor");
  const actorId = useAuthStore((state) => state.user?.id ?? "");
  const readingScope = documentReadingKey({ actorId, workspaceId: issue.workspace_id, documentId: issue.id });
  const [awaitingAutosave, setAwaitingAutosave] = useState(false);
  const editorRef = useRef<ContentEditorRef>(null);
  const flushPendingUpdate = () => {
    editorRef.current?.flushPendingUpdate();
    setAwaitingAutosave(false);
  };
  const adopted = useRef<{ body: string; version: number; documentRevision: number } | null>(null);
  const { query, session, draft, status, storageError, error: requestError, copying } = useDocumentSession({ actorId, workspaceId: issue.workspace_id, documentId: issue.id }, issue.document_revision ?? 1, (saved) => {
    // onDraftChange already captured every edit. The controller rebases newer
    // generations; release the debounce guard so its merged value can land.
    flushPendingUpdate();
    // Identical acknowledged bytes do not trigger the editor's adoption effect.
    // The next edit still needs the new baseline after this draft is cleared.
    adopted.current = { body: saved.body, version: saved.version, documentRevision: saved.document_revision };
  }, !readOnly, async (_body, signal, parsed) => {
    try { await preflightDocumentDiagrams(parsed, issue.id, issue.workspace_id, signal); }
    catch (error) {
      if (error instanceof DiagramCapacityError) throw Object.assign(new Error(editorT(($) => $.mermaid.capacity_exceeded)), { status: 413 });
      if (error instanceof MermaidPreflightError) throw Object.assign(new Error(editorT(($) => $.mermaid[error.reason])), { status: 422 });
      throw error;
    }
  });
  const readRecoveries = useCallback(() => {
    try { return session.repository.list(session.scope); }
    catch { return { drafts: [], unreadable: 1 }; }
  }, [session]);
  const [recoveries, setRecoveries] = useState(readRecoveries);
  const hasDraft = !!draft;
  useEffect(() => {
    // Same-tab removals emit no storage event. Read again when the active draft clears.
    if (hasDraft) return;
    const refresh = () => setRecoveries(readRecoveries());
    refresh();
    const unsubscribe = session.repository.subscribe(session.scope, refresh);
    window.addEventListener("focus", refresh);
    return () => { unsubscribe(); window.removeEventListener("focus", refresh); };
  }, [hasDraft, readRecoveries, session]);
  const remote = query.data;
  const body = (readOnly ? undefined : draft?.body) ?? remote?.body ?? "";
  const denied = useDocumentReadDenied(query.error) && readOnly;
  const hasRemote = !!remote && !denied;
  const source = useMemo(() => {
    if (!hasRemote) return undefined;
    if (documentSource?.scope === readingScope && documentSource.readOnly === readOnly && documentSource.body === body) {
      return documentSource;
    }
    try { return parseDocumentView(body, readingScope, readOnly); }
    catch { return undefined; }
  }, [body, documentSource, readingScope, readOnly, hasRemote]);
  const headings = source?.headings ?? [];
  const format = source?.parsed.format;
  const editable = format === 0 || format === 1;
  const needsHeadingIds = headings.some((heading) => !heading.id);
  if (!remote) return <p role="status">{query.error ? query.error.message : t(($) => $.cortex_docs.loading)}</p>;
  const baseline = { body: remote.body, version: remote.version, documentRevision: remote.document_revision };
  const referencedAttachments = (body: string) => {
    const uploaded = attachmentIds(body);
    try { return [...new Set([...uploaded, ...documentSceneAttachmentIds(body)])]; }
    catch (error) {
      if (!(error instanceof DocumentSourceError)) throw error;
      // Invalid intermediate source must still reach durable draft storage.
      // Preflight rejects these bytes before any new write or private copy.
      return [...new Set([...uploaded, ...(session.store.getState().draft?.attachmentIds ?? [])])];
    }
  };
  const edit = (body: string) => session.edit(body, adopted.current ?? baseline, referencedAttachments(body));
  const uploadImage = editorProps.onUploadFile ? async (sceneId: string, file: File, element: Parameters<typeof appendExcalidrawImage>[2]) => {
    const uploaded = await editorProps.onUploadFile!(file, crypto.randomUUID());
    if (!uploaded?.id) throw new Error(t(($) => $.native_diagram.image_failed));
    if (useAuthStore.getState().user?.id !== actorId) return;
    const latestBase = adopted.current ?? baseline;
    const latest = session.store.getState().draft;
    const updated = appendExcalidrawImage(latest?.body ?? latestBase.body, sceneId, element, uploaded.id);
    if (updated === null) return;
    session.edit(updated, latest?.base ?? latestBase, referencedAttachments(updated));
    void session.flush();
  } : null;
  const error = storageError ?? requestError;
  const pending = status === "saving";
  const recoveryChoices = recoveries.drafts.filter((item) => item.id !== draft?.id);
  const recoveryPanel = <>
    {!draft && recoveryChoices.length > 0 && <section className="mb-3 space-y-2 rounded-md border p-3" aria-label={t(($) => $.document_editing.recover_drafts)}>
      <p className="text-label">{t(($) => $.document_editing.recover_drafts)}</p>
      {recoveryChoices.map((item) => <div key={item.id} className="flex items-center gap-2">
        <Button variant="outline" size="sm" aria-label={t(($) => $.document_editing.recover_drafts) + " " + new Date(item.updatedAt).toLocaleString()} onClick={() => session.recover(item)}>
          {new Date(item.updatedAt).toLocaleString()}
        </Button>
        <span className="min-w-0 flex-1 truncate text-caption">{item.body.slice(0, 120)}</span>
        <Button variant="ghost" size="sm" onClick={() => downloadSource(item.body)}>{t(($) => $.document_editing.download_source)}</Button>
        <Button variant="ghost" size="sm" onClick={() => { session.repository.remove(session.scope, item.id); setRecoveries(readRecoveries()); }}>{t(($) => $.document_editing.discard_local)}</Button>
      </div>)}
    </section>}
    {recoveries.unreadable > 0 && <p role="alert">{t(($) => $.document_editing.recovery_unreadable)}</p>}
  </>;
  if (readOnly) return <div>
    {denied ? <p role="alert">{t(($) => $.cortex_docs.document_unavailable)}</p> : (
      <DocumentTranslation actorId={actorId} workspaceId={issue.workspace_id} documentId={issue.id} body={remote.body} version={remote.version}>
        <DocumentReadingSurface title={issue.title} scope={readingScope} body={remote.body} headings={headings} readOnly>
          <DocumentContent documentSource={source} readingScope={readingScope} content={remote.body}
            documentId={issue.id} workspaceId={issue.workspace_id} snapshot={remote} attachments={editorProps.attachments} />
        </DocumentReadingSurface>
      </DocumentTranslation>
    )}
    {recoveryPanel}
    {draft && <section className="mt-3 space-y-2 rounded-md border p-3" aria-label={t(($) => $.document_editing.recover_drafts)}>
      <p>{t(($) => $.document_editing.read_only_draft)}</p>
      <pre className="max-h-96 overflow-auto whitespace-pre-wrap">{draft.body}</pre>
      {storageError !== null && <p role="alert">{t(($) => $.document_editing.unsafe_local)}</p>}
      <Button size="sm" variant="ghost" onClick={() => downloadSource(draft.body)}>{t(($) => $.document_editing.download_source)}</Button>
    </section>}
    <DocumentCopyAction key={session.id} available={!!draft && !query.isError} pending={copying} storageFailed={storageError !== null}
      retrying={!!draft?.copyOperation && !draft.copyOperation.rejected} refused={!!draft?.copyOperation?.rejected}
      needsRepair={!!draft?.copyOperation?.rejected && draft.generation === draft.copyOperation.generation}
      copy={() => session.copy(remote.title)} onCreated={onCopyCreated} />
  </div>;

  return <DocumentImageContext.Provider value={uploadImage}><DocumentRenderContext.Provider value={{ documentId: issue.id, workspaceId: issue.workspace_id, deferPlantUML: pending || (awaitingAutosave && !!draft) }}><DocumentCalculationProvider snapshot={remote} currentBody={body} parsedBody={source}><DocumentAnchorPicker actorId={actorId} workspaceId={issue.workspace_id} documentId={issue.id} body={body} parsedBody={source} version={remote.version} save={async () => {
      flushPendingUpdate();
      await session.flush();
      if (session.store.getState().draft) return null;
      return adopted.current ?? baseline;
    }}><div>
    {editable && <div className="mb-2 flex flex-wrap gap-2">
      <Button variant="outline" size="sm" onClick={() => editorRef.current?.insertDocumentColumns()}>{t(($) => $.document_columns.insert)}</Button>
      <Button variant="outline" size="sm" onClick={()=>editorRef.current?.insertDocumentSheet()}>{t(($)=>$.native_sheet.insert)}</Button>
      <Button variant="outline" size="sm" onClick={()=>editorRef.current?.insertDocumentDiagram("flowchart")}>{t(($)=>$.native_diagram.insert_flowchart)}</Button>
      <Button variant="outline" size="sm" onClick={()=>editorRef.current?.insertDocumentDiagram("uml")}>{t(($)=>$.native_diagram.insert_uml)}</Button>
      <Button variant="outline" size="sm" onClick={()=>editorRef.current?.insertDocumentPlantUML()}>{t(($)=>$.native_diagram.insert_plantuml)}</Button>
      <Button variant="outline" size="sm" onClick={()=>editorRef.current?.insertDocumentExcalidraw()}>{t(($)=>$.native_diagram.insert_excalidraw)}</Button>
      <Button variant="outline" size="sm" onClick={()=>editorRef.current?.insertDocumentMermaid()}>{t(($)=>$.native_diagram.insert_mermaid)}</Button>
    </div>}
    {format === 0 && <Button size="sm" variant="outline" onClick={() => { edit(documentSourceHeader + "\n\n" + documentBlock(crypto.randomUUID(), body)); void session.flush(); }}>{t(($) => $.document_anchor.enable)}</Button>}
    {editable && needsHeadingIds && <Button size="sm" variant="outline" onClick={() => { flushPendingUpdate(); edit(ensureDocumentHeadingIds(session.store.getState().draft?.body ?? body)); void session.flush(); }}>{t(($) => $.document_editing.enable_heading_ids)}</Button>}
    {format === 0 && <p className="mb-2 text-caption text-muted-foreground">{t(($)=>$.native_sheet.upgrade_notice)}</p>}
    {recoveryPanel}
    {editable ? <DocumentTranslation actorId={actorId} workspaceId={issue.workspace_id} documentId={issue.id} body={remote.body} version={remote.version}><DocumentReadingSurface title={issue.title} scope={readingScope} body={body} headings={headings} readOnly={false}><ContentEditor
      key={readingScope}
      {...editorProps}
      ref={editorRef}
      documentMode
      documentSource={source}
      documentReadingScope={readingScope}
      enableSlashCommands
      slashCommandMode="command"
      value={body}
      onContentAdopt={(source) => { if (source === remote.body) adopted.current = baseline; }}
      onDraftChange={(markdown) => {
        edit(markdown);
        setAwaitingAutosave(true);
      }}
      onUpdate={() => {
        setAwaitingAutosave(false);
        void session.flush();
      }}
    /></DocumentReadingSurface></DocumentTranslation> : <section className="space-y-2">
      <p role="status">{t(($) => $.document_editing.unsupported_source)}</p>
      <pre className="max-h-96 overflow-auto whitespace-pre-wrap">{body}</pre>
      <Button variant="outline" size="sm" onClick={() => downloadSource(body)}>{t(($) => $.document_editing.download_source)}</Button>
    </section>}
    <div className="text-caption text-muted-foreground" role="status">
      {pending ? t(($) => $.cortex.saving)
        : storageError !== null ? t(($) => $.document_editing.unsafe_local)
        : draft ? t(($) => $.document_editing.saved_locally) : t(($) => $.cortex.saved)}
    </div>
    {draft && !pending && status !== "conflict" && status !== "invalid-local" && editable && <Button size="sm" variant="outline" onClick={() => { void session.flush(); }}>{t(($) => $.cortex.retry_save)}</Button>}
    {draft && <Button size="sm" variant="ghost" onClick={() => downloadSource(draft.body)}>{t(($) => $.document_editing.download_source)}</Button>}
    {(error || status === "conflict") && <section className="mt-3 space-y-2 rounded-md border border-destructive p-3" aria-label={t(($) => $.cortex.conflict)}>
      {error && <p role="alert">{error}</p>}
      {status === "conflict" && draft && <>
        <Button size="sm" variant="outline" onClick={() => { void query.refetch(); }}>{t(($) => $.document_editing.compare_latest)}</Button>
        <details open><summary>{t(($) => $.cortex.current_version)} · {remote.version}</summary>
          <pre className="max-h-60 overflow-auto whitespace-pre-wrap">{remote.body}</pre>
        </details>
        <label className="block">{t(($) => $.cortex.your_draft)}
          <textarea className="min-h-40 w-full rounded-sm border bg-background p-2" value={draft.body} onChange={(event) => edit(event.target.value)} />
        </label>
        <Button disabled={pending || copying || !!draft.copyOperation} onClick={() => {
          session.resolve(draft.body, baseline, referencedAttachments(draft.body));
          void session.flush();
        }}>{t(($) => $.cortex.merge_retry)}</Button>
      </>}
    </section>}
    <DocumentReplaceAction available={status === "conflict" && !draft?.copyOperation} body={draft?.body ?? body} baseline={baseline} replace={async (body, base) => {
      if (useAuthStore.getState().user?.id !== actorId || session.store.getState().draft?.body !== body) return false;
      session.resolve(body, base, referencedAttachments(body), true);
      await session.flush();
      return !session.store.getState().draft;
    }} />
    <DocumentCopyAction key={session.id} available={status === "conflict" && !!draft} pending={copying} storageFailed={storageError !== null}
      retrying={!!draft?.copyOperation && !draft.copyOperation.rejected} refused={!!draft?.copyOperation?.rejected}
      needsRepair={!!draft?.copyOperation?.rejected && draft.generation === draft.copyOperation.generation}
      copy={() => { flushPendingUpdate(); return session.copy(remote.title); }} onCreated={onCopyCreated} />
  </div></DocumentAnchorPicker></DocumentCalculationProvider></DocumentRenderContext.Provider></DocumentImageContext.Provider>;
}
