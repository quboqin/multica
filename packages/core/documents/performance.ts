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

type DocumentEvent = "route-commit" | "content-ready" | "editor-commit" | "editor-initialized" | "editor-paint";

// Only the first occurrence on a cold navigation is a readiness milestone.
export function markDocumentEvent(event: DocumentEvent): boolean {
  if (typeof performance === "undefined" || !performance.getEntriesByName("multica-document-diagnostics-enabled", "mark").length) return false;
  const name = "multica-document:" + event;
  if (performance.getEntriesByName(name, "mark").length) return false;
  performance.mark(name);
  return true;
}
