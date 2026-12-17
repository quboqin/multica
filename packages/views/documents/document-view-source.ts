import { documentOutline } from "@multica/core/documents/headings";
import { parseDocumentSource } from "@multica/core/documents/source";
import { MARKDOWN_CHUNK_THRESHOLD } from "../editor/utils/parse-markdown-chunked";

export type DocumentViewSource = ReturnType<typeof parseDocumentView>;

export function parseDocumentView(body: string, scope: string, readOnly: boolean) {
  const parsed = parseDocumentSource(body);
  const source = { body, parsed, scope, readOnly };
  try {
    return { ...source, ...documentOutline(body, parsed, !readOnly && body.length > MARKDOWN_CHUNK_THRESHOLD) };
  } catch {
    // An unavailable outline must not prevent editing a valid source.
    return { ...source, headings: [], markdownRanges: undefined };
  }
}
