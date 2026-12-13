"use client";

import { useQuery } from "@tanstack/react-query";
import { createContext, useContext, useMemo, useState, type ReactNode } from "react";
import { api, ApiError } from "@multica/core/api";
import { useAuthStore } from "@multica/core/auth";
import { useWorkspaceId } from "@multica/core/hooks";
import { createDocumentAnchorResolver, type DocumentAnchorResponse } from "@multica/core/documents/anchors";
import { parseDocumentSource, type ParsedDocumentBody } from "@multica/core/documents/source";
import { documentContentKey, useActiveDocumentDraftBody } from "@multica/core/documents/session";
import { Button } from "@multica/ui/components/ui/button";
import { documentAnchorRange } from "./document-anchor-range";
import { useT } from "../i18n";
import { revealDocumentTarget } from "./document-reading-surface";

type AnchorContext = {
  scope: { actorId: string; workspaceId: string; documentId: string; readOnly: boolean };
  resolve: ReturnType<typeof createDocumentAnchorResolver> | null;
};
const AnchorSource = createContext<AnchorContext | null>(null);

type ProviderProps = {
  documentId?: string;
  readOnly: boolean;
  documentSource?: ParsedDocumentBody;
  enabled: boolean;
  children: ReactNode;
};

export function DocumentAnchorProvider({ documentId, ...props }: ProviderProps) {
  if (!documentId) return props.children;
  return <DocumentAnchorSource {...props} documentId={documentId} />;
}

function DocumentAnchorSource({
  documentId, readOnly, documentSource, enabled, children,
}: ProviderProps & { documentId: string }) {
  const actorId = useAuthStore((state) => state.user?.id ?? "");
  const workspaceId = useWorkspaceId();
  const draftBody = useActiveDocumentDraftBody({ actorId, workspaceId, documentId });
  const query = useQuery({
    queryKey: documentContentKey(workspaceId, documentId),
    queryFn: ({ signal }) => api.getDocumentContent(documentId, { workspaceId, signal }),
    enabled,
  });
  // A rejected refresh can retain the previous successful response in Query.
  const denied = query.error instanceof ApiError &&
    (query.error.status === 401 || query.error.status === 403 || query.error.status === 404);
  const body = enabled && !denied ? (readOnly ? undefined : draftBody) ?? query.data?.body : undefined;
  const parsed = documentSource?.body === body ? documentSource?.parsed : undefined;
  const value = useMemo(() => {
    if (body === undefined) return null;
    const scope = { actorId, workspaceId, documentId, readOnly };
    try {
      return { scope, resolve: createDocumentAnchorResolver(parsed ?? parseDocumentSource(body)) };
    } catch {
      return { scope, resolve: null };
    }
  }, [actorId, workspaceId, documentId, readOnly, body, parsed]);
  return <AnchorSource.Provider value={value}>{children}</AnchorSource.Provider>;
}

export function DocumentAnchorBadge({ documentId, anchor }: { documentId: string; anchor: DocumentAnchorResponse }) {
  const { t } = useT("issues");
  const context = useContext(AnchorSource);
  const source = context?.scope.documentId === documentId ? context : null;
  const [notVisible, setNotVisible] = useState(false);
  let valid = false;
  let reason = "";
  try {
    const resolved = source?.resolve?.(anchor);
    valid = resolved?.valid ?? false;
    reason = resolved?.reason ?? "";
  } catch { /* Unsupported content cannot be located safely. */ }
  const locate = () => {
    const owner = [...document.querySelectorAll<HTMLElement>("[data-document-owner]")].find((el) => el.dataset.documentOwner === documentId);
    const block = owner && [...owner.querySelectorAll<HTMLElement>("[data-document-block-id]")].find((el) => el.dataset.documentBlockId?.toLowerCase() === anchor.block_id.toLowerCase());
    if (!block) { setNotVisible(true); return; }
    if (anchor.kind === "text") {
      const range = documentAnchorRange(block, anchor);
      if (!range) { setNotVisible(true); return; }
      revealDocumentTarget(range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement!);
      const selection = window.getSelection(); selection?.removeAllRanges(); selection?.addRange(range);
    }
    revealDocumentTarget(block);
    block.scrollIntoView({ block: "center" });
    if (anchor.kind === "cell") {
      block.querySelector("[data-native-sheet]")?.dispatchEvent(new CustomEvent("multica:locate-cell", { detail: anchor.target }));
    }
    const element = anchor.kind === "diagram" && anchor.target.element_id
      ? [...block.querySelectorAll<HTMLElement>("[data-id]")].find((el) => el.dataset.id === anchor.target.element_id)
      : anchor.kind === "image" ? [...block.querySelectorAll<HTMLElement>("[data-document-attachment]")].find((el) => el.dataset.documentAttachment === anchor.target.attachment_id) : block;
    if (anchor.kind === "diagram" && anchor.target.element_id && !element) {
      const request = new CustomEvent("multica:locate-diagram-element", { detail: anchor.target, cancelable: true });
      block.querySelector("[data-native-excalidraw]")?.dispatchEvent(request);
      setNotVisible(!request.defaultPrevented);
      return;
    }
    if (element) revealDocumentTarget(element);
    element?.scrollIntoView({ block: "center", inline: "nearest" });
    element?.animate?.([{ outline: "2px solid var(--primary)" }, { outline: "2px solid transparent" }], { duration: 1600 });
    setNotVisible(false);
  };
  return <div className="mx-4 mb-2 flex flex-wrap items-center gap-2 rounded-md border p-2 text-caption" data-document-comment-anchor={anchor.kind}>
    <span className="min-w-0 flex-1 truncate">{t(($) => $.document_anchor[anchor.kind])}{anchor.quote ? ` · ${anchor.quote}` : ""}</span>
    <Button variant="ghost" size="sm" disabled={!valid} onClick={locate}>{t(($) => $.document_anchor.locate)}</Button>
    {!valid && source !== null && <span>{reason.startsWith("ambiguous") ? t(($) => $.document_anchor.ambiguous) : t(($) => $.document_anchor.invalid)}</span>}
    {notVisible && <span role="status">{t(($) => $.document_anchor.not_visible)}</span>}
  </div>;
}
