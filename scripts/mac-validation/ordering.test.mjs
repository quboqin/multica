import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { directory, entrypoint, fixture, head } from "./fixture.mjs";
import { socketScenario } from "./socket-fixture.mjs";
import { deadlineOwner, guestChannel } from "./provider.mjs";
import { reportGate } from "./checks.mjs";
import { journal } from "./journal.mjs";
import { authorizations, witnessStore } from "./evidence.mjs";
import { observeChild } from "./guest.mjs";
import { exchange } from "./manager.mjs";
import { commands, digest } from "./policy.mjs";

function processRun(mode, root, records, input) {
  return spawnSync(process.execPath, [fileURLToPath(new URL("./ordering-fixture.mjs", import.meta.url)),
    mode, root, records], { input: JSON.stringify(input), timeout: 5000 });
}

for (const mode of ["close", "kill"]) {
  test("B2: last read after committed renew, then " + mode, async (t) => {
    const s = await socketScenario(t, true, false, false);
    const { f, driver, lease, run } = s;
    t.after(() => db?.close());
    const root = directory(t);
    const records = directory(t);
    const witness = witnessStore(records, f.config.deployment, "owner");
    const key = digest(lease);
    const issued = Date.parse(lease.issued_at);
    driver.observe = async (binding) => ({ binding, state: "running" });
    f.advance(45000);
    assert.equal((await exchange(s.client, "poll", lease)).state, "running");
    f.advance(15000);
    // The independent stop interrupts the RPC before the manager saves revocation.
    const child = processRun(mode, root, records, lease);
    if (mode === "kill") assert.equal(child.signal, "SIGKILL");
    else assert.equal(child.status, 0);
    const stored = (name) => JSON.parse(readFileSync(join(root, name), "utf8"));
    assert.deepEqual(stored("stopped"), { binding: key, now: issued + 60000, reads: 1 });
    const record = readFileSync(join(root, "owner.json"), "utf8");
    assert.equal(witness.head("owner"), digest(["owner", record]));
    assert.equal(JSON.parse(record).state[key].until, issued + 150000);
    if (mode === "kill") {
      const lock = stored("owner.json.lock");
      witness.retired = (name, previous, hash) => name === "owner" && previous.id === lock.id &&
        previous.pid === child.pid && witness.head(name) === hash && child.signal === "SIGKILL";
    }
    assert.equal(s.engine.state.tasks[lease.task_id].heartbeat, issued + 45000);
    f.advance(15000);
    let db;
    try { db = journal(root, "owner", witness); }
    catch (error) { assert.match(error.message, /ROLLBACK/); }
    const owner = db && deadlineOwner(db, f.now, () => {});
    driver.fault = (binding) => {
      if (!owner) throw new Error("OFFLINE");
      return owner.fault(binding);
    };
    const destroy = driver.fenceAndDestroy;
    driver.fenceAndDestroy = (binding, resources) => {
      owner.fence(binding);
      f.advance(115000);
      return destroy(binding, resources);
    };
    driver.disarm = async (binding) => owner.disarm(binding);
    await s.reopen();
    f.advance(issued + 190000 - f.now());
    const reply = await s.proof();
    t.diagnostic("B2 " + JSON.stringify({ mode, reopened: !!db, ms: f.now() - issued,
      state: reply.state, cleanup: !!reply.cleanup, occupied: !!s.engine.state.active }));
    assert.equal(reply.state, "quarantined");
    assert.equal(reply.cleanup, undefined);
    assert.deepEqual(stored("owner.json.fence").state[key].fault,
      { binding: key, at: issued + 60000, cause: "SUPERVISOR" });
    assert.equal(readFileSync(join(root, "owner.json"), "utf8"), record);
    assert.equal(witness.head("owner"), digest(["owner", record]));
    assert.throws(() => journal(root, "owner", witness), /ROLLBACK/);
    await s.reopen();
    assert.equal(s.engine.state.active, lease.task_id);
    await run("tick");
    f.advance(120001);
    await run("tick");
    s.deliver(f.envelope("control", { action: "retry", subject: lease.task_id, sha: head }));
    await run("drain");
    await run("tick");
    assert.ok(s.view().quarantine);
    assert.equal(s.entry().result.cleanup_digest, undefined);
    assert.equal(Object.values(s.view().jobs)[0].history.install.length, 1);
    assert.equal(driver.starts, 1);
  });
}

