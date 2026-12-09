import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { createMermaidAnalysisServer } from "../packages/views/scripts/mermaid-elements-server.mjs";

async function listen(t, analyze) {
  const server = createMermaidAnalysisServer(analyze);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  const url = `http://127.0.0.1:${server.address().port}`;
  return (body, options = {}) => fetch(`${url}/analyze`, { method: "POST", body, ...options });
}

test("all callers share admission until a disconnected worker has been reaped", async (t) => {
  let enter, release, aborted;
  const started = new Promise((resolve) => { enter = resolve; });
  const cancelled = new Promise((resolve) => { aborted = resolve; });
  const reaped = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const post = await listen(t, async (_source, { signal }) => {
    calls++;
    if (calls === 1) {
      enter();
      signal.addEventListener("abort", aborted, { once: true });
      await reaped;
      throw new Error("cancelled");
    }
    return { status: "counted", count: 3 };
  });
  const controller = new AbortController();
  const first = post("private source", { signal: controller.signal }).catch(() => null);
  await started;
  let response = await post("second API replica");
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "2");
  controller.abort();
  await first;
  await cancelled;
  assert.equal((await post("still running" )).status, 503);
  release();
  await reaped;
  response = await post("after close");
  assert.equal(response.status, 200);
  assert.equal(calls, 2);
});

test("rejects invalid UTF8 and large bodies before launching a parser", async (t) => {
  let calls = 0;
  const post = await listen(t, async () => { calls++; return {}; });
  assert.equal((await post(new Uint8Array([0xff]))).status, 400);
  assert.equal((await post("x".repeat(2097153))).status, 413);
  assert.equal(calls, 0);
});

test("preserves BOM, CRLF and Unicode bytes for the authoritative source hash", async (t) => {
  let received;
  const post = await listen(t, async (source) => { received = source; return {}; });
  const source = "\uFEFFflowchart LR\r\nA[中文]-->B";
  assert.equal((await post(source)).status, 200);
  assert.equal(received, source);
});

test("deadline and unavailable results never leak parser diagnostics", async (t) => {
  const post = await listen(t, async (source) => { throw new Error(source); });
  let response = await post("timeout");
  assert.equal(response.status, 504);
  response = await post("private body and token");
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "parser_unavailable" });
});

test("private runtime has a cgroup memory ceiling and no host exposure or egress network", async () => {
  const compose = parse(await readFile(new URL("../docker-compose.diagram-analysis.yml", import.meta.url), "utf8"));
  const runtime = compose.services.mermaid;
  assert.equal(runtime.read_only, true);
  assert.equal(runtime.init, true);
  assert.equal(runtime.mem_limit, "512m");
  assert.equal(runtime.memswap_limit, runtime.mem_limit);
  assert.ok(runtime.pids_limit <= 32);
  assert.deepEqual(runtime.cap_drop, ["ALL"]);
  assert.deepEqual(runtime.security_opt, ["no-new-privileges:true"]);
  assert.equal(runtime.ports, undefined);
  assert.equal(runtime.volumes, undefined);
  assert.equal(runtime.environment, undefined);
  for (const network of runtime.networks) assert.equal(compose.networks[network].internal, true);
});
