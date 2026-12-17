import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { directory, entrypoint, fixture, head, memoryWitness } from "./fixture.mjs";
import { socketScenario } from "./socket-fixture.mjs";
import { deadlineOwner, guestChannel } from "./provider.mjs";
import { journal } from "./journal.mjs";
import { witnessStore } from "./evidence.mjs";
import { publish, reportGate } from "./checks.mjs";
import { exchange } from "./manager.mjs";
import { commands, digest, utc } from "./policy.mjs";

test("B2: a failed first fence cannot extend the deadline after owner restart", async (t) => {
  const s = await socketScenario(t, true, false, false, (driver, f) => {
    const start = driver.start;
    driver.start = (key) => { f.advance(5000); return start(key); };
  });
  const { f, lease, driver, run } = s;
  const root = directory(t);
  const witness = witnessStore(directory(t), f.config.deployment, "owner");
  const db = journal(root, "owner", witness, {});
  const key = digest(lease);
  const issued = Date.parse(lease.issued_at);
  const stops = [];
  let reads = 0;
  const stop = (binding) => stops.push([binding, f.now() - issued, reads]);
  const owner = deadlineOwner(db, f.now, stop);
  assert.equal(owner.arm(key, lease), true);
  assert.equal(s.engine.state.tasks[lease.task_id].heartbeat, issued + 5000);
  f.advance(55000);
  const read = witness.head;
  witness.head = () => { reads++; throw new Error("OFFLINE"); };
  try {
    assert.throws(owner.sweep, /FENCE/);
    assert.equal(stops.length, 1);
    assert.equal(stops[0][0], key);
    assert.equal(stops[0][1], 60000);
  } finally {
    witness.head = read;
    db.close();
  }

  f.advance(30000);
  let recovered;
  try {
    recovered = journal(root, "owner", witness);
  } catch (error) {
    assert.match(error.message, /ROLLBACK/);
  }
  const reopened = recovered && deadlineOwner(recovered, f.now, stop);
  reopened?.sweep();
  const fault = reopened?.fault(key);
  driver.fault = (binding) => {
    if (!reopened) throw new Error("OFFLINE");
    return reopened.fault(binding);
  };
  const destroy = driver.fenceAndDestroy;
  driver.fenceAndDestroy = (...args) => { f.advance(190000 - (f.now() - issued)); return destroy(...args); };
  try {
    await s.reopen();
    const reply = await s.proof();
    t.diagnostic("B2 " + JSON.stringify({ reads, first: stops[0][1], reopened: fault && fault.at - issued,
      state: reply.state, cleanup: !!reply.cleanup, elapsed: f.now() - issued }));
    assert.equal(reply.state, "quarantined");
    assert.equal(reply.cleanup, undefined);
    assert.equal(stops[0][2], 1); // No second witness read before stop.
    assert.equal(db.current(), false);
    assert.throws(() => owner.fault(key), /WITNESS/);
    if (fault) assert.equal(fault.at, issued + 60000);
    f.advance(190000 - (f.now() - issued));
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
  } finally { recovered?.close(); }
});

test("B2: SIGKILL inside the first stop cannot revive the old witnessed lease", (t) => {
  const root = directory(t);
  const records = directory(t);
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./deadline-crash-fixture.mjs", import.meta.url)),
    root, records], { timeout: 5000 });
  assert.equal(child.signal, "SIGKILL");
  const stored = (name) => JSON.parse(readFileSync(join(root, name), "utf8"));
  const { binding, now } = stored("stopped");
  assert.equal(now, 60000);
  const witness = witnessStore(records, digest("deployment"), "owner");
  const lock = stored("owner.json.lock");
  witness.retired = (name, previous, hash) => name === "owner" && previous.id === lock.id &&
    previous.pid === child.pid && witness.head(name) === hash && child.signal === "SIGKILL";
  assert.throws(() => journal(root, "owner", witness), /LOCKED|ROLLBACK/);
  assert.deepEqual(stored("owner.json").state[binding].fault, { binding, at: now, cause: "WITNESS" });
});

