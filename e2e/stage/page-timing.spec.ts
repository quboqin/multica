import { expect, test } from "@playwright/test";
import { documentTiming, installDocumentTiming } from "./page-timing";

test("Stage timing retains safe numeric intervals and real long tasks without payloads", async ({ browser }) => {
  const context = await browser.newContext();
  try {
    await installDocumentTiming(context);
    const page = await context.newPage();
    await page.route("http://timing.test/**", route => route.fulfill({ contentType: "text/html", body: "<p>Timing probe</p>" }));
    await page.goto("http://timing.test/");
    await page.evaluate(() => {
      performance.mark("multica-document:content-ready", { detail: "secret-document-body" });
      performance.mark("multica-document:secret-document-body");
      performance.measure("secret-document-body", { start: 0, duration: 1 });
      performance.measure("multica-document:source-parse", { start: 0, duration: 2 });
      performance.measure("multica-document:source-commonmark", { start: 0.5, duration: 1 });
      setTimeout(() => {
        const start = performance.now();
        const end = start + 60;
        while (performance.now() < end) { /* Synthetic page task, not a product benchmark. */ }
        performance.measure("multica-document:editor-convert", { start, end });
      }, 0);
    });
    await expect.poll(() => page.evaluate(() => window.stageDocumentTiming?.totalTasks ?? 0)).toBeGreaterThan(0);
    const result = await documentTiming(page);
    expect(result.phases.slice(0, 2)).toEqual([
      { phase: "multica-document:source-parse", startTime: 0, duration: 2 },
      { phase: "multica-document:source-commonmark", startTime: 0.5, duration: 1 },
    ]);
    expect(result.marks.map(m => m.event)).toEqual(["multica-document:content-ready"]);
    expect(result.longTasks.retained.some(task => task.context === "self" && task.overlappingPhases.includes("multica-document:editor-convert"))).toBe(true);
    expect(result.longTasks.supported).toBe(true);
    expect(result.longTasks.retained.some(task => task.duration >= 50)).toBe(true);
    expect(JSON.stringify(result)).not.toContain("secret-document-body");
    expect(JSON.stringify(result)).not.toContain("timing.test");
  } finally { await context.close(); }
});
