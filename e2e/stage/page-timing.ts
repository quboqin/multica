import type { BrowserContext, Page } from "@playwright/test";

declare global {
  interface Window {
    stageDocumentTiming?: {
      tasks: { startTime: number; duration: number; context: string; attribution: string[] }[];
      totalTasks: number;
      supported: boolean;
      observer?: PerformanceObserver;
      retain: (entries: PerformanceEntry[]) => void;
    };
  }
}

export async function installDocumentTiming(context: BrowserContext) {
  await context.addInitScript(() => {
    if (window.top !== window) return;
    performance.mark("multica-document-diagnostics-enabled");
    const contexts = new Set(["self", "same-origin", "same-origin-ancestor", "same-origin-descendant", "cross-origin-ancestor", "cross-origin-descendant", "cross-origin-unreachable", "multiple-contexts"]);
    const containers = new Set(["window", "iframe", "embed", "object"]);
    const data: NonNullable<Window["stageDocumentTiming"]> = { retain(entries) {
      for (const entry of entries) {
        data.totalTasks++;
        if (data.tasks.length >= 128) continue;
        const { attribution = [] } = entry as PerformanceEntry & { attribution?: { containerType: string }[] };
        data.tasks.push({ startTime: entry.startTime, duration: entry.duration,
          context: contexts.has(entry.name) ? entry.name : "other",
          attribution: attribution.slice(0, 4).map(a => containers.has(a.containerType) ? a.containerType : "other") });
      }
    }, tasks: [], totalTasks: 0, supported: PerformanceObserver.supportedEntryTypes.includes("longtask") };
    window.stageDocumentTiming = data;
    if (data.supported) {
      data.observer = new PerformanceObserver(list => data.retain(list.getEntries()));
      data.observer.observe({ type: "longtask", buffered: true });
    }
  });
}

export async function documentTiming(page: Page) {
  return page.evaluate(() => {
    const data = window.stageDocumentTiming;
    if (data?.observer) data.retain(data.observer.takeRecords());
    data?.observer?.disconnect();
    const phases = new Set(["content-fetch-decode", "body-read-json", "source-parse", "source-commonmark", "editor-convert", "editor-set-content"].map(value => `multica-document:${value}`));
    const events = new Set(["route-commit", "content-ready", "editor-commit", "editor-initialized", "editor-paint"].map(value => 'multica-document:' + value));
    const marks = performance.getEntriesByType("mark").filter(e => events.has(e.name)).map(entry => ({ event: entry.name, startTime: entry.startTime }));
    const intervals = performance.getEntriesByType("measure").filter(entry => phases.has(entry.name)).map(entry => ({ phase: entry.name, startTime: entry.startTime, duration: entry.duration }));
    return {
      marks,
      timeOrigin: performance.timeOrigin,
      phases: intervals,
      paint: performance.getEntriesByType("paint").map(entry => ({ name: entry.name, startTime: entry.startTime })),
      longTasks: { supported: data?.supported ?? false, total: data?.totalTasks ?? 0, retained: (data?.tasks ?? []).map(task => ({
        ...task,
        overlappingPhases: [...new Set(intervals.filter(p => p.startTime < task.startTime + task.duration && task.startTime < p.startTime + p.duration).map(p => p.phase))],
      })) },
      contentRequests: performance.getEntriesByType("resource").filter(entry => /\/api\/documents\/[^/]+\/content(?:\?|$)/.test(new URL(entry.name).pathname)).slice(0, 32).map(entry => {
        const resource = entry as PerformanceResourceTiming;
        return { startTime: resource.startTime, responseStart: resource.responseStart, responseEnd: resource.responseEnd, duration: resource.duration };
      }),
      scope: "Browser performance timeline; fetch/decode includes network and schema validation; body-read-json includes waiting for the body and JSON decoding, not isolated CPU. Source-commonmark measures the initial whole-source CommonMark construction per source/column within source-parse; additional derived processing remains outside that inner interval. It is wall time including GC, not CPU time. Nested/repeated spans overlap and must not be summed. Editor setContent is synchronous dispatch, not all later React/paint work. Long task context and container categories are allowlisted. Interval overlap does not establish CPU causality. Editor paint is a double-frame observation. No source, IDs or URLs.",
    };
  });
}
