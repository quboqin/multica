"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api } from "@multica/core/api";
import { useAuthStore } from "@multica/core/auth";
import { useWorkspaceId } from "@multica/core/hooks";
import { resolveDocumentAnchor, type DocumentAnchorResponse } from "@multica/core/documents/anchors";
import { parseDocumentSource } from "@multica/core/documents/source";
import { documentContentKey, useActiveDocumentDraftBody } from "@multica/core/documents/session";
import { Button } from "@multica/ui/components/ui/button";
import { documentAnchorRange } from "./document-anchor-range";
import { useT } from "../i18n";
import { revealDocumentTarget } from "./document-reading-surface";

export function DocumentAnchorBadge({ documentId, anchor, readOnly = false }: { documentId: string; anchor: DocumentAnchorResponse; readOnly?: boolean }) {
  const { t } = useT("issues");
  const actorId = useAuthStore((state) => state.user?.id ?? "");
  const workspaceId = useWorkspaceId();
  const draftBody = useActiveDocumentDraftBody({ actorId, workspaceId, documentId });
  const query = useQuery({ queryKey: documentContentKey(workspaceId, documentId), queryFn: ({ signal }) => api.getDocumentContent(documentId, { workspaceId, signal }) });
  const [notVisible, setNotVisible] = useState(false);
  const body = (readOnly ? undefined : draftBody) ?? query.data?.body;
  let valid = false;
  let reason = "";
  try { if (body !== undefined) { const resolved = resolveDocumentAnchor(parseDocumentSource(body), anchor); valid = resolved.valid; reason = resolved.reason ?? ""; } } catch { /* Unsupported content cannot be located safely. */ }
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
    {!valid && body !== undefined && <span>{reason.startsWith("ambiguous") ? t(($) => $.document_anchor.ambiguous) : t(($) => $.document_anchor.invalid)}</span>}
    {notVisible && <span role="status">{t(($) => $.document_anchor.not_visible)}</span>}
  </div>;
}
