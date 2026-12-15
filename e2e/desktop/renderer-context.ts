import type { CDPSession, Page } from "@playwright/test";

type RecordEvent = (event: string, fields?: Record<string, unknown>) => void;
export type DriverCall = <T>(origin: "page-probe" | "cdp-probe" | "auth", operation: () => T) => T;

export function rendererProbeMode(value: string | undefined) {
  if (value === undefined || value === "" || value === "page-first") return "page-first";
  if (value === "no-page-probe") return value;
  throw new Error("Unknown desktop probe mode");
}

// Side probes never gate or replace the original authenticated session injection.
export function observeRendererContext(page: Page, emit: RecordEvent, mode = rendererProbeMode(undefined),
  run: DriverCall = (_, operation) => operation()) {
  const record: RecordEvent = (event, fields) => emit(event, { mode, pageOrdinal: 1, authId: 1, ...fields });
  record("probe-mode");
  let closed = false;
  let pageClosed = false;
  let pageCrashed = false;
  let started = false;
  let enabled = false;
  let session: CDPSession | undefined;
  let mainFrame: string | undefined;
  let probeId = 0;
  const contexts = new Map<number, { frameId?: string; defaultWorld?: boolean }>();
  const frames = new Map<string, number>();
  const probed = new Set<number>();
  const pending: Promise<unknown>[] = [];
  const rejection = (error: unknown) => pageClosed ? "page-closed" : pageCrashed ? "page-crashed"
    : error instanceof Error && error.name === "TimeoutError" ? "timeout" : "unknown";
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
      const probe = session;
      pending.push(run("cdp-probe", () => probe.send("Runtime.evaluate", {
        expression: "1", contextId, returnByValue: true,
      })).then((response) => record("cdp-probe-response", {
        ...fields, exception: !!response.exceptionDetails,
        probeMatched: !response.exceptionDetails && response.result.type === "number" && response.result.value === 1,
      }), (error) => record("cdp-probe-rejected", { ...fields, rejection: rejection(error) })));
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
  page.once("close", () => { pageClosed = true; record("page-closed"); });
  page.once("crash", () => { pageCrashed = true; record("page-crashed"); });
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
  const injectionStarted = () => {
    if (started || closed) return;
    started = true;
    if (mode === "page-first") {
      const fields = { probeId: ++probeId };
      record("page-probe-dispatched", fields);
      pending.push(run("page-probe", () => page.evaluate(() => 1)).then((value) => record("page-probe-response", {
        ...fields, probeMatched: value === 1,
      }), (error) => record("page-probe-rejected", { ...fields, rejection: rejection(error) })));
    }
    probeContexts();
  };
  return {
    injectionStarted,
    async authenticate<T extends { readyState: string; mainWorldReady: boolean }>(operation: () => Promise<T>) {
      injectionStarted();
      // This marks the original Page call, not the earlier constant probe or callback entry.
      record("evaluate-called");
      try {
        const result = await run("auth", operation);
        record("evaluate-completed", { readyState: result.readyState, mainWorldReady: result.mainWorldReady });
        return result;
      } catch (error) {
        record("evaluate-rejected", { rejection: rejection(error) });
        throw error;
      }
    },
    async stop() {
      record("observation-stop-start");
      closed = true;
      page.off("console", consoleEvent);
      if (session) await session.detach().then(() => record("cdp-detached"), () => {});
      // Called after app.close: pending protocol work is rejected by transport shutdown.
      await attached;
      await Promise.allSettled(pending);
      record("observation-stop-end");
    },
  };
}
