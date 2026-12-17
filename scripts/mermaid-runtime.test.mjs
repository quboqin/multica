import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import process from "node:process";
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

test("a group pending at the deadline blocks admission until ESRCH", async (t) => {
  let calls = 0;
  const post = await listen(t, async () => {
    if (++calls === 1) throw Object.assign(new Error("timeout"), { pendingGroup: 12345 });
    return { status: "counted" };
  });
  let result;
  const kill = process.kill.bind(process);
  t.mock.method(process, "kill", (pid, signal) => {
    if (pid !== -12345) return kill(pid, signal);
    assert.equal(signal, 0);
    if (result) throw Object.assign(new Error(), { code: result });
    return true;
  });
  assert.equal((await post("first")).status, 504);
  for (result of [undefined, "EPERM", "EINVAL"]) {
    const response = await post("blocked");
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "parser_busy" });
    assert.equal(calls, 1);
  }
  result = "ESRCH";
  assert.equal((await post("next")).status, 200);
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

const batchVector = JSON.parse(await readFile(new URL("../server/internal/diagramanalysis/testdata/batch-v1.json", import.meta.url), "utf8")).parts[0];
const batchHeaders = Object.fromEntries([ ["Content-Type", "application/octet-stream"], ...["protocol", "contract", "parser", "candidateHash", "batchHash", "subsetHash", "totalItems", "assignedItems"].map((key) => ["X-Multica-" + key.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()), String(batchVector.response[key])]) ]);

test("batch and single requests share the slot until cancelled worker close", async (t) => {
  let enter, release, aborted;
  const entered = new Promise((r) => { enter = r; });
  const cancelled = new Promise((r) => { aborted = r; });
  const reaped = new Promise((r) => { release = r; });
  const server = createMermaidAnalysisServer(async () => ({ count: 3 }), async (bytes, _headers, { signal, timeoutMs }) => {
    assert.ok(timeoutMs > 0 && timeoutMs <= 9000);
    assert.deepEqual(bytes, Buffer.from(batchVector.framesHex, "hex"));
    enter(); signal.addEventListener("abort", aborted, { once: true });
    await reaped; throw new Error("cancelled");
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); return new Promise((r) => server.close(r)); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const controller = new AbortController();
  const first = fetch(url + "/analyze-batch", { method: "POST", headers: batchHeaders, body: Buffer.from(batchVector.framesHex, "hex"), signal: controller.signal }).catch(() => null);
  const single = () => fetch(url + "/analyze", { method: "POST", body: "flowchart LR\nA-->B" });
  await entered;
  const busy = await single(); assert.equal(busy.status, 503); assert.equal(busy.headers.get("Retry-After"), "2");
  controller.abort(); await first; await cancelled; assert.equal((await single()).status, 503);
  release(); await reaped; assert.equal((await single()).status, 200);
});

test("batch rejects malformed binding before launch and bounds output without diagnostics", async (t) => {
  let calls = 0;
  const server = createMermaidAnalysisServer(undefined, async () => { calls++; return { source: "PRIVATE".repeat(1000) }; });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); return new Promise((r) => server.close(r)); });
  const url = `http://127.0.0.1:${server.address().port}/analyze-batch`;
  const post = (body, headers = batchHeaders) => fetch(url, { method: "POST", headers, body });
  assert.equal((await post(Buffer.from(batchVector.framesHex, "hex"), {})).status, 400);
  assert.equal((await post(Buffer.from([0xff]))).status, 400);
  assert.equal((await post(Buffer.alloc(2097153))).status, 413); assert.equal(calls, 0);
  const response = await post(Buffer.from(batchVector.framesHex, "hex"));
  assert.equal(response.status, 503); assert.deepEqual(await response.json(), { error: "parser_unavailable" }); assert.equal(calls, 1);
});
