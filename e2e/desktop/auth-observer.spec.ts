import { expect, test } from "@playwright/test";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const local = createRequire(resolve("package.json"));
const { observeAuthCall } = local("./e2e/desktop/auth-observer.cjs");
const { safeRendererEvent } = local("./e2e/desktop/renderer-progress.cjs");

// This checks the actual Playwright driver without starting a desktop session.
for (const pending of [false, true]) {
  test("original Page protocol is scoped and redacted with concurrent probe " + pending, async ({ page }) => {
    const events: Array<{ event: string; requestId?: number; method?: string; category?: string; monotonicMs: number }> = [];
    const observer = observeAuthCall(page, (name: string, fields: object) => events.push(safeRendererEvent(name, fields)));
    try {
      const side = pending ? page.evaluate(() => 1) : undefined;
      const value = await observer.run(() => page.evaluate((input) => input, "private-synthetic-value"));
      expect(value).toBe("private-synthetic-value");
      await side;
      observer.snapshot();
    } finally { observer.stop(); }
    const names = events.map(e => e.event);
    expect(names).toEqual(expect.arrayContaining(["observer-ready", "page-request", "frame-entered", "world-wait", "world-ready", "helper-wait", "helper-ready", "before-close"]));
    const requests = events.filter(e => e.method === "Runtime.callFunctionOn");
    expect(requests.map(e => e.event)).toEqual(["protocol-sent", "protocol-received"]);
    expect(requests[0]?.requestId).toEqual(requests[1]?.requestId);
    expect(requests[1]?.category).toBe("response");
    expect(events.every((e, i) => Number.isFinite(e.monotonicMs) && (!i || events[i-1]!.monotonicMs <= e.monotonicMs))).toBe(true);
    expect(JSON.stringify(events)).not.toContain("private-synthetic-value");
    const observed = events.length;
    expect(await page.evaluate(() => 2)).toBe(2);
    expect(events).toHaveLength(observed);
  });
}
