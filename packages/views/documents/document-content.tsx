"use client";

import "../editor/extensions/document-columns.css";
import { useMemo, type ComponentProps } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "@multica/core/api";
import { parseDocumentSource, type DocumentSourceBlock } from "@multica/core/documents/source";
import type { DocumentBlockPreview } from "@multica/core/documents/diff";
import type { DocumentViewSource } from "./document-view-source";
import { readSheet } from "@multica/core/documents/sheet";
import { readDiagram } from "@multica/core/documents/diagram";
import { DocumentRenderContext } from "./document-render-context";
import { readExcalidrawSource } from "@multica/core/documents/excalidraw";
import { NativeExcalidraw } from "./native-excalidraw";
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
  documentSource,
  readingScope,
  block: preview,
  ...props
}: ComponentProps<typeof ReadonlyContent> & {
  documentId?: string;
  workspaceId?: string;
  snapshot?: DocumentCalculationSnapshot;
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
        <DocumentBlocks {...props} blocks={preview ? [preview.block] : parsedBody.parsed.blocks} />
      </DocumentCalculationProvider>
    </DocumentRenderContext.Provider>
  );
}

// Columns already passed the root's document-wide identity checks. Keep the
// root calculation snapshot and render only the validated child blocks.
function DocumentBlocks({ blocks, ...props }: Omit<ComponentProps<typeof ReadonlyContent>, "content"> & {
  blocks: DocumentSourceBlock[];
}) {
  return (
    <div>
      {blocks.map((block) => {
        let sheet = false;
        let diagram = false;
        let canvas = false;
        if(block.kind === "multica-diagram" && block.payload && !block.readOnly) {
          try { readDiagram(block.payload); diagram=true; } catch { try { readExcalidrawSource(block.payload); canvas=true; } catch { /* Preserve unsupported source. */ } }
        }
        if (
          block.kind === "multica-sheet" &&
          block.payload &&
          !block.readOnly
        ) {
          try {
            readSheet(block.payload);
            sheet = true;
          } catch {
            /* Preserve invalid historical source for inspection. */
          }
        }
        return (
          <div key={block.id} data-document-block-id={block.id}>
            {block.columns ? (
              <div className="document-columns-layout">
                <div data-document-columns="" className="document-columns-grid" style={{ gridTemplateColumns: `repeat(${block.columns.length}, minmax(0, 1fr))` }}>
                  {block.columns.map((column) => (
                    <div key={column.id} data-document-column={column.id} className="document-column">
                      <DocumentBlocks {...props} blocks={column.source.blocks} />
                    </div>
                  ))}
                </div>
              </div>
            ) : canvas ? <NativeExcalidraw raw={block.payload!} /> : diagram ? <NativeDiagram raw={block.payload!} /> : sheet ? (
              <NativeSheet raw={block.payload!} />
            ) : block.kind.startsWith("multica-") ? (
              <pre className="overflow-auto whitespace-pre-wrap">
                {block.content}
              </pre>
            ) : (
              <ReadonlyContent {...props} content={block.content} />
            )}
          </div>
        );
      })}
    </div>
  );
}
