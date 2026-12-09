import { spawn } from "node:child_process";
import { Buffer } from "node:buffer";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";
import { fileURLToPath, URL } from "node:url";

const worker = fileURLToPath(new URL("./mermaid-elements-worker.mjs", import.meta.url));
const maxBytes = 2097152;
const maxOutput = 8192;

/** The private container supplies network, filesystem, RSS and PID boundaries. */
export function analyzeMermaidSource(source, { signal } = {}) {
  if (typeof source !== "string" || Buffer.byteLength(source, "utf8") > maxBytes) return Promise.reject(new Error("source_size"));
  if (signal?.aborted) return Promise.reject(new Error("cancelled"));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--max-old-space-size=256", worker], {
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
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already reaped. */ }
      } else child.kill("SIGKILL");
    };
    const stop = (reason) => {
      failure ??= reason;
      terminate();
    };
    const cancel = () => stop("cancelled");
    const deadline = setTimeout(() => stop("timeout"), 9000);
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
    child.on("close", (code) => {
      terminate();
      clearTimeout(deadline);
      signal?.removeEventListener("abort", cancel);
      if (failure || code !== 0) return reject(new Error(failure ?? (code === 4 ? "parser_limit" : "parser_failed")));
      try { resolve(JSON.parse(output)); } catch { reject(new Error("invalid_output")); }
    });
    child.stdin.end(source);
  });
}
