"use client";

import { useMemo, useRef } from "react";
import { compareDocumentSources } from "@multica/core/documents/diff";
import { documentFormat } from "@multica/core/documents/source";
import type { DocumentSnapshot } from "@multica/core/documents/schema";
import type { Attachment } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import { DocumentContent } from "./document-content";
import { useT } from "../i18n";

export function DocumentVersionComparison({ left, right, documentId, workspaceId, attachments }: {
  left: DocumentSnapshot; right: DocumentSnapshot; documentId: string; workspaceId: string; attachments?: Attachment[];
}) {
  const { t } = useT("issues");
  const root = useRef<HTMLDivElement>(null);
  const differenceIndex = useRef(-1);
  const comparison = useMemo(() => {
    try { return { rows: compareDocumentSources(left.body, right.body), error: null }; }
    catch (error) { return { rows: [], error: String(error) }; }
  }, [left, right]);
  const bothStructured = documentFormat(left.body) === 1 && documentFormat(right.body) === 1;
  const titleChanged = left.title !== right.title;
  const changes = comparison.rows.filter((row) => row.change !== "unchanged").length + Number(titleChanged);
  return <div ref={root} role="region" className="space-y-4" aria-label={t(($) => $.document_history.comparison)}>
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-caption">{t(($) => $.deliverables.version_short, { version: left.version })} → {t(($) => $.deliverables.version_short, { version: right.version })} · {changes}</span>
      <Button size="sm" variant="outline" disabled={!changes} onClick={() => {
        const elements = root.current?.querySelectorAll<HTMLElement>("[data-document-difference='true']");
        if (!elements?.length) return;
        differenceIndex.current = (differenceIndex.current + 1) % elements.length;
        const target = elements[differenceIndex.current];
        target?.scrollIntoView({ block: "center" });
        target?.focus({ preventScroll: true });
      }}>{t(($) => $.document_history.next_difference)}</Button>
    </div>
    <div tabIndex={-1} data-document-difference={titleChanged} className="grid gap-4 md:grid-cols-2">
      <h1 className="break-words text-title-lg">{left.title}</h1><h2 className="break-words text-title-lg">{right.title}</h2>
    </div>
    {comparison.error ? <>
      <p role="alert">{comparison.error}</p>
      <div className="grid gap-4 md:grid-cols-2"><pre className="overflow-auto whitespace-pre-wrap">{left.body}</pre><pre className="overflow-auto whitespace-pre-wrap">{right.body}</pre></div>
    </> : comparison.rows.map((row) => <section key={row.id} tabIndex={-1} data-document-difference={row.change !== "unchanged"} className="space-y-2 rounded-md border p-3">
      <p className="text-caption text-muted-foreground">{t(($) => $.document_history[row.change])}</p>
      <div className="grid items-start gap-4 md:grid-cols-2">
        {(["left", "right"] as const).map((side) => {
          const snapshot = side === "left" ? left : right;
          return <article key={side} aria-label={t(($) => $.deliverables.version_short, { version: snapshot.version })} className="min-w-0 overflow-auto">
            {row[side] === undefined ? <p className="text-caption text-muted-foreground">{t(($) => $.document_history.absent)}</p> : <DocumentContent
              content={bothStructured ? snapshot.body : row[side]}
              block={bothStructured ? (side === "left" ? row.leftBlock : row.rightBlock) : undefined}
              documentId={documentId} workspaceId={workspaceId} historyVersion={snapshot.version} snapshot={snapshot} attachments={attachments}
            />}
          </article>;
        })}
      </div>
    </section>)}
  </div>;
}
