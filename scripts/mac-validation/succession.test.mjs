import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { directory, entrypoint, fixture, head } from "./fixture.mjs";
import { authorizations, deliverySource, reopenDelivery, witnessStore } from "./evidence.mjs";
import { github, reportGate } from "./checks.mjs";
import { journal, writerSession } from "./journal.mjs";
import { manager } from "./manager.mjs";
import { deadlineOwner, guardedDriver } from "./provider.mjs";
import { socketScenario } from "./socket-fixture.mjs";
import { digest, hex, limits } from "./policy.mjs";

function partition(t, name, state) {
  const root = directory(t);
  const records = directory(t);
  const witness = witnessStore(records, digest("deployment"), name);
  journal(root, name, witness, state).close();
  const file = join(root, name + ".json");
  return { directory: root, records, witness, file, read: () => JSON.parse(readFileSync(file, "utf8")).state };
}

function loseReadback(witness, when = () => true) {
  const commit = witness.commit;
  witness.commit = (...args) => {
    commit(...args);
    if (!when(JSON.parse(args[3]).state)) return;
    witness.commit = commit;
    const read = witness.head;
    witness.head = () => { witness.head = read; throw new Error("OFFLINE"); };
  };
}

async function scenario(t) {
  let close;
  t.after(() => close?.());
  const f = fixture();
  const { config, keys, now } = f;
  const books = { gate: partition(t, "gate", {}), approvals: partition(t, "approvals", {}),
    channel: partition(t, "channel", []) };
  const originals = new Map();
  const pending = [];
  const archive = {
    put(key, envelope) {
      if (originals.has(key)) assert.deepEqual(originals.get(key), envelope);
      originals.set(key, structuredClone(envelope));
    },
    get: (key) => originals.get(key), pending: () => pending,
  };
  const alerts = [];
  const alert = (event) => alerts.push(event);
  const seal = (domain, record) => f.seal("channel", domain, record);
  const session = writerSession(config.deployment, alert);
  close = session.close;
  f.gate = reportGate(session.reopen("gate", books.gate), now);
  const approvals = authorizations(session.reopen("approvals", books.approvals), config, keys, f.gate.registerRetry);
  const channel = deliverySource({ config, keys, now, archive, seal,
    journal: session.reopen("channel", books.channel), approvals });
  Object.assign(f.sources, { approvals, channel });
  const { c, run, deliver, view } = await entrypoint(t, f);
  const { directory, witness } = c;
  // Independent readback must not follow c.witness to a client session.
  f.sources.applied = () => {
    const bytes = readFileSync(join(directory, "controller.json"), "utf8");
    assert.equal(digest(["controller", bytes]), witness.head("controller"));
    return JSON.parse(bytes).state;
  };
  deliver(f.envelope());
  await run("drain");
  for (let n = 0; n < 3; n++) await run("tick");
  f.onManager = (op, r) => { if (op === "poll") r.receipt.exit_code = 7; };
  await run("tick");
  await run("tick");
  const job = () => Object.values(view().jobs)[0];
  const history = () => job().history.processtree;
  const [old] = history();
  assert.equal(old.report.conclusion, "failure");
  assert.ok(old.result.cleanup_digest);
  const { task_id: taskId, candidate_key: key } = old.plan;
  const checkId = old.check_run_id;
  const retry = () => f.envelope("control", { action: "retry", sha: head, subject: taskId });
  const early = retry();
  const id = early.delivery;
  archive.put(id, early);
  pending.push({ delivery: id, fingerprint: digest(early) });
  const calls = () => [f.requests.filter((r) => r.method !== "GET").length,
    f.calls.filter((op) => ["prepare", "execute"].includes(op)).length];
  const before = calls();
  const firstRead = f.requests.length;
  const reads = () => f.requests.slice(firstRead).filter((r) => r.path.startsWith("/check-runs/")).map((r) => r.path);
  function unchanged() {
    assert.deepEqual(calls(), before);
    assert.deepEqual(history()[0].report, old.report);
    assert.deepEqual(history()[0].result, old.result);
  }
  const options = { config, keys, now, archive, seal, books, alert, applied: f.sources.applied };
  async function resume() {
    close();
    const next = reopenDelivery(options);
    close = next.close;
    Object.assign(f.sources, { approvals: next.signer.approvals, channel: next.signer.channel });
    f.sources.reports.status = next.signer.status;
    f.sources.proposal = ({ target }) => target === key || target === taskId ? job() : undefined;
    const ports = await next.resume({ directory, witness, services: f, taskId, checkId });
    Object.assign(c, ports.controller);
    f.gate = c.gate;
    return ports;
  }
  return { f, c, books, pending, id, taskId, early, key, checkId, alerts, options, archive, now, retry, close: () => close(),
    history, unchanged, reads, view, run, deliver, resume, hold: () => f.gate.begin(key, taskId, view().sequence) };
}

