const { appendFileSync, openSync, closeSync, fstatSync, readSync } = require("node:fs");
const { join } = require("node:path");
const { createHash } = require("node:crypto");
const { safeRendererEvent } = require("./renderer-progress.cjs");

const phases = new Set([
  "api-fixture", "binary", "launch", "tracing", "first-window", "window-size",
  "session-injection", "reload", "first-assertion", "workspace-query", "test",
  "failure-screenshot", "trace-stop", "app-close", "api-cleanup",
]);
const mainEvents = new Set([
  "bootstrap", "ready", "window-created", "product-load", "product-loaded",
  "uncaught-exception", "exit",
]);

function tail(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size, buffer = Buffer.alloc(Math.min(size, 8192));
    readSync(fd, buffer, 0, buffer.length, Math.max(0, size - buffer.length));
    return buffer.toString("utf8").split("\n").filter(Boolean).slice(-8);
  } catch { return []; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function safeMainTail(file) {
  // Product logs may include document text and credentials. Export only shape/fingerprints.
  return tail(file).map((line) => ({
    bytes: Buffer.byteLength(line), sha256: createHash("sha256").update(line).digest("hex"),
    category: /error|exception|fatal/i.test(line) ? "error" : /warn/i.test(line) ? "warning" : "other",
  }));
}

function recordMainEvent(profile, event, code) {
  if (!mainEvents.has(event)) throw new Error("Unknown desktop main event");
  appendFileSync(join(profile, "main-events.jsonl"), JSON.stringify({
    event, at: new Date().toISOString(), pid: process.pid,
    ...(Number.isInteger(code) ? { code } : {}),
  }) + "\n");
}

function createProgress(profile, emit = (event) => console.log(JSON.stringify(event))) {
  let active, ownedPID, exitCode, firstWindow = false;
  const record = (event, fields = {}) => emit({ desktopFixture: event, at: new Date().toISOString(), ...fields });
  const snapshot = () => {
    const events = tail(join(profile, "main-events.jsonl")).flatMap((line) => {
      try {
        const value = JSON.parse(line);
        return mainEvents.has(value.event) && Number.isInteger(value.pid)
          ? [{ event: value.event, pid: value.pid, code: Number.isInteger(value.code) ? value.code : undefined }] : [];
      } catch { return []; }
    });
    const rendererEvents = tail(join(profile, "renderer-events.jsonl")).flatMap((line) => {
      try { const value = JSON.parse(line); const safe = safeRendererEvent(value.event, value); return safe ? [safe] : []; }
      catch { return []; }
    });
    const authMarkers = tail(join(profile, "auth-markers.jsonl")).flatMap(line => {
      try { const entry = JSON.parse(line); return safeRendererEvent(entry.event, entry) ?? []; }
      catch { return []; }
    });
    record("snapshot", { phase: active, ownedPID, exitCode, firstWindow, mainEvents: events, rendererEvents, authMarkers,
      mainTail: safeMainTail(join(profile, "main.log")) });
  };
  const timer = setInterval(() => { if (active) snapshot(); }, 5000);
  timer.unref();
  return {
    async phase(name, operation) {
      if (!phases.has(name)) throw new Error("Unknown desktop fixture phase");
      const previous = active;
      active = name; record("begin", { phase: name });
      try { const value = await operation(); record("end", { phase: name }); return value; }
      catch (error) { record("failed", { phase: name }); snapshot(); throw error; }
      finally { active = previous; }
    },
    process(child) {
      ownedPID = child.pid; record("process", { ownedPID });
      child.once("exit", (code) => { exitCode = code; record("exit", { ownedPID, exitCode }); });
    },
    firstWindow() { firstWindow = true; record("first-window", { ownedPID }); },
    renderer(event, fields) { const safe = safeRendererEvent(event, fields); if (safe) record("renderer", safe); },
    snapshot,
    close() { clearInterval(timer); snapshot(); },
  };
}

module.exports = { createProgress, recordMainEvent, safeMainTail };
