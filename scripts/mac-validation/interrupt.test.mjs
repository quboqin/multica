import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { run } from "./runtime.mjs";
import { audit } from "./controller.mjs";
import { guestChannel } from "./provider.mjs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { journal, writerSession } from "./journal.mjs";
import { witnessStore } from "./evidence.mjs";
import { publish, reportGate } from "./checks.mjs";
import { socketScenario } from "./socket-fixture.mjs";
import { entrypoint, fixture, head, memoryWitness } from "./fixture.mjs";
import { digest, limits, utc } from "./policy.mjs";

function directory(t) {
  const path = mkdtempSync(join(realpathSync(tmpdir()), "interrupt-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test("lost ACK recovers only the original after expiry, without a new delivery or approval", async (t) => {
  const f = fixture();
  const c = f.sources.channel;
  const original = f.envelope("control", { action: "cancel", subject: digest("task") });
  const caps = { directory: directory(t), witness: writerSession(f.config.deployment, () => {}).watch("intake", memoryWitness()), valid: () => true,
    webhook: f.keys.webhook, capture: c.capture, read: () => original, header: c.header };
  const send = (action) => run("intake", action, [], { ...f, capabilities: caps });
  await send("init");
  c.capture(original, digest(original), f.config.deployment);
  const before = structuredClone(f.sources.approvals.all());
  f.advance(300_001);
  for (let i = 0; i < 2; i++) assert.deepEqual(await send("accept"), { accepted: true, sequence: 1 });
  assert.ok(!readFileSync(join(caps.directory, "intake.json"), "utf8").includes(original.body));
  assert.equal(c.highWater(), 1);
  assert.deepEqual(f.sources.approvals.all(), before);
  caps.read = () => f.envelope("control", { subject: digest("different"), action: "cancel" }, original.delivery);
  await assert.rejects(send("accept"), /REPLAY/);
});

test("controller receives no raw webhook or authentication bytes", () => {
  const f = fixture();
  const c = f.sources.channel;
  const env = f.envelope();
  c.capture(env, digest(env), f.config.deployment);
  const delivery = JSON.stringify(c.delivery(1));
  assert.ok(!delivery.includes(env.body) && !delivery.includes(env.signature));
});

test("exit ends heartbeat eligibility even if probe never resolves", async () => {
  const f = fixture();
  const job = await f.submit();
  await f.step();
  const token = job.history.install[0].lease;
  for (const [exit_code, signal] of [[7, null], [0, null], [null, 9]]) {
    const db = { state: {}, save() {}, current: () => true };
    const probe = { arm: () => ({ stopAndRead: () => new Promise(() => {}) }) };
    const c = guestChannel(token, db, probe, f.now);
    await c.monitor.arm(token, token.input_digest, 4, {});
    c.events.started(token, 71);
    const exit = { started_at: token.issued_at, finished_at: utc(f.now() + 1),
      state: "finished", timed_out: false, observation: { execution: "started", exit_code, signal } };
    f.advance(1);
    c.events.exited(token, exit);
    const reopened = guestChannel(token, db, probe, f.now);
    assert.equal(reopened.sample().state, "exited");
    f.advance(limits.heartbeat);
    assert.deepEqual(reopened.sample().observation, exit.observation);
    assert.equal(reopened.sample().finished_at, exit.finished_at);
    assert.throws(() => reopened.events.finished(token, { ...exit, cases: {}, evidence_digest: digest("late") }));
  }
});

test("wrong ID from reporter before controller readback blocks both scopes", async () => {
  const f = fixture();
  const job = await f.submit();
  const report = f.reporter;
  f.reporter = async (id) => ({ ...await report(id), check_run_id: 0 });
  await f.step();
  assert.equal(job.conflict, job.history.install[0].plan.task_id);
  assert.equal(f.runs.length, 1);
  assert.equal(f.calls.length, 0);
  await assert.rejects(audit(job, f));
});

test("reporter process dies after POST, reconciles the same independent ID or freezes both scopes", async (t) => {
  for (const mode of ["kill", "duplicate", "different", "opaque"]) {
    const dirs = Array.from({ length: 5 }, () => directory(t));
    const [root, data, witness, gates, gateWitness] = dirs;
    const child = spawnSync(process.execPath, [fileURLToPath(new URL("./crash-fixture.mjs", import.meta.url)),
      ...dirs, mode === "opaque" ? mode : "kill"], { timeout: 5000 });
    if (mode === "opaque") assert.equal(child.status, 1);
    else assert.equal(child.signal, "SIGKILL");
    const f = fixture();
    const job = await f.submit();
    const task = job.history.install[0].plan.task_id;
    const remote = JSON.parse(readFileSync(join(root, "remote.json"), "utf8"));
    assert.equal(remote.external_id, task);
    f.runs.push(remote);
    f.observeRun(remote);
    if (mode === "different") f.sources.reports.get(task).id++;
    if (mode === "duplicate") f.runs.push({ ...remote, id: 901 });
    const external = witnessStore(witness, f.config.deployment, "reporter");
    const gateDB = journal(gates, "gate", witnessStore(gateWitness, f.config.deployment, "gate"));
    f.gate = reportGate(gateDB, f.now);
    if (mode !== "opaque") {
      assert.throws(() => journal(data, "reporter", external), /EEXIST/);
      const old = JSON.parse(readFileSync(join(data, "reporter.json.lock"), "utf8"));
      external.retired = (name, owner, hash) => name === "reporter" && owner.pid === child.pid &&
        owner.id === old.id && hash === external.head(name) && child.signal === "SIGKILL";
    }
    const db = journal(data, "reporter", external);
    assert.equal(db.state[task].creating, true);
    assert.equal(db.state[task].id, undefined);
    f.reporter = async (id) => {
      try { return await publish(f, id, db); }
      catch { throw new Error("BOOT_DENIED"); }
    };
    await f.step();
    assert.equal(f.requests.filter((r) => r.method === "POST").length, 0);
    if (mode === "kill") {
      assert.equal(job.history.install[0].check_run_id, remote.id);
      assert.equal(db.state[task].id, remote.id);
      assert.equal(f.calls.filter((r) => r === "execute").length, 1);
    } else {
      assert.equal(job.conflict, task);
      assert.ok(f.gate.status(job.key).conflict);
      assert.equal(f.calls.length, 0);
      const other = job.history.processtree[0].plan.task_id;
      assert.throws(() => f.gate.begin(job.key, other), /REPORT_CONFLICT/);
      await assert.rejects(f.authority({ target: other, purpose: "report", nonce: digest("nonce") }));
      f.gate.begin(digest("unrelated"), digest("other"));
    }
    db.close();
    gateDB.close();
  }
});

const requestProof = (f, target) => f.authority({ purpose: "report", target, nonce: digest("challenge") });

test("manager cancellation precedes controller restart, both drain orders converge on the original ID", async (t) => {
  for (const first of [true, false]) {
    const s = await socketScenario(t);
    const { f, run, lease } = s;
    const cancel = f.envelope("control", { action: "cancel", subject: lease.task_id, sha: head });
    s.deliver(cancel);
    await s.engine.watchdog();
    await s.reopen();
    assert.equal((await s.proof()).first_reason, "CANCELLED");
    if (first) await run("drain");
    await run("tick");
    if (!first) await run("drain");
    s.deliver(cancel);
    await run("tick");
    assert.equal(s.entry().result.first_reason, "CANCELLED");
    assert.equal(s.entry().report?.conclusion, "cancelled");
    assert.equal(s.entry().report.check_run_id, s.id);
    assert.equal(s.driver.starts, 1);
    assert.equal(s.driver.destroys, 1);
    assert.equal(s.entry().result.exit_code, null);
    assert.equal(f.sources.approvals.lookup(cancel.delivery).status, "effective");
  }
});

test("independent terminal evidence required even without a receipt, across restarts", async (t) => {
  for (const [exit_code, signal, reason] of [[7, null, "TEST"], [0, null, "MISSING"], [null, 9, "TEST"]]) {
    const s = await socketScenario(t);
    const { f, driver, lease, run } = s;
    let calls = 0;
    driver.observe = async (binding) => {
      if (++calls > 1) throw new Error("PROBE");
      return { binding, state: "exited", started_at: lease.issued_at, finished_at: utc(f.now()),
        observation: { execution: "started", exit_code, signal }, timed_out: false };
    };
    await run("tick");
    await s.reopen();
    const end = await s.proof();
    assert.equal(end.state, "destroyed");
    assert.equal(end.receipt, undefined);
    assert.equal(end.first_reason, reason);
    assert.equal(calls, 2);
    const { result } = s.entry();
    assert.deepEqual([result.reason, result.exit_code, result.signal, result.finished_at],
      [reason, exit_code, signal, end.finished_at]);
    const evidence = f.sources.measures.get(lease.task_id);
    for (const modify of [
      (r) => { r.binding = digest("different"); }, (r) => { delete r.isolation; },
      (r) => { r.first_reason = "TIMEOUT"; }, (r) => { r.observation.exit_code = 1; },
      (r) => { r.cleanup.verified_at = utc(r.revoked_at - 1); }, (r) => { r.inventory.independent = ["residue"]; },
      (r) => { delete r.inventory.driver; }, (r) => { delete r.finished_at; },
    ]) {
      evidence.reply = structuredClone(end);
      modify(evidence.reply);
      await assert.rejects(requestProof(f, lease.task_id));
    }
    evidence.reply = end;
    await run("tick");
    assert.equal(s.entry().report?.conclusion, "failure");
    assert.equal(s.entry().report.check_run_id, s.id);
    assert.equal(driver.starts, 1);
  }
});

test("authorization loss fences immediately and never signs a cancellation", async (t) => {
  const s = await socketScenario(t);
  s.driver.revoked = () => { throw new Error("NO_AUTHORITY"); };
  await s.engine.watchdog();
  assert.ok(s.driver.stops);
  await s.proof();
  await s.run("tick");
  await s.run("tick");
  assert.equal(s.entry().result.first_reason, "AUTHORITY_UNAVAILABLE");
  assert.equal(s.entry().report?.conclusion, "failure");
  assert.equal(s.entry().report.check_run_id, s.id);
});

test("delivery and decision crashes preserve original expiry and settle one retry generation", async (t) => {
  const { f, run, view, deliver, c } = await entrypoint(t);
  const attempts = () => Object.values(view().jobs)[0].history.install;
  deliver(f.envelope());
  await run("drain");
  await run("tick");
  f.onManager = (op, reply) => { if (op === "poll") reply.receipt.exit_code = 7; };
  await run("tick");
  await run("tick");
  const subject = attempts()[0].plan.task_id;
  assert.equal(attempts()[0].report.conclusion, "failure");
  const retry = () => f.envelope("control", { action: "retry", subject, sha: head });
  const approvals = f.sources.approvals;
  const old = retry();
  const record = approvals.record;
  approvals.record = (...args) => { record(...args); throw new Error("INTERRUPTED"); };
  assert.throws(() => deliver(old), /INTERRUPTED/);
  approvals.record = record;
  assert.equal(approvals.lookup(old.delivery).status, "pending");
  await assert.rejects(requestProof(f, subject), /CONTROL_PENDING/);
  f.advance(61000);
  deliver(old);
  await run("drain");
  assert.equal(approvals.lookup(old.delivery).rejected, "EXPIRED");
  assert.equal(attempts().length, 1);
  await requestProof(f, subject);
  const next = retry();
  deliver(next);
  const settle = c.settle;
  c.settle = () => { throw new Error("UNAVAILABLE"); };
  await assert.rejects(run("drain"), /UNAVAILABLE/);
  assert.equal(attempts().length, 2);
  const target = attempts()[1].plan.task_id;
  await assert.rejects(requestProof(f, target), /CONTROL_PENDING/);
  c.settle = (decision) => { settle(decision); throw new Error("ACK_LOST"); };
  await assert.rejects(run("drain"), /ACK_LOST/);
  c.settle = settle;
  f.advance(61000);
  deliver(next);
  await run("drain");
  assert.equal(approvals.lookup(next.delivery).status, "effective");
  assert.equal(attempts().length, 2);
  assert.deepEqual(view().outcomes, {});
  const { record: checkpoint } = await requestProof(f, target);
  assert.equal(checkpoint.latest.install.generation, 2);
  assert.equal(checkpoint.latest.install.check_run_id, null);
  assert.equal(f.runs.filter((r) => r.external_id === target).length, 0);
});

test("explicit fork rejection advances, transient merge evidence and actual gaps remain pending across batches", async (t) => {
  const { f, run, view, deliver, c } = await entrypoint(t);
  const fork = structuredClone(f.pull);
  fork.head.repo = { ...fork.head.repo, id: fork.head.repo.id + 1 };
  const rejected = f.envelope("pull_request", { pull_request: fork });
  deliver(rejected);
  for (let n = 0; n < 8; n++) deliver(f.envelope());
  f.pull.mergeable = null;
  await run("drain");
  assert.equal(view().deliveries[rejected.delivery]?.rejection, "FORK_ASSOCIATION");
  assert.equal(view().sequence, 1);
  assert.equal(view().received, 8);
  const read = c.delivery;
  c.delivery = () => { throw new Error("GAP"); };
  await assert.rejects(run("drain"), /GAP/);
  assert.equal(view().sequence, 1);
  c.delivery = read;
  f.pull.mergeable = true;
  await run("drain");
  assert.equal(view().sequence, 9);
  assert.equal(Object.keys(view().jobs).length, 1);
});

test("SIGKILL of the manager during cleanup resumes the original deadline after witnessed retirement", async (t) => {
  const s = await socketScenario(t, false, true);
  assert.equal((await s.run("tick")).alerts[0]?.code, "MANAGER_PENDING");
  await s.exited;
  const { directory, witness } = s.opts;
  const saved = (file) => JSON.parse(readFileSync(join(directory, file), "utf8"));
  const record = saved("interrupted.json");
  assert.deepEqual([record.started, record.exit], [1, 7]);
  await assert.rejects(s.recover(), /EEXIST/);
  const old = saved("manager.json.lock");
  witness.retired = (name, owner, head) => name === "manager" && owner.pid === s.child.pid &&
    owner.id === old.id && head === witness.head(name) && s.child.signalCode === "SIGKILL";
  await s.recover();
  const reply = await s.proof();
  assert.equal(reply.revoked_at, record.revoked_at);
  assert.equal(reply.first_reason, "TEST");
  await s.run("tick");
  await s.run("tick");
  assert.equal(s.entry().report?.conclusion, "failure");
  assert.equal(s.entry().report.check_run_id, s.id);
  assert.equal(s.entry().result.exit_code, 7);
  assert.equal(s.driver.starts, 0);
  assert.equal(s.driver.destroys, 1);
});

test("quarantine, both readbacks and boot error retain conflicts on disk for both scopes", async (t) => {
  for (const mode of ["quarantine", "second", "first", "prior", "head", "offline"]) {
    const f = fixture();
    const gateDir = directory(t);
    const witness = memoryWitness();
    let db = journal(gateDir, "gate", witness, {});
    f.gate = reportGate(db, f.now);
    const { run, view, deliver, c } = await entrypoint(t, f);
    const job = () => Object.values(view().jobs)[0];
    deliver(f.envelope());
    await run("drain");
    await run("tick");
    const id = job().history.install[0].plan.task_id;
    const other = job().history.processtree[0].plan.task_id;
    f.onManager = (op, r) => { if (op === "poll" && mode === "quarantine") delete r.cleanup; };
    await run("tick");
    const reporter = c.reporter;
    c.reporter = async (task) => {
      try {
        const response = await reporter(task);
        if (mode === "offline") throw new Error("disconnect");
        return response;
      } catch { throw new Error("BOOT_DENIED"); }
    };
    let count = 0;
    f.onApi = ({ method, path, value }) => {
      if (method === "GET" && path.startsWith("/check-runs/") && ++count === (mode === "first" ? 1 : 2) &&
        ["first", "second", "quarantine"].includes(mode)) value.id++;
    };
    if (mode === "head") f.pull.head.sha = "7".repeat(40);
    if (mode === "prior") f.sources.reports.get(id).id++;
    await run("tick");
    db.close();
    db = journal(gateDir, "gate", witness);
    f.gate = reportGate(db, f.now);
    assert.equal(f.gate.status(job().key)?.task, id, mode);
    await assert.rejects(requestProof(f, other));
    assert.throws(() => f.gate.begin(job().key, other));
    const writes = () => f.requests.filter((r) => r.method !== "GET").length;
    const total = writes();
    if (mode === "offline") {
      assert.ok(!job().conflict);
      assert.equal(f.runs[0].conclusion, "success");
      c.reporter = reporter;
      await run("tick");
      assert.equal(job().history.install[0].report?.check_run_id, f.runs[0].id);
      assert.equal(f.requests.filter((r) => r.method === "PATCH").length, 1);
    } else {
      assert.equal(job().conflict, id, mode);
      assert.equal(f.gate.status(job().key)?.conflict, true);
      await assert.rejects(requestProof(f, id));
      await run("tick");
      assert.equal(writes(), total);
      assert.equal(f.calls.filter((op) => op === "execute").length, 1);
    }
    if (mode === "quarantine") {
      assert.equal(view().quarantine, true);
      deliver(f.envelope("control", { action: "retry", subject: id, sha: head }));
      await run("drain");
      assert.equal(job().history.install.length, 1);
    }
    db.close();
  }
});

test("controller death after persisting a report completes the pending read without invoking the writer again", async (t) => {
  const { run, f, view, deliver } = await entrypoint(t);
  deliver(f.envelope());
  await run("drain");
  await run("tick");
  await run("tick");
  const job = () => Object.values(view().jobs)[0];
  const complete = f.gate.complete;
  f.gate.complete = () => { throw new Error("UNAVAILABLE"); };
  await run("tick");
  const task = job().history.install[0].plan.task_id;
  assert.equal(f.gate.status(job().key).task, task);
  assert.equal(job().history.install[0].report.conclusion, "success");
  f.gate.complete = complete;
  await run("tick");
  assert.equal(f.gate.status(job().key), null);
  assert.equal(job().history.processtree[0].report?.conclusion, "skipped");
  assert.equal(f.runs.filter((r) => r.external_id === task).length, 1);
  assert.equal(f.requests.filter((r) => r.method === "PATCH" && r.path.endsWith("/100")).length, 1);
});
