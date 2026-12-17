import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, readdirSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { control } from "./runtime.mjs";
import { journal } from "./journal.mjs";
import { verifyPush } from "./checks.mjs";
import { observeChild } from "./guest.mjs";
import { coverage, deadlineOwner, guestChannel, guardedDriver, peerGate, provision } from "./provider.mjs";
import { witnessStore } from "./evidence.mjs";
import { digest, commands, limits } from "./policy.mjs";
import { base, fixture, head, next } from "./fixture.mjs";

function directory(t) {
  const path = mkdtempSync(join(realpathSync(tmpdir()), "ledger-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

async function entrypoint(t) {
  const f = fixture(["scripts/install.sh"]);
  const { channel } = f.sources;
  f.git.checkMirror = () => {};
  const c = { directory: directory(t), witness: witnessStore(directory(t), f.config.deployment, "controller"),
    delivery: channel.delivery, highWater: channel.highWater, reporter: f.reporter };
  // Signing authorities read proposals from persisted controller versions,
  // never from the controller object under test.
  function view() {
    return JSON.parse(readFileSync(join(c.directory, "controller.json"), "utf8")).state;
  }
  let binding = null;
  const run = (action) => control(action, [base], c, f, async (msg, input) => {
    if (msg.operation === "status") return { state: "status", nonce: msg.nonce, schema: 1,
      binding: digest(msg), quarantine: false, active: binding };
    const reply = await f.manager(msg, input);
    binding = ["execute", "prepare"].includes(msg.operation) ? reply.binding : null;
    return reply;
  });
  f.sources.proposal = ({ target }) => Object.values(view().jobs).find((job) =>
    Object.values(job.history).some((list) => list.at(-1).plan.task_id === target));
  f.sources.schedule = (slot) => JSON.parse(readFileSync(join(c.directory, "clock.json"), "utf8")).state[slot];
  await run("init");
  const deliver = (env) => channel.capture(env, digest(env), f.config.deployment);
  return { f, run, c, view, deliver };
}

test("runtime recovers a late predecessor across restarts and never signs through a gap", async (t) => {
  const { f, c, run, deliver, view } = await entrypoint(t);
  f.tip = next;
  const later = f.envelope("push", { before: head, after: next });
  deliver(later);
  assert.deepEqual(await run("drain"), { received: 1, sequence: 0, alerts: [{ code: "DELIVERY_GAP" }] });
  await assert.rejects(run("tick"), /FROZEN/);
  assert.equal(f.runs.length, 0);
  assert.equal(deliver(later).record.sequence, 1);
  deliver(f.envelope("push"));
  const delivery = c.delivery;
  c.delivery = (n) => delivery(n - 1);
  await assert.rejects(run("drain"), /GAP/);
  c.delivery = delivery;
  assert.equal((await run("drain")).sequence, 2);
  assert.equal((await run("status")).cursor, next);
  assert.deepEqual(Object.values(view().jobs).map((j) => j.request.before), [base, head]);
  assert.equal((await run("drain")).sequence, 2);
});

test("runtime traces stale PR and expired approval, cancellation overtakes work and a busy clock pins only once", async (t) => {
  const { f, run, deliver, view } = await entrypoint(t);
  const old = structuredClone(f.pull);
  old.head.sha = next;
  deliver(f.envelope("pull_request", { pull_request: old }));
  deliver(f.envelope());
  await run("drain");
  assert.equal((await run("status")).rejected[0].reason, "SUPERSEDED");
  await run("tick");
  const task = view().slot;
  assert.ok(task);
  assert.equal((await run("schedule")).tested_sha, base);
  f.tip = head;
  assert.equal((await run("schedule")).tested_sha, base);
  const job = Object.values(view().jobs)[0];
  deliver(f.envelope("push"));
  deliver(f.envelope("control", { action: "approve", subject: job.key, sha: head }));
  deliver(f.envelope("control", { action: "cancel", subject: task, sha: head }));
  assert.ok(f.sources.approvals.check(job.history.install[0].lease));
  assert.equal(f.sources.approvals.check({ ...job.history.install[0].lease, task_id: digest("other") }), false);
  const pending = await run("drain");
  assert.equal(pending.received, 5);
  assert.equal(pending.sequence, 2);
  await run("tick");
  assert.equal((await run("status")).attempts[0].first_reason, "CANCELLED");
  f.advance(60_001);
  assert.equal((await run("drain")).sequence, 5);
  assert.equal((await run("status")).rejected.at(-1).reason, "EXPIRED");
  await run("tick");
  const slots = () => Object.values(view().jobs).filter((j) => j.request.event === "schedule");
  assert.equal(slots()[0].candidate.tested_sha, base);
  await run("tick");
  assert.equal(slots().length, 1);
});

test("quarantine permits draining and retries failure readback despite outstanding deliveries", async (t) => {
  const { run, f, c, deliver, view } = await entrypoint(t);
  deliver(f.envelope());
  await run("drain");
  await run("tick");
  f.advance(100);
  f.onManager = (op, r) => { if (op === "poll") r.cleanup.no_residue = false; };
  await run("tick");
  assert.ok(view().quarantine);
  deliver(f.envelope());
  const report = c.reporter;
  c.reporter = () => { throw new Error("offline"); };
  assert.deepEqual((await run("tick")).alerts.map((a) => a.code), ["QUARANTINE", "UNREPORTED"]);
  assert.equal((await run("drain")).sequence, 2);
  c.reporter = report;
  await run("tick");
  assert.equal(f.runs[0].conclusion, "failure");
  assert.equal(f.calls.filter((op) => op === "execute").length, 1);
});

test("separate witness rejects rollback, changed partition and duplicate CAS after reopen", (t) => {
  const local = directory(t);
  const root = directory(t);
  const deployment = digest("approved");
  const witness = () => witnessStore(root, deployment, "manager");
  const db = journal(local, "manager", witness(), { n: 0 });
  const prior = readFileSync(join(local, "manager.json"), "utf8");
  db.state.n++;
  db.save();
  db.close();
  assert.throws(() => witness().commit("manager", null, digest(["manager", prior]), prior), /ROLLBACK/);
  assert.throws(() => witness().head("reporter"), /PARTITION/);
  writeFileSync(join(local, "manager.json"), prior);
  assert.throws(() => journal(local, "manager", witness()), /ROLLBACK/);
  assert.throws(() => journal(local, "manager", witnessStore(root, digest("other"), "manager")), /ROLLBACK/);
  rmSync(join(root, readdirSync(root).find((file) => file.endsWith(".1"))));
  assert.throws(() => witness().head("manager"), /ENOENT/);
});

test("guest reports spawn and actual exit separately before probe failure, never counts stdout", async () => {
  const child = Object.assign(new EventEmitter(), { pid: 21 });
  const ack = [];
  const events = { started: (_, pid) => ack.push(pid), exited: (_, exit) => ack.push(exit.observation.exit_code) };
  const result = observeChild(child, { task_id: digest("task") }, digest("input"),
    { collectAndStopGroup: () => { assert.deepEqual(ack, [21, 7]); throw new Error("lost"); } },
    events, Date.now(), {});
  child.emit("spawn");
  assert.deepEqual(ack, [21]);
  child.emit("exit", 7, null);
  const reply = await result;
  assert.equal(reply.observation.exit_code, 7);
  assert.deepEqual(reply.cases, {});
});

test("protected counters verify individual iterations, distinct rounds and the install marker", () => {
  const probe = coverage("install-v1");
  for (const name of Object.keys(commands.install.cases)) probe.sample(name, 1, true);
  assert.deepEqual(probe.finish(), commands.install.cases);
  probe.sample("end_marker", 1, true);
  assert.deepEqual(probe.finish(), {});
  const [kill, drain] = Object.keys(commands.processtree.cases);
  for (const counts of [[1000, 1000, 1000], [999, 1000, 1001]]) {
    const tracker = coverage("processtree-v1");
    counts.forEach((n, i) => {
      tracker.sample(kill, i + 1, true);
      for (let j = 0; j < n; j++) tracker.sample(drain, i + 1, true);
    });
    if (counts[0] === 1000) assert.deepEqual(tracker.finish(), commands.processtree.cases);
    else assert.deepEqual(tracker.finish(), {});
  }
});

test("provisioning isolates reader, rejects missing drivers and checks the connected peer", async () => {
  const manifest = { roles: { verifier: { uid: 9 }, manager: { uid: 8 }, controller: { uid: 7 } } };
  const grant = { manifest, deployment: digest(manifest), expiry: Date.now() + 10000 };
  const connect = async (role) => ({ role, uid: manifest.roles[role].uid, deployment: grant.deployment,
    reader: "synthetic", writer: "excluded", mirror: "fake", authority: () => {}, valid: () => true });
  assert.equal((await provision("verifier", grant, connect)).writer, undefined);
  await assert.rejects(provision("manager", grant, connect), /CAPABILITY/);
  await assert.rejects(provision("verifier", { ...grant, deployment: digest("old") }, connect), /GRANT/);
  const peer = {};
  const gate = peerGate((socket) => socket === peer ? { uid: 7, gid: 4 } : { uid: 9, gid: 4 }, 7, 4);
  assert.ok(gate(peer));
  assert.equal(gate({ uid: 7 }), false);
  assert.throws(() => guardedDriver({}, {}, {}, {}), /DRIVER/);
});

test("deadline owner fences execution after loss of manager, rejects late starts and mismatched inventory", async () => {
  const f = fixture();
  const job = await f.submit();
  await f.step();
  const token = job.history.install[0].lease;
  const key = digest(token);
  const stopped = [];
  const deadlines = deadlineOwner({ state: {}, current: () => true, save: () => {} }, f.now, (binding) => stopped.push(binding));
  const vm = { available: async () => true, inventory: async () => [], clone: async () => ({ resources: {} }),
    start: () => assert.fail(), observe: () => assert.fail(), fenceAndDestroy: () => assert.fail() };
  const driver = guardedDriver(vm, deadlines, { list: async () => [] }, f.sources.approvals);
  assert.equal(await driver.arm(key, token), true);
  await assert.rejects(driver.clone(key, token.image_digest), /INVENTORY/);
  f.advance(limits.heartbeat);
  deadlines.sweep();
  assert.deepEqual(stopped, [key]);
  await assert.rejects(driver.start(key, {}, {}), /FENCED/);
  await assert.rejects(driver.arm(key, token), /CLAIM/);
});

test("independent sources reject a signed but unrelated push interval, omitted withdrawal, missing evidence and wrong Check ID", async () => {
  for (const fault of ["range", "omitted", "missing", "id", "substitute", "missingGrant"]) {
    const f = fixture();
    const job = await f.submit("push");
    for (let i = 0; i < 3; i++) await f.step();
    await verifyPush(f, head);
    const { channel, approvals, measures, reports } = f.sources;
    const entry = job.history.install[0];
    if (fault === "range") {
      const env = f.envelope("push", { before: next }, job.delivery);
      const item = channel.delivery(1);
      item.envelope = env;
      item.record.digest = digest(env);
      item.signature = f.seal("channel", "delivery", item.record);
      item.request.before = next;
      channel.delivery = () => item;
    }
    if (fault === "omitted" || fault === "missingGrant") {
      const env = f.envelope("control", { action: "revoke", sha: head, subject: job.key });
      channel.capture(env, digest(env), f.config.deployment);
      if (fault === "missingGrant") approvals.all = () => [];
    }
    if (fault === "missing") measures.delete(entry.plan.task_id);
    if (fault === "id") reports.get(entry.plan.task_id).id++;
    if (fault === "substitute") entry.result.evidence_digest = digest("replaced");
    await assert.rejects(verifyPush(f, head));
  }
});

test("POST, PATCH and both readbacks recheck revocation and candidate drift, freezing even a green remote result", async () => {
  for (const fault of ["POST", "PATCH", "reporterRead", "controllerRead", "head", "wrongID"]) {
    const f = fixture(["scripts/install.sh"]);
    const job = await f.submit();
    if (fault !== "POST" && fault !== "wrongID") await f.step();
    let reads = 0;
    let changed = false;
    f.onApi = ({ method, path, value }) => {
      if (changed) return;
      if (method === "GET" && path.startsWith("/check-runs/")) reads++;
      if (fault === "head" && method === "PATCH") f.pull.head.sha = next;
      else if (fault === "wrongID" && method === "POST") value.id++;
      else if (fault === method || fault === "reporterRead" && reads === 1 || fault === "controllerRead" && reads === 2) {
        const env = f.envelope("control", { action: "revoke", sha: head, subject: job.key });
        f.sources.channel.capture(env, digest(env), f.config.deployment);
      } else return;
      changed = true;
    };
    const alerts = await f.step();
    assert.ok(changed, fault);
    assert.equal(alerts[0].code, "REPORT_CONFLICT", fault);
    assert.equal(job.conflict, job.history.install[0].plan.task_id);
    if (fault !== "controllerRead") assert.ok(f.intents.state.frozen, fault);
    assert.equal(job.history.install[0].report, undefined);
    const writes = () => f.requests.filter((r) => r.method !== "GET").length;
    const before = writes();
    await f.step();
    assert.equal(writes(), before);
  }
});

test("protected guest journal binds the real start, exit and individual samples to one lease", async () => {
  const f = fixture();
  const job = await f.submit();
  await f.step();
  const token = job.history.install[0].lease;
  const { task_id, input_digest, command_id } = token;
  const journal = { state: {}, current: () => true, save: () => {} };
  const probe = { arm: async (binding) => ({
    stopAndRead: async (pid) => ({ binding, pid, group_stopped: true, evidence_digest: digest(binding),
      events: Object.keys(commands.install.cases).map((name) => ({ name, round: 1, passed: true })) }),
  }) };
  const c = guestChannel(token, journal, probe);
  const observer = await c.monitor.arm({ task_id, command_id }, input_digest, 7, {});
  assert.throws(c.ack, /NOT_STARTED/);
  assert.throws(() => c.events.started({ task_id: digest("other"), input_digest }, 81), /BINDING/);
  c.events.started(token, 81);
  assert.equal(c.ack().binding, digest(token));
  assert.throws(() => c.events.started(token, 82), /START/);
  const exit = { state: "finished", observation: { execution: "started", exit_code: 7, signal: null } };
  c.events.exited(token, exit);
  assert.equal(c.sample().state, "running");
  assert.equal(c.lastObservation().exit_code, 7);
  await assert.rejects(observer.collectAndStopGroup(82), /PROBE/);
  const { cases, evidence_digest } = await observer.collectAndStopGroup(81);
  c.events.finished(token, { ...exit, cases, evidence_digest });
  const reopened = guestChannel(token, journal, probe);
  assert.deepEqual(reopened.sample().cases, commands.install.cases);
  assert.equal(reopened.sample().observation.exit_code, 7);
  assert.throws(guestChannel({ ...token, generation: 2 }, journal, probe).sample, /BINDING/);
});
