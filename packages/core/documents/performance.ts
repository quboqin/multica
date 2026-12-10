type DocumentPhase = "content-fetch-decode" | "body-read-json" | "source-parse" | "source-commonmark" | "editor-convert" | "editor-set-content";

/** Opt-in fixed-name measurements: no document IDs, content, URLs or credentials. */
export function startDocumentMeasure(phase: DocumentPhase): () => void {
  if (typeof performance === "undefined" || !performance.getEntriesByName("multica-document-diagnostics-enabled", "mark").length) return () => {};
  const name = `multica-document:${phase}`;
  if (performance.getEntriesByName(name, "measure").length >= 128) return () => {};
  const start = performance.now();
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    if (performance.getEntriesByName(name, "measure").length < 128) performance.measure(name, { start, end: performance.now() });
  };
}
