"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useAuthStore } from "@multica/core/auth";
import { anchorDraftKey, useDocumentAnchorDraft } from "@multica/core/documents/anchor-draft";
import { DocumentAnchorSchema, resolveDocumentAnchor, textSelectionAnchor, type DocumentAnchor } from "@multica/core/documents/anchors";
import { documentBlocks, parseDocumentSource, type ParsedDocumentBody } from "@multica/core/documents/source";
import { Button } from "@multica/ui/components/ui/button";
import { documentAnchorSelection } from "./document-anchor-range";
import { useT } from "../i18n";

type Selection = { blockId: string; quote: string; prefix: string; suffix: string } | { anchor: Exclude<DocumentAnchor, { kind: "text" }> };

export function DocumentAnchorPicker({ actorId, workspaceId, documentId, body, parsedBody, version, save, children }: {
  actorId: string; workspaceId: string; documentId: string; body: string; version: number;
  parsedBody?: ParsedDocumentBody;
  save: () => Promise<{ body: string; version: number } | null>; children: ReactNode;
}) {
  const { t } = useT("issues");
  const root = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const captureFrame = useRef<number | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const parsed = useMemo(() => {
    try { return parsedBody?.body === body ? parsedBody.parsed : parseDocumentSource(body); }
    catch { return null; }
  }, [body, parsedBody]);
  const blocks = useMemo(() => parsed ? documentBlocks(parsed) : [], [parsed]);
  const capture = useCallback((target: EventTarget | null) => {
    if (!(target instanceof Element)) return;
    const control = target.closest("button,input,select,textarea");
    if (control && !control.matches('[role="gridcell"][data-document-row][data-document-column]')) return;
    const block = target.closest<HTMLElement>("[data-document-block-id]");
    const blockId = block?.dataset.documentBlockId;
    if (!block || !blockId) return;
    const text = window.getSelection();
    if (text && !text.isCollapsed && block.contains(text.anchorNode) && block.contains(text.focusNode)) {
      const selected = documentAnchorSelection(block, text.getRangeAt(0));
      setSelection(selected ? { blockId, ...selected } : null); setFailed(false); return;
    }
    try {
      const source = blocks.find((item) => item.id === blockId);
      if (!source) return;
      const common = { block_id: blockId, base_version: version, quote: "" };
      let anchor: DocumentAnchor | null = null;
      const cell = target.closest<HTMLElement>("[data-document-row][data-document-column]");
      if (cell && source.kind === "multica-sheet") anchor = { ...common, kind: "cell", quote: Array.from(cell.getAttribute("aria-label") ?? "").slice(0, 160).join(""), target: { sheet_id: String(source.data?.id), row_id: cell.dataset.documentRow!, column_id: cell.dataset.documentColumn! } };
      else if (["multica-diagram", "mermaid", "plantuml"].includes(source.kind)) {
        const elementNode = target.closest<HTMLElement>(".react-flow__node[data-id],.react-flow__edge[data-id]");
        const element = elementNode?.dataset.id || target.closest<HTMLElement>("[data-native-excalidraw]")?.dataset.excalidrawSelected;
        anchor = { ...common, kind: "diagram", quote: Array.from(elementNode?.textContent?.trim() ?? "").slice(0, 160).join(""), target: element ? { element_id: element } : {} };
      } else if (target.closest("[data-document-attachment]")) {
        const attachmentId = target.closest<HTMLElement>("[data-document-attachment]")?.dataset.documentAttachment;
        if (attachmentId) anchor = { ...common, kind: "image", quote: Array.from(target.closest("[data-document-attachment]")?.querySelector("img")?.alt ?? "").slice(0, 160).join(""), target: { attachment_id: attachmentId } };
      }
      setSelection(anchor ? { anchor } : null); setFailed(false);
    } catch { setSelection(null); }
  }, [blocks, version]);
  const captureAfterGesture = (target: EventTarget | null) => {
    if (captureFrame.current !== null) cancelAnimationFrame(captureFrame.current);
    captureFrame.current = requestAnimationFrame(() => {
      captureFrame.current = null;
      if (mounted.current) capture(target);
    });
  };
  useEffect(() => () => {
    if (captureFrame.current !== null) cancelAnimationFrame(captureFrame.current);
  }, []);
  useEffect(() => {
    const node = root.current;
    const selected = (event: Event) => capture(event.target);
    node?.addEventListener("multica:diagram-selection", selected);
    return () => node?.removeEventListener("multica:diagram-selection", selected);
  }, [capture]);
  const add = async () => {
    if (!selection) return;
    setBusy(true); setFailed(false);
    try {
      const saved = await save();
      if (!mounted.current || useAuthStore.getState().user?.id !== actorId) return;
      if (!saved) { setFailed(true); return; }
      const source = parsed && saved.body === body ? parsed : parseDocumentSource(saved.body);
      const anchor = "anchor" in selection ? { ...selection.anchor, base_version: saved.version }
        : textSelectionAnchor(source, saved.version, selection.blockId, selection.quote, selection);
      if (!anchor || !DocumentAnchorSchema.safeParse(anchor).success ||
          (anchor.kind !== "text" && !resolveDocumentAnchor(source, anchor).valid)) {
        setFailed(true);
        return;
      }
      useDocumentAnchorDraft.getState().set(anchorDraftKey(actorId, workspaceId, documentId), anchor);
      [...document.querySelectorAll<HTMLElement>("[data-document-anchor-composer]")].find((node) => node.dataset.documentAnchorComposer === documentId)?.scrollIntoView({ block: "center" });
    } catch { setFailed(true); }
    finally { if (mounted.current) setBusy(false); }
  };
  // Inserting the toolbar before pointer-up moves the target under the cursor
  // and can swallow its click or interrupt a canvas drag.
  return <div ref={(node) => { root.current = node; mounted.current = !!node; }} onPointerUpCapture={(event) => captureAfterGesture(event.target)} onMouseUpCapture={(event) => captureAfterGesture(event.target)} onKeyUpCapture={(event) => capture(event.target)}>
    {selection && <div className="sticky top-0 z-20 flex flex-wrap items-center gap-2 bg-background py-2">
      <Button size="sm" variant="outline" disabled={busy} aria-busy={busy} onMouseDown={(event) => event.preventDefault()} onClick={() => { void add(); }}>{t(($) => $.document_anchor.add)}</Button>
      {failed && <p role="alert" className="text-caption text-destructive">{t(($) => $.document_anchor.select_again)}</p>}
    </div>}
    {children}
  </div>;
}