for (const name of ["gate", "approvals", "channel", "settle", "complete"]) {
  test("handoff: lost " + name + " readback, one original, one decision and no new writes", async (t) => {
    const s = await scenario(t);
    const { f, c, key, taskId, early, id, books, checkId, now } = s;
    s.hold();
    const at = now();
    if (name === "settle" || name === "complete") {
      s.deliver(early);
      if (name === "settle") loseReadback(books.approvals.witness);
      else loseReadback(books.gate.witness, (state) => !state[key]);
      await assert.rejects(s.resume(), /OFFLINE|RETIRED/);
    } else {
      loseReadback(books[name].witness);
      assert.throws(() => s.deliver(early), /OFFLINE/);
    }
    assert.equal(s.alerts[0].stage, "readback");
    assert.equal(s.alerts[0].code, "BUSINESS_PAUSED");
    assert.ok(hex(s.alerts[0].writer));
    if (name === "approvals") f.advance(1);
    const closed = name === "complete";
    assert.equal(!!books.gate.read()[key], !closed);
    const ports = await s.resume();
    const capture = (env) => ports.intake.capture(env, digest(env), f.config.deployment);
    assert.equal(capture(early).record.sequence, 2);
    assert.equal(c.highWater(), 2);
    assert.equal(c.gate.status(key), null);
    assert.equal(books.gate.read().retries[digest(id)].pending, true);
    assert.equal(books.approvals.read()[id].reportPending, true);
    if (name === "approvals") assert.equal(books.approvals.read()[id].at, at);
    assert.equal(books.approvals.read()[id].rejected, "REPORT_PENDING");
    assert.equal(s.view().deliveries[id].rejection, "REPORT_PENDING");
    assert.equal(s.history().length, 1);
    assert.deepEqual(s.reads(), Array(closed ? 2 : 1).fill("/check-runs/" + checkId));
    assert.equal(ports.controller.gate.registerRetry, undefined);
    assert.throws(() => c.settle({ record: { delivery: id } }), /INTENT/);
    s.unchanged();
    const fresh = s.retry();
    capture(fresh);
    await s.run("drain");
    assert.equal(books.approvals.read()[fresh.delivery].reportPending, false);
    assert.equal(books.approvals.read()[fresh.delivery].status, "effective");
    assert.equal(s.history().length, 2);
    assert.equal(s.history()[1].authorization.request, fresh.delivery);
    assert.equal(s.history()[0].plan.task_id, taskId);
    s.unchanged();
  });
}

test("handoff: no held report and no first decision cannot become a fresh authorization", async (t) => {
  const s = await scenario(t);
  await assert.rejects(s.resume(), /RETRY_ORDER/);
  assert.deepEqual(s.books.gate.read(), {});
  assert.deepEqual(s.books.approvals.read(), {});
  assert.equal(s.books.channel.read().length, 1);
  assert.equal(s.reads().length, 0);
  s.unchanged();
});

