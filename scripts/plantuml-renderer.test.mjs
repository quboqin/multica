import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { parse } from "yaml";

test("Compose runs the compiled model renderer without a host source mount", () => {
  const compose = parse(readFileSync(new URL("../docker-compose.selfhost.yml", import.meta.url), "utf8"));
  const renderer = compose.services.plantuml;
  assert.equal(renderer.init, true);
  assert.equal(renderer.entrypoint, undefined, "use the image's compiled entry point");
  assert.equal(renderer.configs, undefined);
  assert.equal(renderer.volumes, undefined);
  assert.equal(renderer.read_only, true);
  const build = parse(readFileSync(new URL("../docker-compose.selfhost.build.yml", import.meta.url), "utf8"));
  const file = readFileSync(new URL(`../${build.services.plantuml.build.dockerfile}`, import.meta.url), "utf8");
  assert.match(file, /COPY docker\/plantuml-model\//);
  assert.match(file, /javac.*PlantUMLRenderer/);
  assert.ok(renderer.healthcheck.test.some(value => value.includes("PlantUMLElements.class")));
});

// Opt-in local/private renderer integration; no default test starts Docker.
const endpoint = process.env.MULTICA_PLANTUML_TEST_URL;
test("private renderer terminates expensive layout, shares capacity and recovers", { skip: !endpoint, timeout: 45000 }, async () => {
  const url = new URL(endpoint);
  assert.match(url.hostname, /^(localhost|127\.0\.0\.1|10\.[\d.]+|172\.(1[6-9]|2\d|3[01])\.[\d.]+|192\.168\.[\d.]+)$/);
  const render = (source, signal = AbortSignal.timeout(12000)) => fetch(new URL("/png", url), { method: "POST", body: source, signal });
  const light = "@startuml\nAlice -> Bob: 中文 recovery\n@enduml";
  let response = await render(light);
  assert.equal(response.status, 200);
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer()).slice(0, 8)], [137,80,78,71,13,10,26,10]);
  assert.equal((await render("x".repeat(2*1024*1024+1))).status, 413);
  for (const source of ["@startuml\nnot a valid diagram !\n@enduml", "@startuml\n!include /etc/passwd\n@enduml", "@startuml\n!includeurl http://127.0.0.1:8080/health\n@enduml"]) assert.equal((await render(source)).status, 400);
  let seed = 77;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % 200; };
  const edges = new Set();
  // Use consecutive PRNG draws with different moduli to avoid parity pairs.
  while (edges.size < 1600) {
    const a = random(), b = (random() + Math.floor(seed / 200)) % 200;
    if (a !== b) edges.add(`C${Math.min(a,b)} --> C${Math.max(a,b)}`);
  }
  const heavy = `@startuml\n${Array.from({length:200},(_,i)=>`class C${i}`).join("\n")}\n${[...edges].join("\n")}\n@enduml`;
  const started = Date.now();
  const pending = render(heavy);
  await delay(1000);
  response = await render(light);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get("retry-after"), "2");
  assert.equal((await pending).status, 504);
  assert.ok(Date.now() - started < 11000);
  const container = process.env.MULTICA_PLANTUML_TEST_CONTAINER;
  if (container) {
    assert.match(container, /^[a-zA-Z0-9_.-]+$/);
    const processes = execFileSync("docker", ["top", container, "-eo", "pid,comm"], {encoding:"utf8"}).trim().split("\n").slice(1).map((s)=>s.trim().split(/\s+/).at(-1));
    assert.equal(processes.filter((p)=>p === "java").length, 1);
    assert.ok(!processes.includes("dot") && !processes.includes("timeout"), processes.join(","));
  }
  response = await render(light);
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  const aborted = new AbortController();
  const disconnected = render(heavy, aborted.signal).catch((error) => error.name);
  await delay(1000);
  aborted.abort();
  assert.equal(await disconnected, "AbortError");
  assert.equal((await render(light)).status, 503);
  await delay(8500);
  response = await render(light);
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  if (container) {
    const processes = execFileSync("docker", ["top", container, "-eo", "pid,comm"], {encoding:"utf8"});
    assert.ok(!/\b(dot|timeout)\s*$/m.test(processes));
    console.log(processes.trim());
  }
});
