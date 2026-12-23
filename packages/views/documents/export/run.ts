import { api } from "@multica/core/api";
import { buildReading, collectAssets } from "./model";
import { diagramRenderer } from "./graphics";
import { createDOCX, createMarkdownZIP } from "./files";

export type ExportFormat = "docx" | "pdf" | "zip";
export async function exportSavedDocument(
  documentId: string,
  workspaceId: string,
  format: ExportFormat,
  signal: AbortSignal,
) {
  const options = { workspaceId, signal };
  const current = await api.getDocumentContent(documentId, options);
  const snapshot = await api.getDocumentExportSnapshot(
    documentId,
    current.version,
    current.source_hash,
    options,
  );
  const assets = await collectAssets(
    snapshot,
    (id) =>
      api.getDocumentExportResource(
        documentId,
        id,
        snapshot.version,
        snapshot.source_hash,
        options,
      ),
    signal,
  );
  const reading = await buildReading(
    snapshot,
    assets,
    diagramRenderer(documentId, workspaceId, signal),
    signal,
  );
  signal.throwIfAborted();
  let blob: Blob;
  if (format === "zip") blob = await createMarkdownZIP(reading, signal);
  else {
    blob = await createDOCX(reading);
    signal.throwIfAborted();
    if (format === "pdf")
      blob = await api.exportDocumentPDF(
        documentId,
        snapshot.version,
        snapshot.source_hash,
        blob,
        options,
      );
  }
  // A local conversion can outlive a membership or sharing change.
  await api.getDocumentExportSnapshot(
    documentId,
    snapshot.version,
    snapshot.source_hash,
    options,
  );
  signal.throwIfAborted();
  const title =
    [...snapshot.title]
      .map((char) =>
        char.charCodeAt(0) < 32 || /[\\/:*?"<>|]/.test(char) ? "_" : char,
      )
      .join("")
      .slice(0, 80)
      .replace(/^\.+|\.+$/g, "") || "document";
  return { blob, filename: title + "-v" + snapshot.version + "." + format };
}
