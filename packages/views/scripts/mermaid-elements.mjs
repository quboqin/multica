import { spawn } from "node:child_process";
import { Buffer } from "node:buffer";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { fileURLToPath, URL } from "node:url";

const worker = fileURLToPath(new URL("./mermaid-elements-worker.mjs", import.meta.url));
const maxBytes = 2097152;
const batchWorker = fileURLToPath(new URL("./mermaid-batch-worker.mjs", import.meta.url));

// close covers the direct child and its pipes. Init may still be reaping
// descendants. After termination only probe the group, never signal it again.
export function workerGroupGone(pid) {
  try {
    process.kill(-pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

/** The private container supplies network, filesystem, RSS and PID boundaries. */
export function analyzeMermaidSource(source, { signal } = {}) {
  if (typeof source !== "string" || Buffer.byteLength(source, "utf8") > maxBytes) return Promise.reject(new Error("source_size"));
  if (signal?.aborted) return Promise.reject(new Error("cancelled"));
  return runWorker(source, worker, [], 8192, signal);
}

export function analyzeMermaidBatch(input, rawHeaders, { signal, timeoutMs = 9000 } = {}) {
  if (!Buffer.isBuffer(input) || input.length > maxBytes) return Promise.reject(new Error("source_size"));
  return runWorker(input, batchWorker, [JSON.stringify(rawHeaders)], 4096, signal, timeoutMs);
}

function runWorker(source, path, args, maxOutput, signal, timeoutMs = 9000) {
  if (signal?.aborted) return Promise.reject(new Error("cancelled"));
  return new Promise((resolve, reject) => {
    const expires = performance.now() + Math.min(9000, timeoutMs);
    const child = spawn(process.execPath, ["--max-old-space-size=256", path, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      // Do not forward API credentials or Node injection flags to the parser.
      env: { NODE_NO_WARNINGS: "1" },
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    let failure;
    let output = "";
    let outputBytes = 0;
    const terminate = () => {
      if (process.platform !== "win32" && child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* Verify after close. */ }
      } else child.kill("SIGKILL");
    };
    const stop = (reason) => {
      failure ??= reason;
      terminate();
    };
    const cancel = () => stop("cancelled");
    const deadline = setTimeout(() => stop("timeout"), expires - performance.now());
    signal?.addEventListener("abort", cancel, { once: true });
    if (signal?.aborted) cancel();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      outputBytes += Buffer.byteLength(chunk);
      if (outputBytes > maxOutput) stop("output_size");
      else output += chunk;
    });
    // Drain, but do not retain or publish source-bearing parser exceptions.
    child.stderr.resume();
    child.stdin.on("error", () => stop("input_closed"));
    child.on("error", () => { failure ??= "spawn_failed"; });
    child.once("close", (code) => {
      terminate();
      clearTimeout(deadline);
      signal?.removeEventListener("abort", cancel);
      const finish = (backoff) => {
        if (process.platform !== "win32" && child.pid && !workerGroupGone(child.pid)) {
          const remaining = expires - performance.now();
          if (remaining > 0) {
            setTimeout(() => finish(Math.min(backoff * 2, 32)), Math.min(backoff, remaining));
            return;
          }
          // Do not extend the request deadline or admit another worker yet.
          return reject(Object.assign(new Error(failure ?? "timeout"), { pendingGroup: child.pid }));
        }
        if (performance.now() >= expires) failure ??= "timeout";
        if (failure || code !== 0) return reject(new Error(failure ?? (code === 4 ? "parser_limit" : "parser_failed")));
        try { resolve(JSON.parse(output)); } catch { reject(new Error("invalid_output")); }
      };
      finish(1);
    });
    child.stdin.end(source);
  });
}