for (const mode of ["intent", "delivery"]) {
  test("C1/A1: retry during controller commit, then gate completion in another process, " + mode, async (t) => {
    const { f, c, run, deliver, view } = await entrypoint(t, fixture());
    const { approvals, channel } = f.sources;
    t.after(() => grants?.close());
    const approvalRoot = directory(t);
    const approvalWitness = witnessStore(directory(t), f.config.deployment, "approvals");
    let grants;
    function openGrants(initial) {
      grants = journal(approvalRoot, "approvals", approvalWitness, initial);
      Object.assign(approvals, authorizations(grants, f.config, f.keys, (...args) => f.gate.registerRetry(...args)));
      c.settle = approvals.settle;
    }
    openGrants({});
    t.after(() => db?.close());
    const root = directory(t);
    const records = directory(t);
    const witness = witnessStore(records, f.config.deployment, "gate");
    let db = journal(root, "gate", witness, {});
    f.gate = reportGate(db, f.now);
    const job = () => Object.values(view().jobs)[0];
    const history = () => job().history.processtree;
    deliver(f.envelope());
    await run("drain");
    await run("tick");
    await run("tick");
    await run("tick");
    assert.equal(job().history.install[0].report.conclusion, "success");
    f.onManager = (op, r) => { if (op === "poll") r.receipt.exit_code = 7; };
    await run("tick");
    f.gate.complete = () => { throw new Error("INTERRUPTED"); };
    await run("tick");
    const [old] = history();
    const { task_id: task, candidate_key: key } = old.plan;
    assert.equal(old.report.conclusion, "failure");
    assert.ok(old.result.cleanup_digest);
    assert.equal(f.gate.status(key).task, task);
    const retry = () => f.envelope("control", { action: "retry", subject: task, sha: head });
    const early = retry();
    const writes = () => f.requests.filter((r) => r.method !== "GET").length;
    const count = writes();
    const reads = () => f.requests.filter((r) => r.method === "GET" && r.path === "/check-runs/" + old.check_run_id).length;
    const before = reads();
    let injected = false;
    const commit = c.witness.commit;
    c.witness.commit = (...args) => {
      commit(...args);
      if (injected || args[0] !== "controller" || reads() === before) return;
      injected = true;
      assert.equal(f.gate.status(key).task, task);
      if (mode === "intent") {
        const record = approvals.record;
        approvals.record = (...input) => { record(...input); throw new Error("INTERRUPT"); };
        try { assert.throws(() => deliver(early), /INTERRUPT/); }
        finally { approvals.record = record; }
      } else deliver(early);
    };
    f.gate.complete = (key, task) => {
      grants.close();
      grants = null;
      db.close();
      db = null;
      const child = processRun("complete", root, records, { key, task });
      assert.equal(child.status, 0);
      db = journal(root, "gate", witness);
      f.gate = reportGate(db, f.now);
      openGrants();
    };
    await run("tick");
    assert.ok(injected);
    assert.equal(reads(), before + 1);
    assert.equal(f.gate.status(key), null);
    assert.equal(approvals.lookup(early.delivery).status, "pending");
    assert.equal(channel.highWater(), mode === "intent" ? 1 : 2);
    deliver(early);
    await run("drain");
    deliver(early);
    await run("drain");
    const rejected = view().deliveries[early.delivery].rejection;
    t.diagnostic("C1 " + JSON.stringify({ mode, rejected, generations: history().length, writes: writes() - count }));
    assert.equal(rejected, "REPORT_PENDING");
    assert.equal(approvals.lookup(early.delivery).rejected, rejected);
    const registered = approvals.lookup(early.delivery).request;
    assert.equal(f.gate.registerRetry(early.delivery, task, digest(registered)), true);
    assert.throws(() => f.gate.registerRetry(early.delivery, task, digest("different")), /RETRY_ORDER/);
    await run("tick");
    assert.equal(history().length, 1);
    assert.equal(history()[0].report.check_run_id, old.check_run_id);
    assert.equal(writes(), count);
    assert.equal(f.calls.filter((op) => op === "execute").length, 2);
    assert.equal(channel.highWater(), 2);
    // A distinct grant at the same UTC millisecond is now eligible.
    deliver(retry());
    await run("drain");
    assert.equal(history().length, 2);
    assert.equal(history()[1].plan.generation, 2);
  });
}

