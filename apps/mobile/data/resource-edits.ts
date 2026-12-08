import type { UpdateIssueRequest } from "@multica/core/types";
import { documentFormat } from "@multica/core/documents/source";

export function isUnsupportedDocument(document: {
  document_format?: number;
  description?: string | null;
}): boolean {
  return (
    (document.document_format ?? 0) !== 0 ||
    documentFormat(document.description ?? "") !== 0
  );
}

export interface DocumentBase {
  title: string;
  body: string;
  revision: number;
}

export function buildDocumentUpdate(
  base: DocumentBase,
  title: string,
  body: string,
): UpdateIssueRequest {
  if (
    isUnsupportedDocument({ description: base.body }) ||
    isUnsupportedDocument({ description: body })
  ) {
    throw new Error("This document format requires the web or desktop editor");
  }
  return {
    title: title.trim(),
    title_base: base.title,
    description: body,
    description_base: base.body,
    expected_document_revision: base.revision,
  };
}

export function editableFieldValue(type: string, input: string): unknown {
  if (type === "number") {
    if (!input.trim()) return null;
    const value = Number(input);
    return Number.isFinite(value) ? value : undefined;
  }
  if (type === "text" || type === "date") return input || null;
  return undefined;
}