test("handoff: cached and queued callbacks stay retired even after successful rebinding", async (t) => {
  const s = await scenario(t);
  s.hold();
  const ports = await s.resume();
  const { controller: c, intake, bind } = ports;
  const env = s.retry();
  const capture = () => intake.capture(env, digest(env), s.f.config.deployment);
  const dispatch = bind(() => assert.fail("dispatch"));
  const write = bind(() => assert.fail("write"));
  const queued = Promise.resolve().then(capture);
  const pending = Promise.withResolvers();
  const late = bind(() => pending.promise)();
  const witness = s.books.channel.witness;
  loseReadback(witness);
  // A signed record may already be durable. A successful witness read
  // by a different callback must not turn this failure into an ACK.
  assert.throws(capture, /OFFLINE/);
  assert.equal(s.books.channel.read().length, 3);
  await assert.rejects(queued, /RETIRED/);
  const retired = () => {
    for (const call of [capture, intake.header, c.highWater, c.delivery, c.settle, c.gate.status, c.gate.retryPending,
      c.gate.begin, c.gate.complete, c.witness.head, dispatch, write, s.f.sources.approvals.all])
      assert.throws(call, /RETIRED/);
  };
  retired();
  assert.throws(() => s.close(), /IN_FLIGHT/);
  assert.throws(() => reopenDelivery(s.options), /EEXIST/);
  pending.resolve("accepted");
  await assert.rejects(late, /RETIRED/);
  s.close();
  const next = reopenDelivery(s.options);
  try {
    retired();
    assert.equal(next.signer.channel.highWater(), 3);
  } finally { next.close(); }
  s.unchanged();
});

for (const [fault, expected] of [
  ["expired", /EXPIRED/], ["fingerprint", /ORIGINAL/], ["wrong SHA", /SUBJECT/],
  ["no inventory", /UNRESOLVED/], ["wrong check", /REPORT_CONFLICT/],
  ["missing sequence", /RETRY_ORDER/], ["different grant", /RETRY_ORDER/], ["reordered", /GAP/],
  ["unknown decision", /RETRY_ORDER/], ["missing header", /GAP/],
]) {
  test("handoff: block " + fault + " without clearing the old gate", async (t) => {
    const s = await scenario(t);
    const { books, id, early, taskId, pending, archive, key, f } = s;
    s.hold();
    if (fault === "expired") f.advance(60_000);
    else if (fault === "fingerprint") pending[0].fingerprint = digest("different");
    else if (fault === "wrong SHA") {
      const env = f.envelope("control", { action: "retry", subject: taskId });
      archive.put(env.delivery, env);
      pending[0] = { delivery: env.delivery, fingerprint: digest(env) };
    } else if (fault === "no inventory") archive.pending = () => undefined;
    else if (fault === "wrong check") {
      f.onApi = ({ path, value }) => { if (path.startsWith("/check-runs/")) value.id++; };
    } else {
      s.deliver(early);
      if (fault === "reordered") {
        const other = s.retry();
        archive.put(other.delivery, other);
        pending.unshift({ delivery: other.delivery, fingerprint: digest(other) });
      } else {
        s.close();
        const name = fault === "different grant" ? "approvals" : fault === "missing header" ? "channel" : "gate";
        const db = journal(books[name].directory, name, books[name].witness);
        if (fault === "missing sequence") delete db.state.retries[digest(id)].sequence;
        if (fault === "different grant") db.state[id].reportPending = false;
        if (fault === "unknown decision") db.state.retries[digest(id)].pending = null;
        if (fault === "missing header") db.state.shift();
        db.save();
        db.close();
      }
    }
    await assert.rejects(s.resume(), expected);
    assert.equal(books.gate.read()[key].task, taskId);
    if (fault === "wrong check") {
      assert.equal(books.gate.read()[key].conflict, true);
      assert.equal(s.view().jobs[key].conflict, taskId);
    } else {
      assert.equal(s.view().sequence, 1);
      assert.equal(s.reads().length, 0);
    }
    assert.equal(s.history().length, 1);
    s.unchanged();
  });
}

