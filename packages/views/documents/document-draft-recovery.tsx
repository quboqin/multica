import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { WebDocumentContext } from "@multica/core/documents/session";
import {
  DocumentDraftRepository,
  type ContentDraft,
  type DraftScope,
} from "@multica/core/documents/drafts";
import { defaultStorage } from "@multica/core/platform";
import { Button } from "@multica/ui/components/ui/button";
import { useT } from "../i18n";

export type UnsavedDocument = Pick<ContentDraft, "id" | "updatedAt" | "body"> & { scope: string };
export const UnsavedDocumentContext = createContext<((draft: UnsavedDocument) => void) | null>(null);

const localDrafts = new DocumentDraftRepository(defaultStorage);

export function downloadSource(body: string) {
  const url = URL.createObjectURL(new Blob([body], { type: "text/markdown;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "document.source.md";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

export function DocumentDraftRecovery({
  scope,
  repository = localDrafts,
  hasDraft = false,
  onRecover,
  allowed,
  discarded,
}: {
  scope: DraftScope;
  repository?: DocumentDraftRepository;
  hasDraft?: boolean;
  discarded?: (id: string) => void;
  allowed?: (draft: ContentDraft) => boolean;
  onRecover?: (draft: ContentDraft) => void;
}) {
  const { t } = useT("issues");
  const web = useContext(WebDocumentContext);
  const read = useCallback(() => {
    try {
      const list = repository.list(scope);
      const drafts = allowed ? list.drafts.filter(allowed) : list.drafts;
      return { drafts, unreadable: list.unreadable + list.drafts.length - drafts.length };
    } catch {
      return { drafts: [], unreadable: 1 };
    }
  }, [repository, scope, allowed]);
  const [{ drafts, unreadable }, setRecoveries] = useState(read);
  useEffect(() => {
    // Same-tab removals emit no storage event. Read again when the active draft clears.
    if (hasDraft) return;
    const refresh = () => setRecoveries(read());
    refresh();
    const unsubscribe = repository.subscribe(scope, refresh);
    // Reverification can change which stored drafts are readable without a storage event.
    const unsubscribeGate = web?.subscribeGate(refresh);
    window.addEventListener("focus", refresh);
    return () => {
      unsubscribe();
      unsubscribeGate?.();
      window.removeEventListener("focus", refresh);
    };
  }, [hasDraft, read, repository, scope, web]);

  const label = t(($) => $.document_editing.recover_drafts);
  return (
    <>
      {!hasDraft && drafts.length > 0 && (
        <section className="mb-3 space-y-2 rounded-md border p-3" aria-label={label}>
          <p className="text-label">{label}</p>
          {drafts.map((item) => {
            const time = new Date(item.updatedAt).toLocaleString();
            return (
              <div key={item.id} className="flex flex-wrap items-center gap-2">
                {onRecover ? (
                  <>
                    <Button variant="outline" size="sm" aria-label={label + " " + time}
                      onClick={() => { if (!allowed || allowed(item)) onRecover(item); }}>
                      {time}
                    </Button>
                    <span className="min-w-0 flex-1 truncate text-caption">{item.body.slice(0, 120)}</span>
                  </>
                ) : (
                  <span className="text-caption text-muted-foreground">{time}</span>
                )}
                <Button variant="ghost" size="sm" onClick={() => { if (!allowed || allowed(item)) downloadSource(item.body); }}>
                  {t(($) => $.document_editing.download_source)}
                </Button>
                {onRecover && (
                  <Button variant="ghost" size="sm" onClick={() => {
                    if (allowed && !allowed(item)) return;
                    repository.remove(scope, item.id);
                    discarded?.(item.id);
                    setRecoveries(read());
                  }}>
                    {t(($) => $.document_editing.discard_local)}
                  </Button>
                )}
              </div>
            );
          })}
        </section>
      )}
      {unreadable > 0 && <p role="alert">{t(($) => $.document_editing.recovery_unreadable)}</p>}
    </>
  );
}
