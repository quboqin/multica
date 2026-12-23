"use client";

import "../editor/extensions/document-columns.css";
import { useMemo, type ComponentProps } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { parseDocumentSource, type DocumentSourceBlock } from "@multica/core/documents/source";
import type { DocumentBlockPreview } from "@multica/core/documents/diff";
import type { DocumentViewSource } from "./document-view-source";
import { DocumentRenderContext } from "./document-render-context";
import { NativeExcalidraw } from "./native-excalidraw";
import { nativeGraphicKind } from "./native-graphic-kind";
import { NativeDiagram } from "./native-diagram";
import { documentContentKey } from "@multica/core/documents/session";
import { ReadonlyContent } from "../editor/readonly-content";
import {
  DocumentCalculationProvider,
  NativeSheet,
  type DocumentCalculationSnapshot,
} from "./native-sheet";

export function DocumentContent({
  content,
  documentId,
  workspaceId,
  snapshot,
  historyVersion,
  documentSource,
  readingScope,
  block: preview,
  ...props
}: ComponentProps<typeof ReadonlyContent> & {
  documentId?: string;
  workspaceId?: string;
  snapshot?: DocumentCalculationSnapshot;
  historyVersion?: number;
  documentSource?: DocumentViewSource;
  readingScope?: string;
  block?: DocumentBlockPreview;
}) {
  const query = useQuery({
    queryKey: documentContentKey(workspaceId ?? "", documentId ?? ""),
    queryFn: ({ signal }) =>
      api.getDocumentContent(documentId!, {
        workspaceId: workspaceId!,
        signal,
      }),
    enabled: !!documentId && !!workspaceId && !snapshot,
  });
  const parsedBody = useMemo(() => {
    if (preview) return preview.source.body === content && snapshot?.body === content ? preview.source : null;
    if (documentSource?.readOnly && documentSource.scope === readingScope &&
        documentSource.body === content && snapshot?.body === content) return documentSource;
    try {
      return { body: content, parsed: parseDocumentSource(content) };
    } catch {
      return null;
    }
  }, [content, preview, documentSource, readingScope, snapshot?.body]);
  const context = documentId && workspaceId ? { documentId, workspaceId } : null;
  if (parsedBody?.parsed.format === 0) {
    return (
      <DocumentRenderContext.Provider value={context}>
        <ReadonlyContent {...props} content={content} />
      </DocumentRenderContext.Provider>
    );
  }
  if (parsedBody?.parsed.format !== 1)
    return (
      <pre className="max-h-96 overflow-auto whitespace-pre-wrap">
        {content}
      </pre>
    );
  return (
    <DocumentRenderContext.Provider value={context}>
      <DocumentCalculationProvider snapshot={snapshot ?? query.data} currentBody={content} parsedBody={parsedBody} preview={preview}>
        <DocumentBlocks
          key={readingScope ?? JSON.stringify([workspaceId, documentId])}
          {...props}
          historyVersion={historyVersion}
          blocks={preview ? [preview.block] : parsedBody.parsed.blocks}
        />
      </DocumentCalculationProvider>
    </DocumentRenderContext.Provider>
  );
}

// Columns already passed the root's document-wide identity checks. Keep the
// root calculation snapshot and render only the validated child blocks.
function DocumentBlocks({ blocks, historyVersion, ...props }: Omit<ComponentProps<typeof ReadonlyContent>, "content"> & {
  blocks: DocumentSourceBlock[];
  historyVersion?: number;
}) {
  return (
    <div>
      {blocks.map((block) => {
        const payload = !block.readOnly && block.payload;
        const diagramKind = nativeGraphicKind(block);
        const unsupported = block.kind.startsWith("multica-") ? (
          <pre className="overflow-auto whitespace-pre-wrap">{block.content}</pre>
        ) : undefined;
        return (
          <div key={block.id} data-document-block-id={block.id}>
            {block.columns ? (
              <div className="document-columns-layout">
                <div data-document-columns="" className="document-columns-grid" style={{ gridTemplateColumns: `repeat(${block.columns.length}, minmax(0, 1fr))` }}>
                  {block.columns.map((column) => (
                    <div key={column.id} data-document-column={column.id} className="document-column">
                      <DocumentBlocks {...props} blocks={column.source.blocks} historyVersion={historyVersion} />
                    </div>
                  ))}
                </div>
              </div>
            ) : payload && diagramKind === "excalidraw" ? (
              // A new version may place the same elements far outside the previous viewport.
              <NativeExcalidraw key={historyVersion} raw={payload} fallback={unsupported} />
            ) : payload && diagramKind ? (
              <NativeDiagram key={historyVersion} raw={payload} fallback={unsupported} />
            ) : payload && block.kind === "multica-sheet" ? (
              <NativeSheet raw={payload} fallback={unsupported} />
            ) : unsupported ?? (
              <ReadonlyContent {...props} content={block.content} />
            )}
          </div>
        );
      })}
    </div>
  );
}
