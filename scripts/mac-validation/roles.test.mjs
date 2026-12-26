import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { scenario, loseReadback } from "./succession-fixture.mjs";
import { guardedDriver } from "./provider.mjs";
import { writerSession } from "./journal.mjs";
import { digest, limits } from "./policy.mjs";
import { directory, memoryWitness, fixture, entrypoint } from "./fixture.mjs";
import { provision, deadlineOwner } from "./provider.mjs";
import { run } from "./runtime.mjs";
import { socketScenario, simulatedDriver } from "./socket-fixture.mjs";
import { exchange, manager } from "./manager.mjs";
import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

for (const name of ["approvals", "channel"]) {
  test("resume: durable early retry expires without blocking original Check reconciliation, " + name, async (t) => {
    const s = await scenario(t);
    s.hold();
    loseReadback(s.books[name].witness);
    assert.throws(() => s.deliver(s.early), /OFFLINE/);
    s.f.advance(60_000);
    await s.resume();
    assert.equal(s.books.approvals.read()[s.id].rejected, "EXPIRED");
    assert.equal(s.view().deliveries[s.id].rejection, "EXPIRED");
    assert.equal(s.history().length, 1);
    assert.equal(s.books.gate.read()[s.key], undefined);
    assert.deepEqual(s.reads(), Array(2).fill("/check-runs/" + s.checkId));
    s.unchanged();
  });
}

test("resume: audit expiry rejects one handoff without freezing unchanged facts", async (t) => {
  const s = await scenario(t);
  s.hold();
  await s.resume();
  s.f.onSnapshot = (record) => { if (record.purpose === "audit") s.f.advance(16_000); };
  await assert.rejects(s.resume(), /CHECKPOINT_EXPIRED/);
  assert.equal(s.view().jobs[s.key].conflict, undefined);
  assert.equal(s.books.gate.read()[s.key], undefined);
  s.f.onSnapshot = undefined;
  await s.resume();
  s.unchanged();
});

for (const changed of ["App", "conclusion"]) {
  test("resume: true " + changed + " disagreement after close still freezes the candidate", async (t) => {
    const s = await scenario(t);
    s.hold();
    await s.resume();
    const remote = s.f.runs.find((run) => run.id === s.checkId);
    if (changed === "App") remote.app.id++;
    else remote.conclusion = "success";
    await assert.rejects(s.resume(), /REPORT_CONFLICT/);
    assert.equal(s.view().jobs[s.key].conflict, s.taskId);
    await assert.rejects(s.resume(), /UNRESOLVED/);
    s.unchanged();
  });
}

for (const mode of ["observe", "deadline query"]) {
  test("renew: retirement during " + mode + " prevents the actual deadline renewal", async () => {
    const session = writerSession(digest("deployment"), () => {});
    const waiting = Promise.withResolvers();
    let renewals = 0;
    let validityReads = 0;
    const driver = guardedDriver({
      available() {}, inventory() {}, clone() {}, start() {}, fenceAndDestroy() {},
      observe: () => waiting.promise,
    }, {
      arm() {}, renew() { renewals++; },
      valid() { if (++validityReads === 2 && mode === "deadline query") session.close(); return true; },
      fence() {}, disarm() {}, fault() {},
    }, { list() {} }, { check: () => false }, session.guard);
    const pending = driver.observe(digest("lease"));
    if (mode === "observe") session.close();
    waiting.resolve({ binding: digest("lease"), state: "running" });
    await assert.rejects(pending, /RETIRED/);
    assert.equal(renewals, 0);
  });
}

const manifest = { roles: Object.fromEntries(["controller", "reporter", "intake", "manager", "verifier", "guest", "mirror"]
  .map((role, index) => [role, { uid: 61298 + index }])) };
const grant = () => ({ manifest, deployment: digest(manifest), expiry: Date.now() + 60_000 });
const connection = (role, extra = {}) => ({ role, deployment: digest(manifest), uid: manifest.roles[role].uid, ...extra });

test("role: protected provision and run resume only the original Check", () => {
  const child = spawnSync(process.execPath, ["--experimental-test-module-mocks", "--test",
    fileURLToPath(new URL("./role-entry.integration.mjs", import.meta.url))],
    { timeout: 10_000, encoding: "utf8" });
  assert.equal(child.status, 0, child.stdout + child.stderr);
});

