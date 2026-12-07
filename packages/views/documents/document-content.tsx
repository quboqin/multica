"use client";

import { useMemo, type ComponentProps } from "react";
import { parseDocumentSource } from "@multica/core/documents/source";
import { ReadonlyContent } from "../editor/readonly-content";

export function DocumentContent({ content, ...props }: ComponentProps<typeof ReadonlyContent>) {
  const source = useMemo(() => {
    try { return parseDocumentSource(content); }
    catch { return null; }
  }, [content]);
  if (source?.format === 0) return <ReadonlyContent {...props} content={content} />;
  if (!source || source.format !== 1) return <pre className="max-h-96 overflow-auto whitespace-pre-wrap">{content}</pre>;
  return <div>{source.blocks.map((block) => <div key={block.id} data-document-block-id={block.id}>
    {block.kind.startsWith("multica-")
      ? <pre className="overflow-auto whitespace-pre-wrap">{block.content}</pre>
      : <ReadonlyContent {...props} content={block.content} />}
  </div>)}</div>;
}
