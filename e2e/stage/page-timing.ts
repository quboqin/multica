import type { BrowserContext, Page } from "@playwright/test";

declare global {
  interface Window {
    stageDocumentTiming?: {
      tasks: { startTime: number; duration: number }[];
      totalTasks: number;
      supported: boolean;
      observer?: PerformanceObserver;
    };
  }
}

export async function installDocumentTiming(context: BrowserContext) {
  await context.addInitScript(() => {
    if (window.top !== window) return;
    performance.mark("multica-document-diagnostics-enabled");
    const data: NonNullable<Window["stageDocumentTiming"]> = { tasks: [], totalTasks: 0, supported: PerformanceObserver.supportedEntryTypes.includes("longtask") };
    window.stageDocumentTiming = data;
    if (data.supported) {
      data.observer = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          data.totalTasks++;
          if (data.tasks.length < 128) data.tasks.push({ startTime: entry.startTime, duration: entry.duration });
        }
      });
      data.observer.observe({ type: "longtask", buffered: true });
    }
  });
}

export async function documentTiming(page: Page) {
  return page.evaluate(() => {
    const data = window.stageDocumentTiming;
    for (const entry of data?.observer?.takeRecords() ?? []) {
      data!.totalTasks++;
      if (data!.tasks.length < 128) data!.tasks.push({ startTime: entry.startTime, duration: entry.duration });
    }
    data?.observer?.disconnect();
    const phases = new Set(["content-fetch-decode", "body-read-json", "source-parse", "source-commonmark", "editor-convert", "editor-set-content"].map(value => `multica-document:${value}`));
    return {
      timeOrigin: performance.timeOrigin,
      phases: performance.getEntriesByType("measure").filter(entry => phases.has(entry.name)).map(entry => ({ phase: entry.name, startTime: entry.startTime, duration: entry.duration })),
      paint: performance.getEntriesByType("paint").map(entry => ({ name: entry.name, startTime: entry.startTime })),
      longTasks: { supported: data?.supported ?? false, total: data?.totalTasks ?? 0, retained: data?.tasks ?? [] },
      contentRequests: performance.getEntriesByType("resource").filter(entry => /\/api\/documents\/[^/]+\/content(?:\?|$)/.test(new URL(entry.name).pathname)).slice(0, 32).map(entry => {
        const resource = entry as PerformanceResourceTiming;
        return { startTime: resource.startTime, responseStart: resource.responseStart, responseEnd: resource.responseEnd, duration: resource.duration };
      }),
      scope: "Browser performance timeline; fetch/decode includes network and schema validation; body-read-json includes waiting for the body and JSON decoding, not isolated CPU. Source-commonmark measures the initial whole-source CommonMark construction per source/column within source-parse; additional derived processing remains outside that inner interval. It is wall time including GC, not CPU time. Nested/repeated spans overlap and must not be summed. Editor setContent is synchronous dispatch, not all later React/paint work. No source, IDs, URLs or attribution payloads.",
    };
  });
}
