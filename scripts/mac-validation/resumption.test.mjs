import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { directory, entrypoint, fixture, head, memoryWitness, next } from "./fixture.mjs";
import { socketScenario } from "./socket-fixture.mjs";
import { deadlineOwner, guardedDriver, guestChannel } from "./provider.mjs";
import { reportGate } from "./checks.mjs";
import { journal } from "./journal.mjs";
import { commands, digest, limits, utc } from "./policy.mjs";
import { exchange } from "./manager.mjs";

const job = (s) => Object.values(s.view().jobs)[0];
const writes = (f) => f.requests.filter((r) => r.method !== "GET").length;
const retry = (s, subject) => s.deliver(s.f.envelope("control", { action: "retry", subject, sha: head }));

// Reopen the gate independently of the controller, which reopens on every call.
function durableGate(t, f) {
  t.after(() => db.close());
  const path = directory(t);
  const witness = memoryWitness();
  let db = journal(path, "gate", witness, {});
  f.gate = reportGate(db, f.now);
  return () => {
    db.close();
    db = journal(path, "gate", witness);
    f.gate = reportGate(db, f.now);
  };
}

test("A1: failed report survives retry before or after its outstanding read", async (t) => {
  for (const early of [true, false]) {
    const s = await entrypoint(t, fixture());
    const { f, run, deliver } = s;
    const reopen = durableGate(t, f);
    deliver(f.envelope());
    await run("drain");
    await run("tick");
    f.onManager = (op, r) => { if (op === "poll") r.receipt.exit_code = 7; };
    await run("tick");
    f.gate.complete = () => { throw new Error("INTERRUPTED"); };
    await run("tick");
    const old = job(s).history.install[0];
    assert.equal(old.report.conclusion, "failure");
    assert.ok(old.result.cleanup_digest);
    reopen();
    if (early) {
      const { record } = retry(s, old.plan.task_id);
      await run("drain");
      assert.equal(job(s).history.install.length, 1);
      assert.equal(s.view().deliveries[record.delivery].rejection, "REPORT_PENDING");
      assert.equal(f.gate.status(job(s).key).task, old.plan.task_id);
      reopen();
    }
    const reads = () => f.requests.filter((r) => r.method === "GET" && r.path === "/check-runs/" + old.check_run_id).length;
    const prior = reads();
    await run("tick");
    assert.equal(reads(), prior + 1);
    assert.equal(f.gate.status(job(s).key), null);
    assert.equal(s.view().slot, job(s).history.processtree[0].plan.task_id);
    await run("tick");
    retry(s, old.plan.task_id);
    await run("drain");
    await run("drain");
    const [first, second] = job(s).history.install;
    assert.equal(job(s).history.install.length, 2);
    assert.equal(first.report.check_run_id, old.check_run_id);
    assert.equal(second.plan.generation, 2);
    assert.equal(f.runs.filter((r) => r.external_id === old.plan.task_id).length, 1);
    assert.equal(f.requests.filter((r) => r.method === "PATCH" && r.path.endsWith("/100")).length, 1);
  }
});

test("A2: quarantined cancel before drain, including a lost settle ACK", async (t) => {
  for (const lost of [false, true]) {
    const s = await socketScenario(t, true);
    const { f, driver, c, run, lease } = s;
    const cancel = f.envelope("control", { action: "cancel", sha: head, subject: lease.task_id });
    s.deliver(cancel);
    driver.auditInventory = async () => [digest("residue")];
    await assert.rejects(s.engine.watchdog(), /QUARANTINE/);
    await s.reopen();
    assert.equal((await s.proof()).first_reason, "CANCELLED");
    const before = writes(f);
    await run("tick");
    await run("tick");
    assert.ok(s.view().quarantine);
    assert.ok(!job(s).conflict);
    assert.equal(writes(f), before);
    if (lost) {
      const settle = c.settle;
      c.settle = (decision) => { settle(decision); throw new Error("ACK_LOST"); };
      await assert.rejects(run("drain"), /ACK_LOST/);
      await s.reopen();
      await run("tick");
      assert.equal(writes(f), before);
      c.settle = settle;
    }
    await run("drain");
    await run("tick");
    const { report, result } = s.entry();
    assert.deepEqual([result.reason, result.first_reason, report?.conclusion, report?.check_run_id],
      ["CLEANUP", "CANCELLED", "failure", s.id]);
    assert.equal(f.sources.approvals.lookup(cancel.delivery).status, "effective");
    retry(s, lease.task_id);
    await run("drain");
    await run("tick");
    assert.ok(s.view().quarantine);
    assert.equal(job(s).history.install.length, 1);
    assert.equal(driver.starts, 1);
    assert.equal(writes(f), before + 1);
  }
});