test("role: naked, cross-role, cross-deployment and retired witnesses cannot downgrade", async () => {
  for (const mode of ["bare", "role", "deployment", "retired"]) {
    const session = writerSession(digest(manifest), () => {});
    const witness = mode === "bare" ? memoryWitness() : session.watch("intake", memoryWitness());
    if (mode === "role") witness.role = "reporter";
    if (mode === "deployment") witness.deployment = digest("other");
    if (mode === "retired") session.close();
    const endpoint = connection("intake", { witness, directory: "/unused", read() {}, capture() {}, header() {},
      webhook: randomBytes(32), valid: () => true });
    await assert.rejects(provision("intake", grant(), async () => endpoint), /SESSION|RETIRED/);
    const { uid: _uid, role: _role, deployment: _deployment, ...capabilities } = endpoint;
    assert.ok(_uid && _role && _deployment);
    const f = fixture(undefined, false, digest(manifest));
    await assert.rejects(run("intake", "init", [], { config: f.config, keys: f.keys, capabilities }), /SESSION|RETIRED/);
  }
});

for (const stage of ["freeze", "activate"]) {
  test("role: failed " + stage + " withdraws the new endpoints without resetting records", async (t) => {
    const s = await scenario(t);
    s.hold();
    let aborted = 0;
    s.supervision[stage] = (role) => role !== "intake";
    s.supervision.abort = () => { aborted++; return true; };
    await assert.rejects(s.resume(), /IN_FLIGHT/);
    assert.equal(aborted, stage === "freeze" ? 5 : 6);
    assert.equal(s.history().length, 1);
    s.unchanged();
    s.supervision[stage] = () => true;
    await s.resume();
  });
}

test("role: reporter gets only report gate methods and independent withdrawals survive ordinary retirement", async (t) => {
  const s = await scenario(t, digest(manifest));
  s.hold();
  // Protected adapter receives each projection separately.
  let close;
  s.close();
  const { reopenDelivery } = await import("./evidence.mjs");
  const next = reopenDelivery(s.options);
  close = next.close;

  const session = writerSession(digest(manifest), () => {});
  const endpoint = connection("reporter", { ...next.reporter, directory: directory(t),
    witness: session.watch("reporter", memoryWitness()), valid: () => true,
    reader: "synthetic-read", writer: "synthetic-write", mirror: directory(t), authority() {} });
  const caps = await provision("reporter", grant(), async () => endpoint);
  assert.deepEqual(Object.keys(caps.gate).sort(), ["candidate", "freeze", "status"]);
  assert.equal(next.withdrawals.check(s.history()[0].lease), false);
  session.close();
  assert.throws(caps.valid, /RETIRED/);
  assert.equal(next.withdrawals.check(s.history()[0].lease), false);
  close();
});

