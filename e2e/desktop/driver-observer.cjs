const { AsyncLocalStorage } = require("node:async_hooks");
const { createRequire } = require("node:module");
const { dirname, join } = require("node:path");

// The in-process driver binds _onMessage during connection construction.
// Install before launch. Never issue a CDP command or retain protocol payloads.
function lockedDriver() {
  const test = createRequire(require.resolve("@playwright/test/package.json"));
  const playwright = createRequire(test.resolve("playwright/package.json"));
  if (playwright("playwright-core/package.json").version !== "1.58.2")
    throw new Error("Review passive observation against the new Playwright version");
  const server = join(dirname(playwright.resolve("playwright-core/package.json")), "lib/server");
  const { CRConnection } = require(join(server, "chromium/crConnection.js"));
  const { Frame, FrameManager } = require(join(server, "frames.js"));
  return { CRConnection, Frame, FrameManager };
}

function observeDriver(emit, { CRConnection, Frame, FrameManager } = lockedDriver()) {
  const scope = new AsyncLocalStorage();
  const restore = [];
  const connections = new Map(), frames = new Map(), waits = new Map();
  let stopped = false;
  function ordinal(map, key) {
    if (key == null) return undefined;
    if (!map.has(key)) map.set(key, map.size + 1);
    return map.get(key);
  }
  function record(event, fields = {}) {
    if (!stopped) emit(event, { pageOrdinal: 1, authId: 1, monotonicMs: Number(process.hrtime.bigint()) / 1e6, ...fields });
  }
  function connection(driver) {
    if (!connections.has(driver)) {
      const state = { connectionOrdinal: connections.size + 1, channels: new Map(), requests: new Map() };
      connections.set(driver, state);
      record("driver-connection", { connectionOrdinal: state.connectionOrdinal });
    }
    return connections.get(driver);
  }
  function address(state, channel, frame) {
    return { connectionOrdinal: state.connectionOrdinal, channelOrdinal: ordinal(state.channels, channel || ""),
      frameOrdinal: ordinal(frames, frame) };
  }
  function binding(frame) {
    const client = frame._page.delegate._mainFrameSession?._client;
    if (!client || frame._parentFrame) return;
    const data = frame._contextData.get("main");
    return { ...address(connection(client._connection), client._sessionId, frame._id), mainFrame: true,
      waitOrdinal: ordinal(waits, data.contextPromise), contextId: data.context?.delegate._contextId };
  }
  function sent(driver, [channel, method, params], requestId) {
    const state = connection(driver);
    const operation = scope.getStore();
    const evaluation = method === "Runtime.evaluate" || method === "Runtime.callFunctionOn";
    if (evaluation ? !operation : !["Target.setAutoAttach", "Page.enable", "Page.getFrameTree",
      "Runtime.enable", "Runtime.runIfWaitingForDebugger"].includes(method)) return;
    const source = address(state, channel);
    const world = operation?.world;
    const matched = world?.connectionOrdinal === source.connectionOrdinal && world.channelOrdinal === source.channelOrdinal;
    const fields = { ...source, ...(matched ? world : {}), origin: operation?.origin ?? "setup", requestId, method,
      contextId: params?.contextId ?? params?.executionContextId ?? (matched ? world.contextId : undefined) };
    state.requests.set(requestId, fields);
    record("driver-sent", fields);
  }
  function received(driver, [message]) {
    const state = connection(driver);
    const { id, method, params, sessionId } = message;
    if (id !== undefined) {
      const fields = state.requests.get(id);
      if (!fields) return;
      state.requests.delete(id);
      record("driver-received", { ...fields, category: message.error ? "protocol-error"
        : message.result?.exceptionDetails ? "exception" : "response" });
      const frame = message.result?.frameTree?.frame;
      if (fields.method === "Page.getFrameTree" && frame)
        record("driver-tree", { ...address(state, sessionId, frame.id), mainFrame: !frame.parentId });
    } else if (method === "Target.attachedToTarget" && params.targetInfo.type === "page") {
      record("driver-attached", address(state, params.sessionId));
    } else if (method === "Page.frameNavigated") {
      record("driver-navigation", { ...address(state, sessionId, params.frame.id), mainFrame: !params.frame.parentId });
    } else if (method === "Runtime.executionContextCreated" && params.context.auxData?.isDefault) {
      record("driver-default", { ...address(state, sessionId, params.context.auxData.frameId),
        contextId: params.context.id, defaultWorld: true });
    } else if (method === "Runtime.executionContextDestroyed") {
      record("driver-destroyed", { ...address(state, sessionId), contextId: params.executionContextId });
    } else if (method === "Runtime.executionContextsCleared") {
      record("driver-cleared", address(state, sessionId));
    }
  }
  function hook(prototype, name, listener, before = false) {
    const original = prototype[name];
    if (typeof original !== "function") throw new Error("Unsupported Playwright driver");
    function observed(...args) {
      const inspect = (value) => {
        if (stopped) return;
        try { listener(this, args, value); }
        catch { record("observer-unavailable"); }
      };
      if (before) inspect();
      const value = original.apply(this, args);
      if (!before) inspect(value);
      return value;
    }
    prototype[name] = observed;
    restore.push(() => { if (prototype[name] === observed) prototype[name] = original; });
  }
  function stop() {
    if (stopped) return;
    for (const { connectionOrdinal, requests } of connections.values())
      record("driver-stop", { connectionOrdinal, outstanding: requests.size });
    stopped = true;
    while (restore.length) restore.pop()();
    scope.disable();
    connections.clear();
    frames.clear();
    waits.clear();
  }
  try {
    hook(CRConnection.prototype, "_rawSend", sent);
    hook(CRConnection.prototype, "_onMessage", received, true);
    hook(FrameManager.prototype, "frameAttached", (_, args, frame) => {
      const fields = binding(frame);
      if (fields) record("driver-frame", fields);
    });
    hook(Frame.prototype, "_setContext", (frame, [world, context]) => {
      const fields = world === "main" && binding(frame);
      if (fields) record(context ? "driver-bound" : "driver-reset", fields);
    });
    hook(Frame.prototype, "_context", (frame, [world], promise) => {
      const operation = scope.getStore();
      const fields = operation && world === "main" && binding(frame);
      if (!fields) return;
      const { origin } = operation;
      record("driver-wait", { ...fields, origin });
      promise.then(context => {
        operation.world = { ...fields, contextId: context.delegate._contextId };
        record("driver-awake", { ...operation.world, origin });
      }, () => record("driver-rejected", { ...fields, origin }));
    });
    record("driver-ready");
  } catch (error) { stop(); throw error; }
  return { run: (origin, operation) => scope.run({ origin }, operation), stop };
}

module.exports = { observeDriver };