test("B1: guarded snapshots at 1s wait only for the original sample window", async (t) => {
  for (const [ms, code, signal] of [[3000, 0, null], [4999, 0, null], [4999, 7, null], [5001, 0, null],
    [3000, null, 9], [null, 7, null], [15000, 0, null]]) {
    const s = await socketScenario(t, false, false, false);
    const { f, lease, driver } = s;
    const binding = digest(lease);
    const db = () => ({ state: {}, current: () => true, saveFence: (stop) => stop(), save() {} });
    const store = db();
    const clock = db();
    const deadlines = deadlineOwner(clock, f.now, () => {});
    deadlines.arm(binding, lease);
    const until = clock.state[binding].until;
    const probe = { arm: () => ({}) };
    let channel = guestChannel(lease, store, probe, f.now);
    await channel.monitor.arm(lease, lease.input_digest, 5, {});
    channel.events.started(lease, 34);
    const exit = { state: "finished", started_at: lease.issued_at, finished_at: utc(f.now()),
      timed_out: false, observation: { execution: "started", exit_code: code, signal } };
    channel.events.exited(lease, exit);
    const finish = () => channel.events.finished(lease, { ...exit, cases: commands.install.cases, evidence_digest: digest(binding) });
    if (ms === 15000) { f.advance(4999); finish(); f.advance(10001); }
    else f.advance(1000);
    channel = guestChannel(lease, store, probe, f.now);
    const calls = [];
    const vm = { ...driver, async observe(key, final) {
      calls.push(final);
      if (calls.length === 2 && ms === null) return new Promise(() => {});
      if (calls.length === 3) {
        f.advance(ms - 1000);
        if (ms <= 5000) finish();
        else assert.throws(finish, /PROBE/);
      }
      return channel.sample();
    } };
    driver.observe = guardedDriver(vm, deadlines, { list: async () => [] }, f.sources.approvals).observe;
    const response = await exchange(s.client, "poll", lease);
    assert.equal(response.first_reason, code !== 0 ? "TEST" : ms === 5001 ? "MISSING" : "PASS", String(ms));
    assert.deepEqual(response.observation, exit.observation);
    assert.equal(Boolean(response.receipt), ms !== null && ms !== 5001);
    assert.deepEqual(calls, ms === 15000 ? [false] : ms === null ? [false, true] : [false, true, true]);
    assert.equal(clock.state[binding].until, until);
    assert.equal(driver.starts, 1);
  }
});

test("B2: independent sweep before the manager tombstone cannot restart cleanup", async (t) => {
  const s = await socketScenario(t, true, false, false);
  const { f, lease, driver, run } = s;
  const key = digest(lease);
  const db = { state: {}, current: () => true, saveFence: (stop) => stop(), save() {} };
  const stops = [];
  const owner = () => deadlineOwner(db, f.now, (binding) => stops.push(binding));
  owner().arm(key, lease);
  f.advance(limits.heartbeat);
  owner().sweep();
  assert.deepEqual(stops, [key]);
  const at = f.now();
  f.advance(limits.destroy + 1);
  owner().sweep();
  driver.fault = owner().fault;
  await s.reopen();
  const proof = await s.proof();
  assert.equal(proof.state, "quarantined");
  assert.equal(proof.revoked_at, at);
  assert.equal(proof.first_reason, "MISSING");
  assert.equal(proof.cleanup, undefined);
  await run("tick");
  retry(s, lease.task_id);
  await run("drain");
  await run("tick");
  assert.equal(driver.starts, 1);
  assert.equal(job(s).history.install.length, 1);
  assert.ok(s.view().quarantine);
});

