const { AsyncLocalStorage } = require("node:async_hooks");

// Observe only the original Page operation in the locked, in-process driver.
// A concurrent constant probe must not be attributed to authentication.
function observeAuthCall(page, emit) {
  const scope = new AsyncLocalStorage();
  const restore = [];
  const requests = new Map();
  let last = "observer-start", closed = false;
  const record = (event, fields = {}) => {
    if (closed) return;
    last = event;
    emit(event, { authId: 1, pageOrdinal: 1, monotonicMs: Number(process.hrtime.bigint()) / 1e6, ...fields });
  };
  function wrap(object, key, handler) {
    const original = object[key];
    if (typeof original !== "function") throw new Error("unsupported local driver");
    const own = Object.hasOwn(object, key);
    const replacement = function (...args) {
      return handler(() => original.apply(this, args), args[0]);
    };
    object[key] = replacement;
    restore.push(() => {
      if (object[key] !== replacement) return;
      if (own) object[key] = original;
      else delete object[key];
    });
  }
  const stop = () => {
    if (closed) return;
    closed = true;
    while (restore.length) restore.pop()();
    scope.disable();
  };
  function observeContext(context) {
    if (closed) return;
    const contextId = context.delegate._contextId;
    record("world-ready", { contextId });
    wrap(context, "utilityScript", run => {
      if (!scope.getStore()) return run();
      record("helper-wait", { contextId });
      const helper = run();
      helper.then(() => record("helper-ready", { contextId }), () => record("helper-failed", { contextId }));
      return helper;
    });
    const transport = context.delegate._client._connection._transport;
    wrap(transport, "send", (send, message) => {
      const observe = scope.getStore() && ["Runtime.evaluate", "Runtime.callFunctionOn"].includes(message.method);
      const value = send();
      if (observe) {
        const fields = { contextId, requestId: message.id, method: message.method };
        requests.set(message.id, fields);
        record("protocol-sent", fields);
      }
      return value;
    });
    wrap(transport, "onmessage", (receive, message) => {
      const fields = requests.get(message.id);
      if (fields) {
        requests.delete(message.id);
        record("protocol-received", { ...fields, category: message.error ? "protocol-error"
          : message.result?.exceptionDetails ? "exception" : "response" });
      }
      return receive();
    });
  }
  try {
    const frame = page._connection.toImpl(page.mainFrame());
    wrap(frame, "evaluateExpression", run => {
      if (scope.getStore()) record("frame-entered");
      return run();
    });
    wrap(frame, "_context", (run, world) => {
      if (!scope.getStore() || world !== "main") return run();
      record("world-wait");
      const context = run();
      context.then(value => {
        try { observeContext(value); }
        catch { record("observer-unavailable"); }
      }, () => record("world-failed"));
      return context;
    });
    record("observer-ready");
  } catch { record("observer-unavailable"); }
  return {
    run(operation) {
      record("page-request");
      return scope.run(true, operation);
    },
    snapshot() {
      emit("before-close", { authId: 1, pageOrdinal: 1, last, outstanding: requests.size,
        monotonicMs: Number(process.hrtime.bigint()) / 1e6 });
    },
    stop,
  };
}
module.exports = { observeAuthCall };