test("handoff: released writer, child exit, exact retirement and exclusive recovery", (t) => {
  const book = partition(t, "gate", {});
  const session = () => writerSession(digest("deployment"), () => {});
  const first = session();
  const db = first.reopen("gate", book);
  const child = () => spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { journal } from "${new URL("./journal.mjs", import.meta.url)}";
    import { witnessStore } from "${new URL("./evidence.mjs", import.meta.url)}";
    const [root, records, deployment] = process.argv.slice(1);
    try { journal(root, "gate", witnessStore(records, deployment, "gate")); }
    catch (error) { process.exit(error.code === "EEXIST" ? 23 : 1); }
  `, book.directory, book.records, digest("deployment")], { timeout: 5000 });
  assert.equal(child().status, 23);
  first.close();
  const retired = child();
  assert.equal(retired.status, 0);
  assert.equal(db.current(), false);
  assert.throws(db.save, /CLOSED/);
  assert.throws(() => session().reopen("gate", book), /EEXIST/);
  const lock = book.file + ".lock";
  const previous = JSON.parse(readFileSync(lock, "utf8"));
  assert.equal(retired.pid, previous.pid);
  book.witness.retired = () => false;
  assert.throws(() => session().reopen("gate", book), /LOCKED/);
  const head = book.witness.head("gate");
  book.witness.retired = (name, owner, hash) => name === "gate" && hash === head &&
    owner.id === previous.id && owner.pid === retired.pid;
  const next = session();
  next.reopen("gate", book);
  assert.deepEqual(JSON.parse(readFileSync(lock + "." + digest(previous), "utf8")), previous);
  assert.throws(() => session().reopen("gate", book), /LOCKED/);
  next.close();
  writeFileSync(lock + ".recovery", "", { flag: "wx" });
  assert.throws(() => session().reopen("gate", book), /LOCKED/);
});

for (const stage of ["predecessor", "local", "commit_unknown", "readback"]) {
  test("handoff: " + stage + " pauses ordinary calls and preserves ambiguous state", (t) => {
    const alerts = [];
    const book = partition(t, "owner", {});
    const { witness } = book;
    const session = writerSession(digest("deployment"), (event) => alerts.push(event));
    const db = session.reopen("owner", book);
    const queued = session.bind(() => true);
    const head = witness.head;
    if (stage === "predecessor") witness.head = () => { throw new Error("private"); };
    if (stage === "local") db.state.invalid = 1n;
    if (stage === "commit_unknown") witness.commit = () => { throw new Error("private"); };
    if (stage === "readback") loseReadback(witness);
    assert.throws(db.save);
    witness.head = head;
    assert.throws(queued, /RETIRED/);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].stage, stage);
    assert.ok(!JSON.stringify(alerts).includes("private"));
    session.close();
    if (stage === "readback") writeFileSync(book.file + ".fence", "", { flag: "wx" });
    const next = writerSession(digest("deployment"), () => {});
    if (stage === "readback" || stage === "commit_unknown")
      assert.throws(() => next.reopen("owner", book), /ROLLBACK/);
    else assert.deepEqual(next.reopen("owner", book).state, {});
    next.close();
  });
}

for (const mode of ["timely", "late", "stop fault"]) {
  test("handoff: independent stop and cleanup keep the original cutoff, " + mode, async (t) => {
    const alerts = [];
    const session = writerSession(digest("deployment"), (event) => alerts.push(event.code));
    const business = partition(t, "gate", {});
    const gate = session.reopen("gate", business);
    const clock = partition(t, "owner", {});
    const db = journal(clock.directory, "owner", clock.witness);
    let sweep;
    const stops = [];
    const s = await socketScenario(t, true, false, false, (driver, f) => {
      const vm = { ...driver };
      const owner = deadlineOwner(db, f.now, (key) => {
        stops.push(key);
        if (mode === "stop fault" && stops.length === 1) throw new Error("unconfirmed");
      });
      sweep = session.safety("STOP", owner.sweep);
      const physical = vm.fenceAndDestroy;
      const clone = vm.clone;
      let inventory = [];
      vm.clone = async (...args) => {
        const ready = await clone(...args);
        inventory = [ready.resources];
        return ready;
      };
      vm.fenceAndDestroy = (...args) => {
        inventory = [];
        f.advance(mode === "late" ? limits.destroy : limits.destroy - 1000);
        return physical(...args);
      };
      Object.assign(driver, guardedDriver(vm, owner, { list: async () => inventory }, f.sources.approvals));
    });
    const { f, lease, driver } = s;
    const key = digest(lease);
    const renew = session.bind(driver.observe);
    const reclaim = session.safety("CLEANUP", s.engine.watchdog);
    business.witness.head = () => { throw new Error("OFFLINE"); };
    assert.throws(gate.save, /OFFLINE/);
    assert.throws(() => renew(key), /RETIRED/);
    f.advance(limits.heartbeat + 400);
    if (mode === "stop fault") assert.throws(sweep, /FENCE/);
    else sweep();
    sweep();
    assert.deepEqual(stops, [key, key]);
    assert.equal(db.state[key].fault.at, Date.parse(lease.issued_at) + limits.heartbeat);
    if (mode === "timely") {
      await reclaim();
      assert.deepEqual(alerts, ["BUSINESS_PAUSED"]);
      assert.equal(driver.destroys, 1);
      assert.ok(s.engine.state.tasks[lease.task_id].cleanup?.no_residue);
    } else {
      await assert.rejects(reclaim(), /QUARANTINE/);
      assert.equal(s.engine.state.quarantine, true);
      assert.equal(s.engine.state.tasks[lease.task_id].cleanup, undefined);
      if (mode === "stop fault") {
        assert.equal(db.current(), false);
        assert.deepEqual(alerts, ["BUSINESS_PAUSED", "STOP_FAILED", "CLEANUP_FAILED"]);
      } else {
        assert.equal(driver.destroys, 1);
        assert.deepEqual(alerts, ["BUSINESS_PAUSED", "CLEANUP_FAILED"]);
      }
    }
    if (mode !== "stop fault") assert.equal(s.engine.state.tasks[lease.task_id].revoked_at,
      Date.parse(lease.issued_at) + limits.heartbeat);
    assert.equal(driver.starts, 1);
    assert.throws(() => renew(key), /RETIRED/);
    session.close();
    db.close();
  });
}

test("handoff: a decision missing from the protected inventory prevents closure", async (t) => {
  const s = await scenario(t);
  s.hold();
  loseReadback(s.books.gate.witness);
  assert.throws(() => s.deliver(s.early), /OFFLINE/);
  s.pending.length = 0;
  await assert.rejects(s.resume(), /RETRY_ORDER/);
  assert.equal(s.books.gate.read()[s.key].task, s.taskId);
  assert.equal(s.books.channel.read().length, 1);
  assert.equal(s.reads().length, 0);
  s.unchanged();
});

test("handoff: incoming original during controller save pauses before close", async (t) => {
  const s = await scenario(t);
  s.hold();
  const witness = s.c.witness;
  const commit = witness.commit;
  const incoming = s.retry();
  witness.commit = (...args) => {
    commit(...args);
    const state = JSON.parse(args[3]).state;
    if (state.sequence === 2 && !state.outcomes[s.id] && s.reads().length) {
      witness.commit = commit;
      s.archive.put(incoming.delivery, incoming);
      s.pending.push({ delivery: incoming.delivery, fingerprint: digest(incoming) });
    }
  };
  await assert.rejects(s.resume(), /DELIVERY_GAP/);
  assert.equal(s.books.gate.read()[s.key].task, s.taskId);
  assert.equal(s.books.channel.read().length, 2);
  await s.resume();
  assert.equal(s.view().sequence, 3);
  for (const { delivery } of s.pending) {
    assert.equal(s.books.approvals.read()[delivery].rejected, "REPORT_PENDING");
    assert.equal(s.view().deliveries[delivery].rejection, "REPORT_PENDING");
  }
  assert.equal(s.history().length, 1);
  s.unchanged();
});

test("handoff: changed independent Check after durable close freezes the candidate", async (t) => {
  const s = await scenario(t);
  s.hold();
  await s.resume();
  const run = s.f.sources.reports.get(s.taskId);
  run.id++;
  await assert.rejects(s.resume(), /REPORT_CONFLICT/);
  assert.equal(s.view().jobs[s.key].conflict, s.taskId);
  assert.equal(s.books.gate.read()[s.key], undefined);
  s.unchanged();
});

test("handoff: retiring before Unix connect prevents sending and a cached reporter cannot write", async (t) => {
  const session = writerSession(digest("deployment"), () => {});
  const book = partition(t, "reporter", {});
  const db = session.reopen("reporter", book);
  const witness = session.watch("reporter", book.witness);
  const client = github("synthetic-read", "synthetic-write", async () => assert.fail("write"));
  client.write = witness.ordinary(client.write);
  const socket = join(directory(t), "s");
  let sent = 0;
  const server = createServer((peer) => {
    peer.on("data", (data) => { sent += data.length; });
  });
  server.listen(socket);
  await once(server, "listening");
  try {
    const call = manager(socket, Buffer.alloc(32), witness.ordinary(() => {}));
    const queued = call({ operation: "prepare" });
    book.witness.head = () => { throw new Error("OFFLINE"); };
    assert.throws(db.save, /OFFLINE/);
    assert.throws(() => client.write("/check-runs", "POST", {}), /RETIRED/);
    await assert.rejects(queued, /RETIRED/);
  } finally {
    session.close();
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(sent, 0);
});
