import type { CDPSession, Page } from "@playwright/test";

type RecordEvent = (event: string, fields?: Record<string, unknown>) => void;

// Observations never gate or replace the original session injection.
export function observeRendererContext(page: Page, record: RecordEvent) {
  let closed = false;
  let session: CDPSession | undefined;
  const consoleEvent = (message: { text(): string }) => {
    const events: Record<string, string> = {
      "multica-e2e:session-entered": "evaluate-entered",
      "multica-e2e:storage-written": "storage-written",
    };
    const event = events[message.text()];
    if (event) record(event);
  };
  page.on("console", consoleEvent);
  page.once("close", () => record("page-closed"));
  page.once("crash", () => record("page-crashed"));
  const attached = page.context().newCDPSession(page).then(async (cdp) => {
    session = cdp;
    if (closed) { await cdp.detach(); return; }
    record("cdp-attached");
    cdp.on("Runtime.executionContextCreated", ({ context }) => {
      // CDP's embedder-specific auxData is not consistently typed by protocol versions.
      const defaultWorld: unknown = context.auxData?.isDefault;
      record("context-created", { contextId: context.id,
        ...(typeof defaultWorld === "boolean" ? { defaultWorld } : {}) });
    });
    cdp.on("Runtime.executionContextDestroyed", ({ executionContextId }) => record("context-destroyed", { contextId: executionContextId }));
    cdp.on("Runtime.executionContextsCleared", () => record("contexts-cleared"));
    await cdp.send("Runtime.enable");
    record("cdp-enabled");
  }).catch(() => { if (!closed) record("cdp-failed"); });
  return async () => {
    closed = true;
    page.off("console", consoleEvent);
    if (session) await session.detach().then(() => record("cdp-detached"), () => {});
    // Called after app.close: pending protocol work has been rejected by transport shutdown.
    await attached;
  };
}
