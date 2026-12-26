import test from "node:test";
import assert from "node:assert/strict";
import { directory, entrypoint, fixture, head, memoryWitness } from "./fixture.mjs";
import { socketScenario } from "./socket-fixture.mjs";
import { deadlineOwner, guardedDriver, guestChannel } from "./provider.mjs";
import { journal } from "./journal.mjs";
import { exchange } from "./manager.mjs";
import { reportGate } from "./checks.mjs";
import { commands, digest, limits, utc } from "./policy.mjs";

for (const swept of [false, true]) {
  test("B2: recovery at 90.4s " + (swept ? "after" : "before") + " the first sweep", async (t) => {
    t.after(() => db.close());
    const root = directory(t);
    const witness = memoryWitness();
    let db = journal(root, "owner", witness, {});
    let owner;
    const s = await socketScenario(t, true, false, false, (driver, f) => {
      const vm = { ...driver };
      owner = deadlineOwner(db, f.now, () => {});
      let inventory = [];
      const start = vm.start;
      vm.start = (key) => { f.advance(5000); return start(key); };
      const clone = vm.clone;
      vm.clone = async (key) => {
        const prepared = await clone(key);
        inventory = [prepared.resources];
        return prepared;
      };
      const destroy = vm.fenceAndDestroy;
      vm.fenceAndDestroy = (key, resources) => {
        inventory = [];
        f.advance(119800);
        return destroy(key, resources);
      };
      Object.assign(driver, guardedDriver(vm, owner, { list: async () => inventory }, f.sources.approvals));
    });
    const { f, lease, run, driver } = s;
    const issued = Date.parse(lease.issued_at);
    const key = digest(lease);
    assert.equal(s.engine.state.tasks[lease.task_id].heartbeat, issued + 5000);
    f.advance(85400);
    if (swept) owner.sweep();
    await s.reopen();
    assert.equal(f.now(), issued + 210200);
    const reply = await s.proof();
    db.close();
    db = journal(root, "owner", witness);
    const fence = deadlineOwner(db, f.now, () => {}).fault(key);
    assert.deepEqual(fence, { binding: key, cause: "MISSING", at: issued + 90000 });
    t.diagnostic("B2: " + JSON.stringify({ swept, independent: fence.at - issued,
      manager: reply.revoked_at - issued, state: reply.state, cleaned: !!reply.cleanup }));
    assert.equal(reply.revoked_at, fence.at);
    assert.equal(reply.state, "quarantined");
    assert.equal(reply.cleanup, undefined);
    await s.reopen();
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

const writes = (f) => f.requests.filter((r) => r.method !== "GET").length;
const challenge = (target) => ({ target, purpose: "report", nonce: digest("fresh") });

test("B2: a missing fence after destruction cannot confirm cleanup", async (t) => {
  const s = await socketScenario(t, true, false, false);
  s.driver.fault = () => undefined;
  await s.reopen();
  const reply = await s.proof();
  assert.equal(reply.state, "quarantined");
  assert.equal(reply.cleanup, undefined);
});

test("B2: disarming cannot erase the only independent stop record", async (t) => {
  const s = await socketScenario(t, true, false, false);
  s.driver.disarm = async () => { s.driver.fault = () => undefined; return true; };
  await s.reopen();
  const reply = await s.proof();
  assert.equal(reply.state, "quarantined");
  assert.equal(reply.cleanup, undefined);
});

test("B2: signer compares the independent stop with the terminal frame", async (t) => {
  const s = await socketScenario(t, true, false, false);
  s.f.advance(5000);
  await s.run("tick");
  await s.proof();
  const { f, lease } = s;
  const key = digest(lease);
  const request = challenge(lease.task_id);
  await f.authority(request);
  for (const stop of [undefined, { binding: key, at: f.now() - 400, cause: "MISSING" },
    { binding: digest("other"), at: f.now(), cause: "WITHDRAWN" }]) {
    f.sources.fault = () => stop;
    await assert.rejects(f.authority(request));
  }
});

for (const mode of ["sleep", "inflight", "late", "no-time", "wrong-binding", "expired"]) {
  test("B1: independent sample publication during last wait: " + mode, async (t) => {
    for (const [exit_code, signal] of [[0, null], [7, null], [null, 9]]) {
      const s = await socketScenario(t, false, false, false);
      const { f, driver, lease } = s;
      const binding = digest(lease);
      const clock = { state: {}, current: () => true, saveFence: (stop) => stop(), save() {} };
      const owner = deadlineOwner(clock, f.now, () => {});
      owner.arm(binding, lease);
      const until = clock.state[binding].until;
      const root = directory(t);
      const witness = memoryWitness();
      let db = journal(root, "sample", witness, {});
      const probe = { arm: () => ({}) };
      let channel = guestChannel(lease, db, probe, f.now);
      await channel.monitor.arm(lease, lease.input_digest, 5, {});
      channel.events.started(lease, 34);
      const exit = { state: "finished", started_at: lease.issued_at, finished_at: utc(f.now()),
        timed_out: false, observation: { execution: "started", exit_code, signal } };
      channel.events.exited(lease, exit);
      const finish = () => channel.events.finished(lease, { ...exit, cases: commands.install.cases, evidence_digest: digest(binding) });
      let reads = 0;
      let published;
      const vm = { ...driver, async observe(key, final) {
        assert.equal(key, binding);
        if (++reads === 1) return channel.sample();
        assert.ok(final);
        if (reads === 2) {
          f.advance(3980);
          published = new Promise((resolve) => setImmediate(resolve)).then(() => {
            f.advance(mode === "late" ? 21 : 19);
            if (mode === "late") assert.throws(finish, /PROBE/);
            else finish();
            db.close();
            db = journal(root, "sample", witness);
            channel = guestChannel(lease, db, probe, f.now);
            f.advance(mode === "expired" ? limits.heartbeat : 2);
          });
          if (mode === "inflight") await published;
        }
        const result = channel.sample();
        if (result.state === "finished" && mode === "no-time") delete result.collected_at;
        if (result.state === "finished" && mode === "wrong-binding") result.binding = digest("other");
        return result;
      } };
      driver.observe = guardedDriver(vm, owner, { list: async () => [] }, f.sources.approvals).observe;
      f.advance(1000);
      const response = await exchange(s.client, "poll", lease);
      await published;
      db.close();
      assert.deepEqual(response.observation, exit.observation);
      assert.equal(clock.state[binding].until, until);
      const accepted = ["sleep", "inflight"].includes(mode);
      assert.equal(!!response.receipt, accepted);
      if (accepted) {
        assert.equal(response.first_reason, exit_code === 0 ? "PASS" : "TEST");
        assert.equal(response.receipt.collected_at, utc(Date.parse(exit.finished_at) + 4999));
      }
      assert.ok(reads <= 3);
    }
  });
}

for (const mode of ["timely", "reconnect", "destroyed"]) {
  test("B3: exit zero, " + mode + " after inventory verification", async (t) => {
    const s = await socketScenario(t, true, false, false);
    const { f, driver, lease, run } = s;
    const sample = driver.observe;
    driver.observe = async (binding) => {
      const value = await sample(binding);
      value.observation.exit_code = 0;
      return value;
    };
    if (mode !== "destroyed") driver.auditInventory = async () => [digest("residue")];
    if (mode === "timely") await run("tick");
    else {
      await exchange(s.client, "poll", lease);
      await new Promise((resolve) => s.server.close(resolve));
      f.advance(limits.heartbeat);
      await run("tick");
      f.advance(limits.destroy + 1);
      await run("tick");
      assert.equal(s.entry().failureProof, "pending");
      await s.reopen();
    }
    const reply = await s.proof();
    assert.equal(reply.first_reason, "PASS");
    assert.equal(reply.state, mode === "destroyed" ? "destroyed" : "quarantined");
    const before = writes(f);
    await run("tick");
    await run("tick");
    const { report, result } = s.entry();
    if (mode === "destroyed") {
      assert.equal(report, undefined);
      assert.equal(s.entry().failureProof, "pending");
      assert.equal(writes(f), before);
    } else {
      assert.deepEqual([report?.check_run_id, report?.conclusion, result.reason, result.first_reason, result.exit_code],
        [s.id, "failure", "CLEANUP", "CLEANUP", 0]);
      assert.equal(writes(f), before + 1);
      assert.equal(result.cleanup_digest, undefined);
    }
    assert.ok(s.view().quarantine);
    assert.equal(driver.starts, 1);
  });
}

test("B3: signer rejects recovery flags on a normal successful measurement", async () => {
  const f = fixture();
  const job = await f.submit();
  await f.step();
  await f.step();
  const entry = job.history.install[0];
  assert.equal(entry.result.reason, "PASS");
  await f.authority(challenge(entry.plan.task_id));
  entry.failureProof = "verified";
  await assert.rejects(f.authority(challenge(entry.plan.task_id)));
});

async function twoCandidates(t) {
  t.after(() => db.close());
  const root = directory(t);
  const witness = memoryWitness();
  let db = journal(root, "gate", witness, {});
  const s = await entrypoint(t, fixture());
  const { f, deliver, run, view } = s;
  f.gate = reportGate(db, f.now);
  deliver(f.envelope());
  deliver(f.envelope("control"));
  await run("drain");
  const [a, b] = Object.values(view().jobs);
  const first = () => view().jobs[a.key].history.install[0];
  const cancel = f.envelope("control", { action: "cancel", subject: b.history.install[0].plan.task_id });
  const reopen = () => {
    db.close();
    db = journal(root, "gate", witness);
    f.gate = reportGate(db, f.now);
  };
  return { ...s, first, cancel, reopen, a, b };
}

for (const point of ["before", "POST", "PATCH", "between", "signing", "late-create", "late-update"]) {
  test("C1: pause before same-ID recovery at " + point, async (t) => {
    const { f, first, cancel, deliver, run, reopen, a, b, view } = await twoCandidates(t);
    const update = ["PATCH", "between", "late-update"].includes(point);
    if (update) {
      await run("tick");
      await run("tick");
      assert.equal(first().result.reason, "PASS");
    }
    const late = point.startsWith("late-");
    const incoming = late ? f.envelope("pull_request") : cancel;
    const { approvals, channel } = f.sources;
    let injected = false;
    const inject = () => {
      if (injected) return;
      injected = true;
      if (late) return deliver(incoming);
      const save = approvals.record;
      approvals.record = (...args) => { save(...args); throw new Error("INTERRUPT"); };
      try { assert.throws(() => deliver(incoming), /INTERRUPT/); }
      finally { approvals.record = save; }
    };
    const before = writes(f);
    const all = approvals.all;
    let listed = false;
    let pulls = 0;
    f.onApi = ({ method, path }) => {
      if (injected) return;
      if (path.startsWith("/commits/")) {
        listed = true;
        if (point === "before") inject();
        if (point === "signing") approvals.all = () => {
          const rows = all();
          approvals.all = all;
          inject();
          return rows;
        };
      }
      if (listed && path === "/pulls/1") pulls++;
      if (late && pulls === 2 && path.startsWith("/git/ref/")) inject();
      if (method === point || (point === "between" && method === "GET" && path.startsWith("/check-runs/"))) inject();
    };
    await run("tick");
    assert.ok(injected);
    assert.equal(channel.highWater(), late ? 3 : 2);
    t.diagnostic("C1: " + JSON.stringify({ point, writes: writes(f) - before, frozen: !!f.gate.status(a.key)?.conflict }));
    assert.equal(writes(f) - before, ["POST", "PATCH", "between"].includes(point) ? 1 : 0);
    assert.ok(!f.gate.status(a.key)?.conflict && !view().jobs[a.key].conflict);
    assert.equal(first().report, undefined);
    reopen();
    await assert.rejects(f.authority(challenge(first().plan.task_id)), /DELIVERY_GAP/);
    if (!late) {
      assert.equal(approvals.lookup(cancel.delivery).status, "pending");
      const count = writes(f);
      await run("tick");
      assert.equal(writes(f), count);
      assert.ok(!view().jobs[b.key].conflict && !f.gate.status(b.key)?.conflict);
      deliver(incoming);
    }
    assert.equal((await run("drain")).sequence, 3);
    if (!late) assert.equal(approvals.lookup(cancel.delivery).status, "effective", approvals.lookup(cancel.delivery).rejected);
    for (let n = 0; n < 4 && !first().report; n++) await run("tick");
    assert.equal(first().report?.check_run_id, 100);
    assert.equal(f.runs.filter((r) => r.external_id === first().plan.task_id).length, 1);
    assert.equal(f.requests.filter((r) => r.method === "PATCH" && r.path === "/check-runs/100").length, 1);
    for (let n = 0; n < 4 && !view().jobs[b.key].history.install[0].check_run_id; n++) await run("tick");
    assert.ok(view().jobs[b.key].history.install[0].check_run_id);
    assert.ok(!view().jobs[b.key].conflict);
    assert.ok(!f.gate.status(a.key)?.conflict);
  });
}

test("C1: gate counter cannot stand in for witnessed contiguous application", async (t) => {
  const { f, first, deliver, a } = await twoCandidates(t);
  const target = first().plan.task_id;
  f.gate.begin(a.key, target, 2);
  await f.authority(challenge(target));
  deliver(f.envelope());
  await assert.rejects(f.authority(challenge(target)), /DELIVERY_GAP/);
  f.gate.begin(a.key, target, 3);
  await assert.rejects(f.authority(challenge(target)), /DELIVERY_GAP/);
});

test("C1: signed channel and applied headers agree across two delivery batches", async (t) => {
  const { f, a, run, first, deliver } = await twoCandidates(t);
  const target = first().plan.task_id;
  const ids = Array.from({ length: 9 }, () => deliver(f.envelope()).record.delivery);
  assert.equal((await run("drain")).sequence, 10);
  f.gate.begin(a.key, target, 10);
  await assert.rejects(f.authority(challenge(target)), /DELIVERY_GAP/);
  assert.equal((await run("drain")).sequence, 11);
  f.gate.begin(a.key, target, 11);
  const applied = f.sources.applied;
  for (const edit of [
    (state) => { delete state.deliveries[ids[3]]; },
    (state) => { state.deliveries[ids[6]].header = digest("other"); },
    (state) => { state.outcomes[ids[0]] = {}; },
  ]) {
    f.sources.applied = () => { const state = applied(); edit(state); return state; };
    await assert.rejects(f.authority(challenge(target)), /DELIVERY_GAP/);
  }
  f.sources.applied = applied;
  await run("tick");
  assert.equal(first().check_run_id, 100);
  assert.equal(writes(f), 1);
});

test("B3: the witness must retain the original pending failure, not just the replacement", async (t) => {
  const s = await socketScenario(t, true, false, false);
  const { driver, f, lease, run } = s;
  const id = lease.task_id;
  driver.auditInventory = async () => [digest("residue")];
  await exchange(s.client, "poll", lease);
  await new Promise((resolve) => s.server.close(resolve));
  f.advance(limits.heartbeat);
  await run("tick");
  f.advance(limits.destroy + 1);
  await run("tick");
  assert.equal(s.entry().failureProof, "pending");
  await s.reopen();
  const reply = await s.proof();
  const count = writes(f);
  const recovery = f.sources.recovery;
  f.sources.recovery = () => undefined;
  await run("tick");
  assert.equal(writes(f), count);
  assert.equal(s.entry().report, undefined);
  const { measures, proposal } = f.sources;
  for (const mutate of [
    (pending) => { pending.revoked.at = pending.completed_at; },
    (pending) => { pending.observation.signal = 9; },
    (pending) => { pending.check_run_id++; },
    (pending) => { pending.lease.generation++; },
  ]) {
    f.sources.recovery = () => { const item = recovery(id); mutate(item); return item; };
    await assert.rejects(f.authority(challenge(id)));
  }
  f.sources.recovery = recovery;
  await f.authority(challenge(id));
  for (const mutate of [
    (item) => { item.revoked.at = item.completed_at; },
    (item) => { item.first_reason = "PASS"; },
    (item) => { delete item.check_run_id; },
    (item) => { delete item.failureProof; },
  ]) {
    f.sources.proposal = (request) => {
      const job = proposal(request);
      mutate(job.history.install[0]);
      return job;
    };
    await assert.rejects(f.authority(challenge(id)));
  }
  f.sources.proposal = proposal;
  const record = measures.get(id);
  for (const mutate of [
    (r) => { delete r.receipt; delete r.finished_at; delete r.started_at; },
    (r) => { r.receipt.collected_at = utc(Date.parse(r.finished_at) + 5001); },
    (r) => { delete r.receipt.collected_at; },
    (r) => { r.binding = digest("other"); },
  ]) {
    record.reply = structuredClone(reply);
    mutate(record.reply);
    await assert.rejects(f.authority(challenge(id)));
  }
  record.reply = reply;
  const fault = f.sources.fault;
  f.sources.fault = () => undefined;
  record.reply = { ...reply, inventory: { never_claimed: true } };
  await assert.rejects(f.authority(challenge(id)));
  f.sources.fault = fault;
  record.reply = reply;
  await run("tick");
  assert.equal(s.entry().report?.check_run_id, s.id);
  assert.equal(s.entry().report.conclusion, "failure");
  assert.equal(writes(f), count + 1);
  assert.ok(s.view().quarantine);
});