test("cleanup: protected run uses its sole slot timer and alerts after ordinary retirement", async (t) => {
  const f = fixture(["scripts/install.sh"], false, digest(manifest));
  t.mock.method(Date, "now", f.now);
  const alerts = [];
  const session = writerSession(f.config.deployment, (event) => {
    alerts.push(event.code); return Promise.reject(new Error("sink offline"));
  });
  const { partition } = await import("./succession-fixture.mjs");
  const { journal } = await import("./journal.mjs");
  const book = partition(t, "owner", {});
  const db = journal(book.directory, "owner", book.witness);
  const owner = deadlineOwner(db, f.now, () => {}, writerSession(f.config.deployment, () => {}));
  const vm = simulatedDriver(f);
  let inventory = [];
  const clone = vm.clone;
  vm.clone = async (...args) => {
    const prepared = await clone(...args); inventory = [prepared.resources]; return prepared;
  };
  vm.fenceAndDestroy = async () => { throw new Error("physical stop unknown"); };
  const root = directory(t);
  const socketDirectory = directory(t);
  chmodSync(socketDirectory, 0o710);
  const socket = join(socketDirectory, "s");
  const key = randomBytes(32);
  const endpoint = connection("manager", { directory: root, socket, group: process.getgid(),
    peerCredentials: () => ({ uid: manifest.roles.controller.uid, gid: process.getgid() }),
    managerKey: key, driver: vm, deadlines: owner, inventoryReader: { list: async () => inventory },
    withdrawals: f.sources.approvals, witness: session.watch("manager", memoryWitness()), valid: () => true });
  const capabilities = await provision("manager", grant(), async () => endpoint);
  const context = { config: f.config, keys: f.keys, capabilities };
  await run("manager", "init", [], context);
  const serving = run("manager", "serve", [], context);
  const ended = assert.rejects(serving, /STOPPED/);
  for (let i = 0; !lstatSync(socket, { throwIfNoEntry: false }) && i < 50; i++) await delay(10);
  assert.ok(lstatSync(socket).isSocket());
  const batch = Buffer.from("abc");
  const files = [{ mode: "100644", size: 3, path: "sample", hash: "a".repeat(40) }];
  f.git.source = (tree) => ({ tree, files, batch, input_digest: digest([tree, files, digest(batch)]) });
  const client = manager(socket, key);
  const c = await entrypoint(t, f, client);
  c.deliver(f.envelope());
  await c.run("drain");
  await c.run("tick");
  assert.equal(vm.starts, 1);
  const lease = Object.values(c.view().jobs)[0].history.install[0].lease;
  const at = f.now();
  session.close();
  await ended;
  const slot = JSON.parse(readFileSync(join(root, "manager.json"), "utf8")).state;
  assert.equal(slot.quarantine, true);
  assert.equal(slot.active, lease.task_id);
  assert.equal(slot.tasks[lease.task_id].cleanup, undefined);
  assert.equal(slot.tasks[lease.task_id].revoked_at, at);
  assert.ok(alerts.includes("CLEANUP_FAILED"));
  // No second manager writer was opened to run or inspect the watchdog.
  assert.equal(lstatSync(join(root, "manager.json.lock"), { throwIfNoEntry: false }), undefined);
  db.close();
});

test("stop: independent sweep retries its first failure after service exit and alert rejection", async (t) => {
  const { partition } = await import("./succession-fixture.mjs");
  const { journal } = await import("./journal.mjs");
  const book = partition(t, "owner", {});
  const db = journal(book.directory, "owner", book.witness);

  const s = await socketScenario(t, true, false, false);
  const alerts = [];
  const session = writerSession(s.f.config.deployment, async (event) => {
    alerts.push(event.code); throw new Error("sink offline");
  });
  const stops = [];
  const owner = deadlineOwner(db, s.f.now, (key) => {
    stops.push(key);
    if (stops.length === 1) throw new Error("unknown stop");
  }, session);
  const key = digest(s.lease);
  owner.arm(key, s.lease);
  await new Promise((resolve) => s.server.close(resolve));
  s.engine.close();
  s.engine = null;
  session.close();
  s.f.advance(limits.heartbeat + 400);
  assert.throws(owner.sweep, /FENCE/);
  owner.sweep();
  await Promise.resolve();
  assert.deepEqual(stops, [key, key]);
  assert.deepEqual(alerts, ["STOP_FAILED"]);
  assert.equal(db.state[key].fault.at, Date.parse(s.lease.issued_at) + limits.heartbeat);
  assert.equal(db.state[key].removed, undefined);
  assert.equal(db.current(), false);
  assert.throws(() => owner.fault(key), /WITNESS/);
  db.close();
});

test("transport: sent but unacknowledged poll reconciles the original lease after retirement", async (t) => {
  const s = await socketScenario(t, false, false, false);
  const session = writerSession(s.f.config.deployment, () => {});
  const entered = Promise.withResolvers();
  const response = Promise.withResolvers();
  s.driver.observe = (binding) => {
    assert.equal(binding, digest(s.lease));
    entered.resolve();
    return response.promise;
  };
  // Use the fixture's authenticated client, which has the original key.
  const call = session.bind(s.client);
  const pending = exchange(call, "poll", s.lease);
  const rejected = assert.rejects(pending, /RETIRED/);
  await entered.promise;
  assert.throws(session.close, /IN_FLIGHT/);
  response.resolve({ binding: digest(s.lease), state: "running" });
  await rejected;
  session.close();
  const proof = await exchange(s.client, "destroy", s.lease);
  assert.equal(proof.binding, digest(s.lease));
  assert.ok(proof.cleanup.no_residue);
  const read = await exchange(s.client, "read", s.lease);
  assert.deepEqual(read.cleanup, proof.cleanup);
  assert.equal(s.driver.starts, 1);
});