async function stopDuringProbe(s, preExit, readCleaning) {
  const { f, lease, driver, run } = s;
  f.advance(100);
  driver.observe = async () => { throw new Error("PROBE"); };
  const destroy = driver.fenceAndDestroy;
  let release, started;
  const wait = new Promise((resolve) => { release = resolve; });
  const revoking = new Promise((resolve) => { started = resolve; });
  driver.fenceAndDestroy = async (binding, resources) => {
    started();
    await wait;
    const observation = { execution: "started", signal: preExit ? null : 9, exit_code: preExit ? 7 : null };
    return { ...await destroy(binding, resources), exit: { binding, observation, started_at: lease.issued_at,
      finished_at: utc(Date.parse(lease.issued_at) + (preExit ? 10 : 101)), timed_out: false } };
  };
  s.server.once("connection", (socket) => revoking.then(() => socket.destroy()));
  const poll = exchange(s.client, "poll", lease).catch(() => null);
  await revoking;
  assert.equal(await poll, null);
  try {
    if (readCleaning) {
      assert.equal((await s.proof()).state, "cleaning");
      assert.equal((await run("tick")).alerts[0]?.code, "MANAGER_PENDING");
      assert.equal(s.entry().first_reason, "SUPERVISOR");
      assert.equal(s.entry().revoked.at, utc(f.now()));
    }
  } finally {
    f.advance(500);
    release();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

for (const preExit of [true, false]) {
  test("B3: cleaning and direct reads agree on " + (preExit ? "earlier exit 7" : "forced signal 9"), async (t) => {
    for (const early of [true, false]) {
      const s = await socketScenario(t, false, false, false);
      await stopDuringProbe(s, preExit, early);
      await s.reopen();
      const reply = await s.proof();
      await s.run("tick");
      const evidence = s.f.sources.measures.get(s.lease.task_id);
      const request = { purpose: "report", target: s.lease.task_id, nonce: digest("test") };
      evidence.reply.first_reason = preExit ? "SUPERVISOR" : "TEST";
      await assert.rejects(s.f.authority(request), /REASON|OBSERVATION/);
      evidence.reply = reply;
      await s.run("tick");
      const { result, report } = s.entry();
      assert.equal(reply.first_reason, preExit ? "TEST" : "SUPERVISOR");
      assert.equal(result.first_reason, reply.first_reason);
      assert.equal(result.finished_at, reply.finished_at);
      assert.deepEqual([result.exit_code, result.signal], preExit ? [7, null] : [null, 9]);
      assert.equal(report?.conclusion, "failure");
      assert.equal(report.check_run_id, s.id);
      assert.equal(s.driver.starts, 1);
    }
  });
}

test("B3: disconnected past the local timeout, only bound quarantine evidence can complete failure", async (t) => {
  const s = await socketScenario(t, true, false, false);
  const { driver, run, f, lease } = s;
  driver.auditInventory = async () => [digest("residue")];
  await exchange(s.client, "poll", lease).catch(() => {});
  await new Promise((resolve) => s.server.close(resolve));
  f.advance(limits.heartbeat);
  await run("tick");
  f.advance(limits.destroy + 1);
  await run("tick");
  assert.ok(s.view().quarantine);
  const before = writes(f);
  await run("tick");
  assert.equal(writes(f), before);
  assert.equal(s.entry().report, undefined);
  await s.reopen();
  await run("tick");
  assert.equal(s.entry().report, undefined);
  assert.equal(writes(f), before);
  assert.ok(!job(s).conflict);
  const evidence = await s.proof();
  assert.equal(evidence.state, "quarantined");
  assert.equal(evidence.first_reason, "TEST");
  await run("tick");
  assert.equal(s.entry().result.first_reason, "TEST");
  assert.equal(s.entry().result.finished_at, evidence.finished_at);
  assert.equal(s.entry().result.exit_code, 7);
  assert.equal(s.entry().report?.check_run_id, s.id);
  assert.equal(s.entry().report.conclusion, "failure");
  assert.equal(driver.starts, 1);
  assert.ok(s.view().quarantine);
});

test("C1: unrelated PR delivery stops the write and later recovers the same task", async (t) => {
  for (const point of ["before", "POST", "PATCH", "first", "second"]) {
    const s = await entrypoint(t);
    const { f, run, deliver } = s;
    const reopen = durableGate(t, f);
    deliver(f.envelope());
    await run("drain");
    if (!["before", "POST"].includes(point)) {
      await run("tick");
      await run("tick");
    }
    let reads = 0, injected = false;
    const other = structuredClone(f.pull);
    other.number = 2;
    other.head.sha = next;
    const api = f.github.get;
    const commit = f.git.commit;
    other.merge_commit_sha = "6".repeat(40);
    f.git.commit = (hash) => hash === other.merge_commit_sha ? { ...commit(hash), parents: [other.base.sha, next] } : commit(hash);
    f.github.get = (path) => path === "/pulls/2" ? other : api(path.replace("/pulls/2/files", "/pulls/1/files"));
    f.onApi = ({ method, path }) => {
      if (injected) return;
      if (method === "GET" && path.startsWith("/check-runs/")) reads++;
      if (method !== point && !(point === "before" && path.startsWith("/commits/")) &&
        !(point === "first" && reads === 1) && !(point === "second" && reads === 2)) return;
      injected = true;
      deliver(f.envelope("pull_request", { number: 2, pull_request: other }));
    };
    await run("tick");
    assert.ok(injected, point);
    const key = job(s).key;
    assert.ok(!job(s).conflict && !f.gate.status(key)?.conflict, point);
    if (point === "before") assert.equal(writes(f), 0);
    assert.ok(!job(s).history.install[0].report);
    reopen();
    assert.equal((await run("drain")).sequence, 2);
    assert.equal(Object.keys(s.view().jobs).length, 2);
    for (let i = 0; i < 3 && !job(s).history.install[0].report; i++) await run("tick");
    const old = job(s).history.install[0];
    assert.equal(old.report?.check_run_id, 100, point);
    assert.equal(f.runs.filter((r) => r.external_id === old.plan.task_id).length, 1);
    assert.equal(f.requests.filter((r) => r.method === "PATCH" && r.path.endsWith("/100")).length, 1);
    assert.equal(f.gate.status(key), null);
    assert.ok(Object.values(s.view().jobs).every((item) => !item.conflict));
  }
});

test("B2: SIGKILL before manager revocation, deadline owner survives in a separate journal", async (t) => {
  const s = await socketScenario(t, true, true);
  const { directory: root, witness } = s.opts;
  const saved = (file) => JSON.parse(readFileSync(join(root, file), "utf8"));
  const ownerDir = directory(t);
  const ownerWitness = memoryWitness();
  let db = journal(ownerDir, "deadlines", ownerWitness, {});
  let now = Date.now();
  const key = digest(s.lease);
  const owner = deadlineOwner(db, () => now, () => {});
  owner.arm(key, s.lease);
  assert.ok(s.child.kill("SIGKILL"));
  await s.exited;
  const row = saved("manager.json").state.tasks[s.lease.task_id];
  assert.equal(row.phase, "running");
  assert.equal(row.revoked_at, undefined);
  const lock = saved("manager.json.lock");
  witness.retired = (name, previous, hash) => name === "manager" && previous.pid === s.child.pid &&
    previous.id === lock.id && s.child.signalCode === "SIGKILL" && hash === witness.head(name);
  const due = Date.parse(s.lease.issued_at) + limits.heartbeat;
  now = due + 100;
  owner.sweep();
  db.close();
  db = journal(ownerDir, "deadlines", ownerWitness);
  try {
    now = due + limits.destroy + 1;
    const reopened = deadlineOwner(db, () => now, () => {});
    reopened.sweep();
    assert.deepEqual(reopened.fault(key), { binding: key, at: due, cause: "MISSING" });
    s.driver.fault = reopened.fault;
    s.opts.now = () => now;
    await s.recover();
    const reply = await s.proof();
    assert.equal(reply.state, "quarantined");
    assert.equal(reply.revoked_at, due);
    assert.equal(reply.cleanup, undefined);
    assert.equal(s.driver.starts, 0);
  } finally { db.close(); }
});

test("B2: invalid fence evidence, unknown time or either residual inventory keeps dispatch disabled", async (t) => {
  for (const mode of ["time", "binding", "unavailable", "driver", "independent"]) {
    const s = await socketScenario(t, true, false, false);
    const { driver, f, run } = s;
    if (mode === "driver") driver.inventory = async () => [digest("residue")];
    else if (mode === "independent") driver.auditInventory = async () => [digest("residue")];
    else driver.fault = (binding) => {
      if (mode === "unavailable") throw new Error("OFFLINE");
      return { binding: mode === "binding" ? digest("other") : binding,
        at: mode === "time" ? undefined : f.now(), cause: "MISSING" };
    };
    await s.reopen();
    assert.equal((await s.proof()).state, "quarantined");
    await s.reopen();
    assert.ok(s.engine.state.quarantine);
    await run("tick");
    f.advance(limits.destroy + 1);
    await run("tick");
    await run("tick");
    assert.ok(s.view().quarantine);
    assert.equal(driver.starts, 1);
    assert.equal(s.entry().result.cleanup_digest, undefined);
  }
});

test("B2: a hard limit before the next heartbeat wins, even on a delayed sweep", async (t) => {
  const s = await socketScenario(t, false, false, false);
  const { lease, f } = s;
  const key = digest(lease);
  const db = { state: {}, current: () => true, saveFence: (stop) => stop(), save() {} };
  const owner = deadlineOwner(db, f.now, () => {});
  owner.arm(key, lease);
  const hard = Date.parse(lease.expires_at);
  while (f.now() + 60000 < hard) {
    f.advance(60000);
    owner.renew(key);
  }
  f.advance(60001);
  owner.sweep();
  assert.deepEqual(owner.fault(key), { binding: key, cause: "TIMEOUT", at: hard });
});

test("C1: definite candidate changes freeze both scopes across reopen at each write boundary", async (t) => {
  for (const fault of ["revoke", "head", "id"]) {
    for (const point of ["before", "PATCH", "between"]) {
      const s = await entrypoint(t, fixture());
      const { f, run, deliver } = s;
      const reopen = durableGate(t, f);
      deliver(f.envelope());
      await run("drain");
      await run("tick");
      await run("tick");
      const { key, history } = job(s);
      const target = history.install[0].plan.task_id;
      let changed = false;
      f.onApi = ({ method, path }) => {
        if (changed || !(point === "before" && path.startsWith("/commits/") ||
          point === "PATCH" && method === "PATCH" || point === "between" &&
          method === "GET" && path.startsWith("/check-runs/"))) return;
        changed = true;
        if (fault === "revoke") deliver(f.envelope("control", { action: "revoke", sha: head, subject: key }));
        if (fault === "head") f.pull.head.sha = next;
        if (fault === "id") f.sources.reports.get(target).id++;
      };
      await run("tick");
      assert.ok(changed);
      const count = writes(f);
      reopen();
      assert.equal(f.gate.status(key)?.conflict, true, fault + point);
      assert.equal(job(s).conflict, target);
      await run("drain");
      await run("tick");
      for (const entries of Object.values(history)) {
        const id = entries[0].plan.task_id;
        assert.throws(() => f.gate.begin(key, id), /REPORT_CONFLICT/);
        await assert.rejects(f.authority({ purpose: "report", target: id, nonce: digest("challenge") }));
      }
      f.gate.begin(digest("other"), digest("unrelated"));
      assert.equal(writes(f), count);
      assert.equal(f.calls.filter((op) => op === "execute").length, 1);
    }
  }
});

test("B2: repeated independent sweep cannot assign a new time to a damaged fence", () => {
  const key = digest("old");
  const db = { state: { [key]: { until: 10, hard: 20, fenced: true } }, current: () => true, saveFence: (stop) => stop(), save() {} };
  let stops = 0;
  const owner = deadlineOwner(db, () => 30, () => { stops++; });
  owner.sweep();
  assert.equal(stops, 1);
  assert.throws(() => owner.fault(key), /FENCE/);
});

test("B3: reconnect rejects a different binding, unknown execution and late green, with no new write", async (t) => {
  for (const change of ["binding", "unknown", "green", "failure"]) {
    const s = await socketScenario(t, true, false, false);
    const { run, f, lease, driver } = s;
    const observe = driver.observe;
    if (change === "green") driver.observe = async (binding) => {
      const sample = await observe(binding);
      sample.observation.exit_code = 0;
      return sample;
    };
    await exchange(s.client, "poll", lease);
    await new Promise((resolve) => s.server.close(resolve));
    f.advance(limits.heartbeat);
    await run("tick");
    f.advance(limits.destroy + 1);
    await run("tick");
    assert.equal(s.entry().failureProof, "pending");
    await s.reopen();
    const proof = await s.proof();
    const handle = s.engine.handle;
    s.engine.handle = async (request) => {
      assert.equal(request.operation, "read");
      const reply = structuredClone(await handle(request));
      if (change === "binding") reply.binding = digest("other");
      if (change === "unknown") {
        delete reply.started_at;
        delete reply.finished_at;
        delete reply.receipt;
        reply.first_reason = "MISSING";
        reply.observation = { execution: "unknown", exit_code: null, signal: null };
      }
      return reply;
    };
    const count = writes(f);
    await run("tick");
    if (change === "failure") {
      assert.equal(s.entry().report?.conclusion, "failure");
      assert.equal(s.entry().report.check_run_id, s.id);
      assert.equal(s.entry().result.finished_at, proof.finished_at);
    } else {
      assert.equal(s.entry().report, undefined);
      assert.equal(writes(f), count);
      assert.equal(s.entry().failureProof, "pending");
    }
    assert.equal(driver.starts, 1);
    assert.ok(s.view().quarantine);
  }
});
