import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import process from "node:process";
import { mermaidFamilyCases } from "../packages/views/scripts/mermaid-element-cases.ts";

// Explicit integration command against an already-started private test container.
// Never starts Docker or touches other containers from the default test suite.
const container = process.argv[2];
assert.match(container ?? "", /^magi77-[a-z0-9-]+$/);
const info = JSON.parse(execFileSync("docker", ["inspect", container], { encoding: "utf8" }))[0];
const networks = Object.values(info.NetworkSettings.Networks);
assert.equal(networks.length, 1);
const network = JSON.parse(execFileSync("docker", ["network", "inspect", networks[0].NetworkID], { encoding: "utf8" }))[0];
assert.equal(network.Internal, true);
assert.deepEqual(info.HostConfig.PortBindings, {});
assert.equal(info.HostConfig.ReadonlyRootfs, true);
assert.equal(info.HostConfig.Memory, 512 * 1024 * 1024);
assert.equal(info.HostConfig.MemorySwap, info.HostConfig.Memory);
assert.equal(info.Mounts.length, 0);
const endpoint = `http://${networks[0].IPAddress}:8080`;
const post = (source, signal = AbortSignal.timeout(12000)) => fetch(`${endpoint}/analyze`, { method: "POST", body: source, signal });
const light = "flowchart LR\nA-->B";
const started = Date.now();
const result = await (await post(light)).json();
const coldAnalysisMs = Date.now() - started;
assert.equal(result.count, 3);
assert.equal(result.sourceHash, createHash("sha256").update(light).digest("hex"));
for (const [family, source, count, categories] of mermaidFamilyCases) {
  const response = await post(source);
  assert.equal(response.status, 200, family);
  const value = await response.json();
  assert.equal(value.count, count, family);
  for (const [key, count] of Object.entries(categories)) assert.equal(value.categories[key], count, `${family}/${key}`);
}
for (const size of [1000, 1001]) {
  const response = await post("flowchart TB\n" + Array.from({ length: size }, (_, i) => `n${i}`).join(";"));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).count, size);
}
assert.equal((await post("private invalid syntax")).status, 200);
assert.equal((await (await post("flowchart LR\nA[private invalid")).json()).count, null);
const limited = await post("flowchart LR\n" + "A-->B\n".repeat(1001));
assert.equal(limited.status, 503);
assert.deepEqual(await limited.json(), { error: "parser_limit" });

const controller = new AbortController();
const first = post(light, controller.signal).catch(() => null);
await delay(200);
const busy = await post(light);
assert.equal(busy.status, 503);
assert.equal(busy.headers.get("retry-after"), "2");
controller.abort();
await first;
// Test-only wait for the OS to reap the cancelled worker, not a production retry.
await delay(300);
assert.equal((await post(light)).status, 200);
const processes = execFileSync("docker", ["top", container, "-eo", "pid,comm"], { encoding: "utf8" });
assert.equal(processes.split("\n").filter((line) => /\bnode\s*$/.test(line)).length, 1);
const isolation = execFileSync("docker", ["exec", container, "node", "--input-type=module", "-e", `
  import fs from 'node:fs';
  if (process.getuid() === 0) throw new Error('root');
  try {fs.writeFileSync('/runtime/probe','x'); throw new Error('writable');} catch(e) {if(e.code !== 'EROFS') throw e;}
  if(fs.existsSync('/home/openclaw')) throw new Error('host mount');
  try {await fetch('http://1.1.1.1', {signal:AbortSignal.timeout(500)});throw new Error('egress');} catch(e) {if(e.message === 'egress')throw e;}
  console.log(JSON.stringify({uid:process.getuid(),readonly:true,egressBlocked:true,packages:JSON.parse(fs.readFileSync('/runtime/runtime-packages.json')).length}));
`], { encoding: "utf8" });
console.log(JSON.stringify({ image: info.Image, contract: result.contract, parser: result.parser, coldAnalysisMs, familyCases: mermaidFamilyCases.length, isolation: JSON.parse(isolation), boundary: [1000, 1001], sharedSlot: true, cancellationRecovered: true }));