for (const mode of ["stale", "fresh", "last-ms", "late-wakeup", "late-return", "no-sample", "stale-again"]) {
  test("B1: fixed read budget for " + mode, async (t) => {
    for (const [exit_code, signal] of [[0, null], [7, null], [null, 9]]) {
      const s = await socketScenario(t, false, false, false);
      const { f, lease, driver } = s;
      const start = f.now();
      const to = (ms) => f.advance(start + ms - f.now());
      const sample = journal(directory(t), "sample", memoryWitness(), {});
      const channel = guestChannel(lease, sample, { arm: () => ({}) }, f.now);
      await channel.monitor.arm(lease, lease.input_digest, 5, {});
      channel.events.started(lease, 34);
      const observation = { execution: "started", exit_code, signal };
      const exit = { state: "finished", started_at: utc(start), finished_at: utc(start), timed_out: false, observation };
      channel.events.exited(lease, exit);
      let calls = 0;
      let published;
      let old;
      driver.observe = async (binding, final) => {
        if (++calls === 1) return channel.sample();
        assert.ok(final);
        if (calls === 2) {
          to(4980);
          old = channel.sample();
          published = new Promise((resolve) => setImmediate(resolve)).then(() => {
            to(4999);
            if (mode !== "no-sample") channel.events.finished(lease, {
              ...exit, evidence_digest: digest(binding), cases: commands.install.cases,
            });
            to(mode === "late-wakeup" || mode === "last-ms" ? 5020 : mode === "late-return" ? 5030 : 5001);
          });
          if (mode === "late-wakeup" || mode === "last-ms") return old;
          await published;
          return ["fresh", "late-return"].includes(mode) ? channel.sample() : old;
        }
        if (mode === "late-wakeup") to(5030);
        if (mode === "last-ms") to(5024);
        return mode === "stale-again" ? old : channel.sample();
      };
      to(1000);
      const result = await exchange(s.client, "poll", lease);
      await published;
      sample.close();
      const accepted = ["stale", "fresh", "last-ms"].includes(mode);
      t.diagnostic("B1 " + JSON.stringify({ mode, calls, at: f.now() - start, sealed: !!result.receipt }));
      assert.deepEqual(result.observation, observation);
      assert.equal(!!result.receipt, accepted);
      assert.equal(calls, ["fresh", "late-return"].includes(mode) ? 2 : 3);
      if (accepted) {
        assert.equal(result.receipt.collected_at, utc(start + 4999));
        assert.equal(result.first_reason, exit_code === 0 ? "PASS" : "TEST");
      }
    }
  });
}

test("B1: a blocked event loop cannot hide a late response behind a stalled UTC clock", async (t) => {
  const s = await socketScenario(t, false, false, false);
  const { f, lease, driver } = s;
  const initial = driver.observe;
  const exit = await initial(digest(lease));
  f.advance(4980);
  driver.observe = async (binding, final) => {
    if (!final) return { ...exit, state: "exited" };
    // The timer callback cannot run during this synchronous transport stall.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 65);
    return { ...exit, collected_at: utc(f.now()) };
  };
  const result = await exchange(s.client, "poll", lease);
  assert.deepEqual(result.observation, exit.observation);
  assert.equal(result.receipt, undefined);
});

const job = (s) => Object.values(s.view().jobs)[0];
const first = (s) => job(s).history.install[0];
const posts = (s) => s.f.requests.filter((r) => r.method === "POST").length;
const reads = (s, id) => s.f.requests.filter((r) => r.method === "GET" && r.path === "/check-runs/" + id).length;

for (const point of ["before-commit", "after-commit", "unknown"]) {
  test("C1: creation intent and incoming delivery at " + point, async (t) => {
    const s = await entrypoint(t, fixture());
    const { f, c, deliver, run } = s;
    const root = directory(t);
    const witness = witnessStore(directory(t), f.config.deployment, "reporter");
    journal(root, "reporter", witness, {}).close();
    c.reporter = async (task) => {
      const db = journal(root, "reporter", witness);
      try { return await publish(f, task, db); }
      finally { db.close(); }
    };
    deliver(f.envelope());
    await run("drain");
    const target = first(s).plan.task_id;
    const file = () => readFileSync(join(root, "reporter.json"), "utf8");
    const intent = () => JSON.parse(file()).state[target];
    let injected = false;
    const commit = witness.commit;
    witness.commit = (name, previous, next, record) => {
      if (injected || point === "unknown" || !JSON.parse(record).state[target]?.creating)
        return commit(name, previous, next, record);
      assert.equal(file(), record);
      if (point === "after-commit") commit(name, previous, next, record);
      injected = true;
      deliver(f.envelope());
      if (point === "before-commit") commit(name, previous, next, record);
    };
    if (point === "unknown") {
      const write = f.github.write;
      f.github.write = (...args) => {
        if (args[1] !== "POST") return write(...args);
        injected = true;
        // Synthetic transport whose response and independent ID are both lost.
        f.requests.push({ method: "POST", path: args[0] });
        throw new Error("OFFLINE");
      };
    }
    await run("tick");
    assert.ok(injected);
    assert.equal(witness.head("reporter"), digest(["reporter", file()]));
    assert.equal(f.gate.status(job(s).key)?.task, target);
    t.diagnostic("C1 " + JSON.stringify({ point, posts: posts(s), creating: intent().creating }));
    assert.equal(posts(s), point === "unknown" ? 1 : 0);
    assert.equal(intent().creating, point === "unknown");
    if (point === "unknown") await run("tick");
    else await assert.rejects(run("tick"), /FROZEN/);
    assert.ok(!f.gate.status(job(s).key).conflict);
    assert.equal(posts(s), point === "unknown" ? 1 : 0);
    assert.equal(first(s).check_run_id, undefined);
    if (point === "unknown") {
      assert.equal(f.runs.length, 0);
      assert.equal(f.calls.includes("execute"), false);
      return;
    }
    assert.equal((await run("drain")).sequence, 2);
    await run("tick");
    assert.equal(first(s).check_run_id, 100);
    assert.equal(intent().id, 100);
    assert.equal(posts(s), 1);
    assert.equal(f.runs.filter((r) => r.external_id === target).length, 1);
    assert.equal(f.gate.status(job(s).key), null);
    await run("tick");
    const before = reads(s, 100);
    await run("tick");
    assert.equal(reads(s, 100), before + 2);
    assert.equal(first(s).report.check_run_id, 100);
    assert.equal(f.requests.filter((r) => r.method === "PATCH" && r.path === "/check-runs/100").length, 1);
  });
}