// Exercise the production exit callback, probe and sealing path. Only
// "real" starts a process (an empty Node program); its UTC is still synthetic.
for (const mode of ["paused", "seal", "normal", "real"]) {
  test("B1: producer budget starts at child exit, " + mode, async (t) => {
    const { f, lease, driver, client } = await socketScenario(t, false, false, false);
    const start = f.now();
    const real = mode === "real";
    let elapsed = 0;
    let exited;
    function spend(ms, paused = 0) {
      if (real) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      elapsed += ms;
      f.advance(ms - paused);
    }
    const db = journal(directory(t), "sample", witnessStore(directory(t), f.config.deployment, "sample"), {});
    const save = db.save;
    db.save = () => {
      save();
      if (db.state.exit && !db.state.sample) spend(20);
    };
    const probe = { arm: (binding) => ({
      stopAndRead(pid) {
        if (mode === "normal") spend(4979);
        else if (mode === "seal") spend(4975);
        else spend(4990, 15);
        return { binding, pid, group_stopped: true, evidence_digest: digest(binding),
          events: Object.keys(commands.install.cases).map((name) => ({ name, round: 1, passed: true })) };
      },
    }) };
    const channel = guestChannel(lease, db, probe, f.now);
    const observer = await channel.monitor.arm(lease, lease.input_digest, 5, {});
    const child = real ? spawn(process.execPath, ["-e", ""], { stdio: "ignore" }) :
      Object.assign(new EventEmitter(), { pid: 24 });
    child.once("exit", () => { exited = performance.now(); });
    t.mock.method(Date, "now", f.now);
    if (!real) t.mock.method(performance, "now", () => elapsed);
    const result = observeChild(child, lease, lease.input_digest, observer, channel.events, start, {});
    if (!real) {
      child.emit("spawn");
      child.emit("exit", 0, null);
    }
    const sample = await result;
    if (mode === "seal") {
      assert.ok(sample.evidence_digest);
      spend(15, 15);
      assert.throws(() => channel.events.finished(lease, sample), /PROBE/);
    } else if (sample.evidence_digest) channel.events.finished(lease, sample);
    const actual = performance.now() - exited;
    t.mock.restoreAll();
    const utc = f.now() - start;
    const sealed = channel.sample().state === "finished";
    f.advance(15000 - utc);
    driver.observe = async () => channel.sample();
    const reply = await exchange(client, "poll", lease);
    db.close();
    t.diagnostic("B1 " + JSON.stringify({ mode, elapsed: Math.floor(actual), utc, sealed, reason: reply.first_reason }));
    assert.ok(actual >= elapsed);
    assert.equal(utc, mode === "normal" ? 4999 : 4995);
    assert.equal(sealed, mode === "normal");
    assert.equal(reply.observation.exit_code, 0);
    assert.equal(reply.first_reason, sealed ? "PASS" : "MISSING");
    assert.equal(Boolean(reply.receipt), sealed);
    if (sealed) assert.equal(Date.parse(reply.receipt.collected_at), start + 4999);
  });
}

test("B1: reopening an unsealed exit in another process grants no new time", async (t) => {
  const f = fixture();
  const job = await f.submit();
  await f.step();
  const token = job.history.install[0].lease;
  const root = directory(t);
  const records = directory(t);
  const db = journal(root, "sample", witnessStore(records, f.config.deployment, "sample"), {});
  const channel = guestChannel(token, db, { arm: () => ({}) }, f.now);
  await channel.monitor.arm(token, token.input_digest, 5, {});
  channel.events.started(token, 41);
  channel.events.exited(token, { state: "finished", started_at: token.issued_at, finished_at: token.issued_at,
    timed_out: false, observation: { execution: "started", exit_code: 0, signal: null } });
  db.close();
  const child = processRun("resume", root, records, token);
  assert.equal(child.status, 0);
});
