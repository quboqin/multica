import { performance } from "node:perf_hooks";
import { createServer } from "node:http";
import { Buffer } from "node:buffer";
import { pathToFileURL } from "node:url";
import process from "node:process";
import { TextDecoder } from "node:util";
import { setTimeout, clearTimeout } from "node:timers";
import { analyzeMermaidBatch, analyzeMermaidSource, workerGroupGone } from "./mermaid-elements.mjs";

import { decodeBatchInput } from "./diagram-batch-protocol.mjs";

/** One shared slot across API replicas; no queue or source cache. */
export function createMermaidAnalysisServer(analyze = analyzeMermaidSource, analyzeBatch = analyzeMermaidBatch) {
  let busy = false;
  let pendingGroup;
  const server = createServer(async (request, response) => {
    const send = (status, body) => {
      if (response.destroyed) return;
      response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store", Connection: "close" });
      response.end(JSON.stringify(body));
    };
    if (request.method === "GET" && request.url === "/health") return send(200, { contract: "diagram-elements-v1", parser: "mermaid@11.14.0" });
    const batch = request.url === "/analyze-batch";
    if (request.method !== "POST" || (!batch && request.url !== "/analyze")) return send(404, { error: "not_found" });
    if (pendingGroup && workerGroupGone(pendingGroup)) pendingGroup = undefined;
    if (busy || pendingGroup) {
      response.setHeader("Retry-After", "2");
      return send(503, { error: "parser_busy" });
    }
    busy = true;
    const started = performance.now();
    const controller = new globalThis.AbortController();
    const cancel = () => controller.abort();
    response.once("close", cancel);
    const uploadDeadline = setTimeout(() => {
      send(408, { error: "input_timeout" });
      request.destroy();
      cancel();
    }, 9000);
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of request) {
        bytes += chunk.length;
        if (bytes > 2097152) return send(413, { error: "source_size" });
        chunks.push(chunk);
      }
      clearTimeout(uploadDeadline);
      if (batch) {
        const input = Buffer.concat(chunks);
        try { decodeBatchInput(input, request.rawHeaders, "mermaid"); }
        catch { return send(400, { error: "batch_protocol" }); }
        const timeoutMs = 9000 - (performance.now() - started);
        if (timeoutMs <= 0) throw new Error("timeout");
        const result = await analyzeBatch(input, request.rawHeaders, { signal: controller.signal, timeoutMs });
        if (Buffer.byteLength(JSON.stringify(result)) > 4096) throw new Error("output_size");
        return send(200, result);
      }
      let source;
      try { source = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks)); }
      catch { return send(400, { error: "invalid_utf8" }); }
      const result = await analyze(source, { signal: controller.signal });
      send(200, result);
    } catch (error) {
      pendingGroup = error.pendingGroup;
      // Never expose parser exceptions, source or host paths.
      send(error.message === "timeout" ? 504 : 503, { error: error.message === "timeout" ? "parser_timeout" : error.message === "parser_limit" ? "parser_limit" : "parser_unavailable" });
    } finally {
      clearTimeout(uploadDeadline);
      // A group still present at the deadline keeps admission closed.
      response.off("close", cancel);
      busy = false;
    }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 5000;
  server.maxConnections = 16;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createMermaidAnalysisServer();
  server.listen(8080, "0.0.0.0");
  // Container init owns final signal forwarding/reaping, including an active worker.
  process.on("SIGTERM", () => { server.closeAllConnections(); server.close(); });
}