// The controller and gate use real journals. Approval and remote stores
// are fixtures around the final read of an already persisted failure.
for (const point of ["intent", "delivery", "revoke", "conclusion"]) {
  test("C1/A1: outstanding failure read meets " + point, async (t) => {
    const s = await entrypoint(t, fixture());
    const { f, run, deliver, view } = s;
    t.after(() => gate.close());
    const root = directory(t);
    const witness = witnessStore(directory(t), f.config.deployment, "gate");
    let gate = journal(root, "gate", witness, {});
    const reopen = () => {
      gate.close();
      gate = journal(root, "gate", witness);
      f.gate = reportGate(gate, f.now);
    };
    f.gate = reportGate(gate, f.now);
    deliver(f.envelope());
    await run("drain");
    await run("tick");
    f.onManager = (op, r) => { if (op === "poll") r.receipt.exit_code = 7; };
    await run("tick");
    f.gate.complete = () => { throw new Error("INTERRUPTED"); };
    await run("tick");
    const old = first(s);
    assert.ok(old.result.cleanup_digest);
    assert.equal(old.report.conclusion, "failure");
    const { task_id: task, candidate_key: key } = old.plan;
    reopen();
    assert.equal(f.gate.status(key).task, task);
    const retry = () => f.envelope("control", { action: "retry", subject: task, sha: head });
    const incoming = point === "revoke" ? f.envelope("control", { action: "revoke", subject: key, sha: head }) : retry();
    const { approvals, channel } = f.sources;
    const all = approvals.all;
    let injected = false;
    const before = reads(s, old.check_run_id);
    const count = () => f.requests.filter((r) => r.method !== "GET").length;
    const writes = count();
    f.onApi = ({ method, path, value }) => {
      if (injected || method !== "GET" || path !== "/check-runs/" + old.check_run_id) return;
      if (point === "conclusion") {
        injected = true;
        value.conclusion = "success";
        return;
      }
      approvals.all = () => {
        const rows = all();
        approvals.all = all;
        injected = true;
        if (point === "intent") {
          const save = approvals.record;
          approvals.record = (...args) => { save(...args); throw new Error("INTERRUPT"); };
          try { assert.throws(() => deliver(incoming), /INTERRUPT/); }
          finally { approvals.record = save; }
        } else deliver(incoming);
        return rows;
      };
    };
    await run("tick");
    assert.ok(injected);
    assert.equal(reads(s, old.check_run_id), before + 1);
    assert.equal(count(), writes);
    reopen();
    const held = f.gate.status(key);
    t.diagnostic("C1/A1 " + JSON.stringify({ point, sequence: channel.highWater(), frozen: !!held.conflict }));
    if (point === "revoke" || point === "conclusion") {
      assert.ok(held.conflict);
      assert.equal(job(s).conflict, task);
      for (const [entry] of Object.values(job(s).history)) {
        assert.throws(() => f.gate.begin(key, entry.plan.task_id), /REPORT_CONFLICT/);
        await assert.rejects(f.authority({ target: entry.plan.task_id, purpose: "report", nonce: digest("fresh") }));
      }
      await run("drain");
      await run("tick");
      assert.equal(count(), writes);
      return;
    }
    assert.equal(held.task, task);
    assert.ok(!held.conflict && !job(s).conflict);
    assert.equal(approvals.lookup(incoming.delivery).status, "pending");
    assert.equal(channel.highWater(), point === "intent" ? 1 : 2);
    if (point === "intent") {
      await run("tick");
      assert.equal(count(), writes);
      deliver(incoming);
    }
    await run("drain");
    assert.equal(view().deliveries[incoming.delivery].rejection, "REPORT_PENDING");
    assert.equal(job(s).history.install.length, 1);
    reopen();
    const prior = reads(s, old.check_run_id);
    await run("tick");
    assert.equal(reads(s, old.check_run_id), prior + 1);
    assert.equal(f.gate.status(key), null);
    assert.equal(first(s).report.check_run_id, old.check_run_id);
    assert.equal(view().slot, job(s).history.processtree[0].plan.task_id);
    assert.equal(f.runs.filter((r) => r.external_id === task).length, 1);
    assert.equal(f.requests.filter((r) => r.method === "PATCH" && r.path === "/check-runs/" + old.check_run_id).length, 1);
    await run("tick");
    deliver(retry());
    await run("drain");
    assert.equal(job(s).history.install.length, 2);
  });
}
