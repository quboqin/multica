import type { CDPSession, Page } from "@playwright/test";

type RecordEvent = (event: string, fields?: Record<string, unknown>) => void;

// Side probes never gate or replace the original authenticated session injection.
export function observeRendererContext(page: Page, record: RecordEvent) {
  let closed = false;
  let started = false;
  let enabled = false;
  let session: CDPSession | undefined;
  let mainFrame: string | undefined;
  let probeId = 0;
  const contexts = new Map<number, { frameId?: string; defaultWorld?: boolean }>();
  const frames = new Map<string, number>();
  const probed = new Set<number>();
  const pending: Promise<unknown>[] = [];
  const frameNumber = (frameId: string | undefined) => {
    if (!frameId) return undefined;
    if (!frames.has(frameId)) frames.set(frameId, frames.size + 1);
    return frames.get(frameId);
  };
  const probeContexts = () => {
    if (!started || !enabled || closed || !session || !mainFrame) return;
    for (const [contextId, context] of contexts) {
      if (!context.defaultWorld || context.frameId !== mainFrame || probed.has(contextId) || probed.size >= 4) continue;
      probed.add(contextId);
      const fields = { probeId: ++probeId, contextId, frameOrdinal: frameNumber(context.frameId), mainFrame: true };
      record("cdp-probe-dispatched", fields);
      // A constant read-only expression distinguishes execution from Playwright's injected utility.
      pending.push(session.send("Runtime.evaluate", {
        expression: "1", contextId, returnByValue: true,
      }).then((response) => record("cdp-probe-response", {
        ...fields, exception: !!response.exceptionDetails,
        probeMatched: !response.exceptionDetails && response.result.type === "number" && response.result.value === 1,
      }), () => record("cdp-probe-rejected", fields)));
    }
  };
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
      const defaultWorld: unknown = context.auxData?.isDefault;
      const frameId: unknown = context.auxData?.frameId;
      const value = {
        ...(typeof defaultWorld === "boolean" ? { defaultWorld } : {}),
        ...(typeof frameId === "string" ? { frameId } : {}),
      };
      contexts.set(context.id, value);
      record("context-created", { contextId: context.id, defaultWorld: value.defaultWorld,
        frameOrdinal: frameNumber(value.frameId) });
      probeContexts();
    });
    cdp.on("Runtime.executionContextDestroyed", ({ executionContextId }) => {
      contexts.delete(executionContextId);
      record("context-destroyed", { contextId: executionContextId });
    });
    cdp.on("Runtime.executionContextsCleared", () => { contexts.clear(); record("contexts-cleared"); });
    cdp.on("Runtime.bindingCalled", ({ name, payload, executionContextId }) => {
      if (name !== "__multicaE2ESessionCheckpoint" || !["entered", "written"].includes(payload)) return;
      const context = contexts.get(executionContextId);
      record(payload === "entered" ? "binding-entered" : "binding-written", {
        contextId: executionContextId, frameOrdinal: frameNumber(context?.frameId),
        mainFrame: !!context?.frameId && context.frameId === mainFrame,
        defaultWorld: context?.defaultWorld,
      });
    });
    await cdp.send("Runtime.enable");
    record("cdp-enabled");
    const { frameTree } = await cdp.send("Page.getFrameTree");
    mainFrame = frameTree.frame.id;
    record("main-frame-observed", { frameOrdinal: frameNumber(mainFrame) });
    await cdp.send("Runtime.addBinding", { name: "__multicaE2ESessionCheckpoint" });
    record("binding-ready");
    enabled = true;
    probeContexts();
  }).catch(() => { if (!closed) record("cdp-failed"); });
  return {
    injectionStarted() {
      if (started || closed) return;
      started = true;
      const fields = { probeId: ++probeId };
      record("page-probe-dispatched", fields);
      pending.push(page.evaluate(() => 1).then((value) => record("page-probe-response", {
        ...fields, probeMatched: value === 1,
      }), () => record("page-probe-rejected", fields)));
      probeContexts();
    },
    async stop() {
      closed = true;
      page.off("console", consoleEvent);
      if (session) await session.detach().then(() => record("cdp-detached"), () => {});
      // Called after app.close: pending protocol work is rejected by transport shutdown.
      await attached;
      await Promise.allSettled(pending);
    },
  };
}
