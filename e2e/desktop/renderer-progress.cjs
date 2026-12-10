const { appendFileSync } = require("node:fs");
const { join } = require("node:path");

const events = new Set([
  "created", "loading", "loaded", "dom-ready", "navigation", "load-failed",
  "unresponsive", "responsive", "gone", "destroyed", "preload-error", "snapshot",
  "cdp-attached", "cdp-enabled", "cdp-failed", "cdp-detached", "context-created",
  "context-destroyed", "contexts-cleared", "evaluate-called", "evaluate-entered",
  "storage-written", "evaluate-completed", "page-closed", "page-crashed",
  "cdp-probe-dispatched", "cdp-probe-response", "cdp-probe-rejected",
  "page-probe-dispatched", "page-probe-response", "page-probe-rejected",
  "main-frame-observed", "binding-ready", "binding-entered", "binding-written",
  "probe-mode", "evaluate-rejected", "observation-stop-start", "observation-stop-end",
]);
const numbers = ["authId", "pageOrdinal", "probeId", "frameOrdinal", "webContentsId", "rendererPID", "frameProcessId", "frameRoutingId", "contextId", "exitCode", "errorCode", "cpuPercent", "workingSetKiB"];
const booleans = ["exception", "probeMatched", "destroyed", "loading", "mainFrame", "defaultWorld", "mainWorldReady"];
const enums = {
  mode: ["page-first", "no-page-probe"],
  rejection: ["page-closed", "page-crashed", "timeout", "unknown"],
  scheme: ["file:", "http:", "https:", "about:", "data:", "other"],
  readyState: ["loading", "interactive", "complete"],
  reason: ["clean-exit", "abnormal-exit", "killed", "crashed", "oom", "launch-failed", "integrity-failure", "unknown"],
};
function safeRendererEvent(event, fields = {}) {
  if (!events.has(event)) return null;
  const result = { event };
  if (typeof fields.at === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(fields.at) && Number.isFinite(Date.parse(fields.at))) result.at = fields.at;
  for (const key of numbers) if (Number.isFinite(fields[key])) result[key] = fields[key];
  for (const key of booleans) if (typeof fields[key] === "boolean") result[key] = fields[key];
  for (const [key, values] of Object.entries(enums)) if (values.includes(fields[key])) result[key] = fields[key];
  return result;
}
function scheme(url) {
  try { const value = new URL(url).protocol; return enums.scheme.includes(value) ? value : "other"; }
  catch { return "other"; }
}
function observeRenderers(app, profile) {
  const windows = new Set();
  const record = (contents, event, fields = {}) => {
    const destroyed = contents.isDestroyed();
    const state = { webContentsId: contents.id, destroyed, ...fields };
    if (!destroyed) {
      state.rendererPID = contents.getOSProcessId();
      state.loading = contents.isLoadingMainFrame();
      state.scheme = scheme(contents.getURL());
      try {
        state.frameProcessId = contents.mainFrame.processId;
        state.frameRoutingId = contents.mainFrame.routingId;
      } catch { /* Main frame can disappear between navigation events. */ }
      const metric = app.getAppMetrics().find((item) => item.pid === state.rendererPID);
      state.cpuPercent = metric?.cpu?.percentCPUUsage;
      state.workingSetKiB = metric?.memory?.workingSetSize;
    }
    appendFileSync(join(profile, "renderer-events.jsonl"), JSON.stringify({ ...safeRendererEvent(event, state), at: new Date().toISOString() }) + "\n");
  };
  app.on("web-contents-created", (_event, contents) => {
    windows.add(contents); record(contents, "created");
    for (const [source, target] of [["did-start-loading", "loading"], ["did-stop-loading", "loaded"], ["dom-ready", "dom-ready"], ["unresponsive", "unresponsive"], ["responsive", "responsive"], ["preload-error", "preload-error"]]) {
      contents.on(source, () => record(contents, target));
    }
    contents.on("did-frame-navigate", (_event, _url, _status, _text, mainFrame) => record(contents, "navigation", { mainFrame }));
    contents.on("did-fail-load", (_event, errorCode, _description, _url, mainFrame) => record(contents, "load-failed", { errorCode, mainFrame }));
    contents.on("render-process-gone", (_event, details) => record(contents, "gone", { reason: details.reason, exitCode: details.exitCode }));
    contents.once("destroyed", () => { windows.delete(contents); record(contents, "destroyed"); });
  });
  const timer = setInterval(() => { for (const contents of windows) record(contents, "snapshot"); }, 5000);
  timer.unref();
  app.once("will-quit", () => clearInterval(timer));
}
module.exports = { safeRendererEvent, observeRenderers, scheme };
