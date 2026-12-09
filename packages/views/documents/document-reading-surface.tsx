"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { emptyDocumentReading, getDocumentReading, resolveDocumentSections, revealDocumentAncestors, updateDocumentReading, useDocumentReading, type DocumentReadingState, type ReadingUnit } from "@multica/core/documents/reading";
import { documentHeadings } from "@multica/core/documents/headings";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { ChevronLeft, ChevronRight, X } from "@multica/ui/icons";
import { useT } from "../i18n";
import "./document-reading.css";

export function readingDOMUnits(root: HTMLElement) {
  const editor = root.querySelector<HTMLElement>(".tiptap");
  const blocks = [...root.querySelectorAll<HTMLElement>("[data-document-block-id]")];
  const elements = blocks.length ? blocks.flatMap((block) => {
    const columns = block.querySelector<HTMLElement>("[data-document-columns]");
    if (columns && columns.closest("[data-document-block-id]") === block) return [columns];
    if (editor) return [...block.children] as HTMLElement[];
    const markdown = block.querySelector<HTMLElement>("[data-rich-content]");
    return markdown ? [...markdown.children] as HTMLElement[] : [block];
  }) : [...(editor?.children ?? root.querySelector("[data-rich-content]")?.children ?? [])] as HTMLElement[];
  return elements.filter((element) => !element.hasAttribute("data-document-source-header")).map((element) => {
    const column = element.closest<HTMLElement>("[data-document-column]");
    return {
      element,
      text: element.hasAttribute("data-document-block-id") || element.hasAttribute("data-document-columns") ? "" : element.textContent ?? "",
      scope: column?.dataset.documentColumn,
      parentScope: column?.parentElement?.closest<HTMLElement>("[data-document-column]")?.dataset.documentColumn,
      id: element.dataset.documentHeadingId,
      level: /^H[1-6]$/.test(element.tagName) ? Number(element.tagName.slice(1)) : undefined,
    };
  });
}

export function applyReadonlySections(root: HTMLElement, state: DocumentReadingState) {
  const units = readingDOMUnits(root);
  const resolved = resolveDocumentSections(units, state);
  const matches = new Set(resolved.matches);
  units.forEach(({ element }, index) => {
    element.toggleAttribute("data-document-section-hidden", !!resolved.hidden[index]);
    element.toggleAttribute("data-document-search-match", matches.has(index));
    element.toggleAttribute("data-document-search-active", resolved.active === index);
  });
}

export function revealDocumentTarget(element: Element) {
  element.dispatchEvent(new CustomEvent("multica:reveal-document-target", { bubbles: true, detail: element }));
}

export function DocumentReadingSurface({ scope, body, title, readOnly, children, headings: suppliedHeadings }: {
  scope: string; body: string; title?: string; readOnly: boolean; children: ReactNode; headings?: ReadingUnit[];
}) {
  const { t } = useT("issues");
  const root = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const state = useDocumentReading((store) => store.views[scope] ?? emptyDocumentReading);
  const [count, setCount] = useState(0);
  const headings = useMemo<ReadingUnit[]>(() => {
    try { return suppliedHeadings ?? documentHeadings(body); } catch { return []; }
  }, [body, suppliedHeadings]);
  const ids = headings.flatMap(({ id }) => id ? [id] : []);
  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const reveal = (event: Event) => {
      const target = (event as CustomEvent<Element>).detail;
      if (!(target instanceof Element) || !element.contains(target)) return;
      const units = readingDOMUnits(element);
      const containing = units.findLastIndex((unit) => unit.element.contains(target));
      const index = containing >= 0 ? containing : units.findIndex((unit) => target.contains(unit.element));
      if (index < 0) return;
      revealDocumentAncestors(scope, resolveDocumentSections(units, getDocumentReading(scope)).parents[index]!);
      if (readOnly) applyReadonlySections(element, getDocumentReading(scope));
    };
    element.addEventListener("multica:reveal-document-target", reveal);
    return () => element.removeEventListener("multica:reveal-document-target", reveal);
  }, [scope, readOnly]);
  useEffect(() => {
    if (!root.current) return;
    const element = root.current;
    const refresh = () => {
      if (readOnly) applyReadonlySections(element, state);
      setCount(element.querySelectorAll("[data-document-search-match]").length);
    };
    refresh();
    const observer = new MutationObserver(refresh);
    observer.observe(element, { subtree: true, childList: true, characterData: true,
      ...(!readOnly ? { attributes: true, attributeFilter: ["data-document-search-match"] } : {}) });
    return () => observer.disconnect();
  }, [readOnly, state, body]);
  useEffect(() => {
    if (readOnly && state.query) root.current?.querySelector("[data-document-search-active]")?.scrollIntoView({ block: "center" });
  }, [readOnly, state.query, state.match]);
  const close = () => { updateDocumentReading(scope, { query: "", match: 0 }); input.current?.focus(); };
  return <section data-document-reading-surface="" onKeyDown={(event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") { event.preventDefault(); input.current?.focus(); input.current?.select(); }
  }}>
    {title && <h1 className="hidden print:block">{title}</h1>}
    <div className="mb-3 flex flex-wrap items-center gap-1 print:hidden">
      <Button size="sm" variant="ghost" disabled={!ids.length || !!state.query} onClick={() => updateDocumentReading(scope, { collapsed: ids })}>{t(($) => $.document_reading.collapse_all)}</Button>
      <Button size="sm" variant="ghost" disabled={!state.collapsed.length || !!state.query} onClick={() => updateDocumentReading(scope, { collapsed: [] })}>{t(($) => $.document_reading.expand_all)}</Button>
      <Input ref={input} data-document-find="" className="h-8 w-48" value={state.query} aria-label={t(($) => $.document_reading.find)} placeholder={t(($) => $.document_reading.find)}
        onChange={(event) => updateDocumentReading(scope, { query: event.target.value, match: 0 })}
        onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); close(); } else if (event.key === "Enter") { event.preventDefault(); updateDocumentReading(scope, { match: state.match + (event.shiftKey ? -1 : 1) }); } }} />
      {state.query && <>
        <span role="status" className="text-caption text-muted-foreground">{t(($) => $.document_reading.results, { current: count ? ((state.match % count) + count) % count + 1 : 0, count })}</span>
        <Button variant="ghost" size="icon-sm" disabled={!count} aria-label={t(($) => $.document_reading.previous)} onClick={() => updateDocumentReading(scope, { match: state.match - 1 })}><ChevronLeft /></Button>
        <Button variant="ghost" size="icon-sm" disabled={!count} aria-label={t(($) => $.document_reading.next)} onClick={() => updateDocumentReading(scope, { match: state.match + 1 })}><ChevronRight /></Button>
        <Button variant="ghost" size="icon-sm" aria-label={t(($) => $.document_reading.close)} onClick={close}><X /></Button>
      </>}
    </div>
    <div ref={root} data-document-reading-content="">{children}</div>
  </section>;
}
