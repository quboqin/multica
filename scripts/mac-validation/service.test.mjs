import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createConnection } from "node:net";
import { mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { run } from "./runtime.mjs";
import { emptySlot, listen, openManager } from "./service.mjs";
import { exchange, manager, resultOf, slotStatus } from "./manager.mjs";
import { commands, digest, limits, sign, utc } from "./policy.mjs";
import { fixture, memoryWitness } from "./fixture.mjs";
import { journal, writerSession } from "./journal.mjs";

async function scenario(t, enabled = true) {
  const f = fixture(["scripts/install.sh"]);
  const job = await f.submit();
  await f.step();
  const { lease, plan } = job.history.install[0];
  const batch = Buffer.from("abc");
  const files = [{ mode: "100644", size: 3, path: "sample", hash: "a".repeat(40) }];
  lease.input_digest = digest([lease.tree, files, digest(batch)]);
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "vm-"));
  const key = randomBytes(32);
  const witness = memoryWitness();
  const stops = new Map();
  const driver = {
    fault: (key) => stops.get(key), arm: async () => true, emergencyStop: () => {}, disarm: async () => true,
    auditInventory: async () => [], revoked: () => false,
    starts: 0, destroys: 0, available: async () => true, inventory: async () => [],
    async clone(binding) {
      return { binding, isolation: f.isolation, resources: {
        guest: digest([binding, 1]), layer: digest([binding, 2]), media: digest([binding, 3]),
      } };
    },
    async start(binding, input, source) {
      assert.deepEqual(Object.keys(input).sort(), ["command_id", "task_id"]);
      assert.deepEqual(source.batch, batch);
      this.starts++;
      return { binding, observation: { execution: "started", exit_code: null, signal: null } };
    },
    async observe(binding) {
      return { binding, state: "finished", started_at: lease.issued_at, finished_at: utc(f.now()), collected_at: utc(f.now()),
        observation: { execution: "started", exit_code: 0, signal: null }, timed_out: false,
        cases: commands.install.cases, evidence_digest: digest(binding) };
    },
    async fenceAndDestroy(binding, resources) {
      stops.set(binding, { binding, at: f.now(), cause: "WITHDRAWN" });
      this.destroys++;
      return { binding, removed: resources, fenced: true, group_stopped: true, powered_off: true,
        unregistered: true, layer_removed: true, media_removed: true };
    },
  };
  const options = { directory, witness, driver: enabled ? driver : undefined, now: f.now, guard: f.guard };
  const image = f.config.image_digest;
  const socket = join(directory, "s");
  const s = { f, driver, directory, options, lease, plan, socket, key, image, source: { files, batch },
    open: async (initialize) => {
      s.engine = await openManager({ ...options, initialize });
      s.server = await listen({ socket, key, image, engine: s.engine, now: f.now });
    },
    close: async () => {
      if (s.server?.listening) await new Promise((resolve) => s.server.close(resolve));
      s.engine?.close();
      s.engine = undefined;
    },
    call: (op, token = lease) => exchange(manager(socket, key), op, token, op === "execute" ? s.source : undefined),
  };
  t.after(async () => { await s.close(); rmSync(directory, { recursive: true, force: true }); });
  await s.open(true);
  return s;
}

test("authenticated short socket, one durable slot, single start and inventory-backed receipt", async (t) => {
  const s = await scenario(t);
  assert.equal((await slotStatus(manager(s.socket, s.key), s.image)).active, null);
  await assert.rejects(s.call("execute"));
  assert.equal((await s.call("prepare")).state, "ready");
  assert.equal((await slotStatus(manager(s.socket, s.key), s.image)).active, digest(s.lease));
  await assert.rejects(s.call("prepare", { ...s.lease, task_id: digest("other") }));
  assert.equal((await s.call("execute")).state, "running");
  await assert.rejects(s.call("execute"));
  s.f.advance(1000);
  const reply = await s.call("poll");
  assert.equal(resultOf(s.plan, s.lease, reply, s.f.now()).reason, "PASS");
  await s.call("destroy");
  await s.call("destroy");
  await assert.rejects(s.call("execute"));
  assert.equal(s.driver.starts, 1);
  assert.equal(s.driver.destroys, 1);
});

test("missing driver is unavailable, destroy before allocation tombstones the lease", async (t) => {
  const s = await scenario(t, false);
  const response = await s.call("prepare");
  assert.equal(response.state, "unavailable");
  assert.equal(response.allocated, false);
  assert.equal((await s.call("destroy")).observation.execution, "not_started");
  await s.close();
  await s.open(false);
  await assert.rejects(s.call("prepare"));
  await assert.rejects(s.call("execute"));
  assert.equal(s.driver.starts, 0);
});

test("late prepare is refused before allocation even with a valid six-hour lease", async (t) => {
  const s = await scenario(t);
  s.f.advance(limits.heartbeat);
  await assert.rejects(s.call("prepare"));
  assert.equal(s.engine.state.active, null);
  assert.equal(s.driver.destroys, 0);
});

test("partial allocation never returns unavailable or ready on failed isolation", async (t) => {
  const s = await scenario(t);
  s.f.isolation.network_devices = 1;
  await assert.rejects(s.call("prepare"));
  assert.equal(s.driver.destroys, 1);
  assert.equal(s.driver.starts, 0);
  await assert.rejects(s.call("execute"));
});

test("restart between start and acknowledgment reaps once and rejects late execute", async (t) => {
  const s = await scenario(t);
  await s.call("prepare");
  s.driver.start = async () => { s.driver.starts++; throw new Error("lost ack"); };
  await assert.rejects(s.call("execute"));
  await s.close();
  await s.open(false);
  assert.equal(s.driver.destroys, 1);
  await assert.rejects(s.call("execute"));
  assert.equal((await s.call("destroy")).observation.execution, "unknown");
  assert.equal(s.driver.starts, 1);
});

test("manager deadline works without controller polling and cannot accept late success", async (t) => {
  const s = await scenario(t);
  await s.call("prepare");
  await s.call("execute");
  s.f.advance(limits.heartbeat);
  await s.engine.watchdog();
  await assert.rejects(s.call("poll"));
  assert.equal(s.driver.destroys, 1);
  assert.equal(s.engine.state.tasks[s.lease.task_id].reason, "MISSING");
});

test("residue after cancellation freezes the only slot through restart", async (t) => {
  const s = await scenario(t);
  await s.call("prepare");
  await s.call("execute");
  s.driver.inventory = async () => [digest("leftover")];
  await assert.rejects(s.call("destroy"));
  assert.equal(s.engine.state.quarantine, true);
  await s.close();
  await s.open(false);
  assert.equal((await s.call("read")).state, "quarantined");
  await assert.rejects(s.call("prepare", { ...s.lease, task_id: digest("next") }));
});

test("incomplete, oversized, tampered and repeated frames cannot allocate a guest", async (t) => {
  const s = await scenario(t);
  const nonce = digest("challenge");
  function frame(bytes, key = s.key) {
    const body = JSON.stringify({ message: { schema: 1, operation: "prepare", nonce, ...s.lease }, bytes });
    return JSON.stringify({ body, mac: sign(key, "request\n" + body) }) + "\n";
  }
  async function raw(data, split = false) {
    const client = createConnection(s.socket);
    await once(client, "connect");
    let reply = "";
    client.on("data", (chunk) => { reply += chunk; });
    const closed = once(client, "close");
    if (split) client.write(data.slice(0, 9));
    client.end(split ? data.slice(9) : data);
    await closed;
    return reply;
  }
  for (const invalid of ["{", frame(3) + "a", frame(2 ** 30), frame(0, randomBytes(32)), frame(0) + "x"]) {
    assert.equal(await raw(invalid), "");
  }
  assert.equal(s.engine.state.active, null);
  assert.ok(await raw(frame(0), true));
  await s.call("destroy");
  assert.equal(await raw(frame(0)), "");
  assert.throws(() => manager("/" + "长".repeat(35), s.key), /MANAGER/);
});

test("exclusive writer, mismatched copy and rollback are rejected by the independent head", (t) => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "journal-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const witness = memoryWitness();
  const j = journal(directory, "manager", witness, emptySlot());
  const file = join(directory, "manager.json");
  const before = readFileSync(file);
  assert.throws(() => journal(directory, "manager", witness), /EEXIST/);
  j.state.quarantine = true;
  j.save();
  j.close();
  writeFileSync(file, before);
  assert.throws(() => journal(directory, "manager", witness), /ROLLBACK/);
});

test("an exit observed before failed cleanup remains available without issuing success", async (t) => {
  const s = await scenario(t);
  await s.call("prepare");
  await s.call("execute");
  const observe = s.driver.observe;
  s.driver.observe = async (binding) => {
    const sample = await observe(binding);
    sample.observation.exit_code = 7;
    return sample;
  };
  s.driver.inventory = async () => [digest("layer")];
  s.f.advance(1000);
  const reply = await s.call("poll");
  assert.equal(reply.state, "quarantined");
  assert.equal(reply.receipt.exit_code, 7);
  assert.equal(reply.receipt.reason, "TEST");
  assert.throws(() => resultOf(s.plan, s.lease, reply, s.f.now()), /CLEANUP/);
  assert.equal((await s.call("destroy")).observation.exit_code, 7);
  assert.equal((await slotStatus(manager(s.socket, s.key), s.image)).quarantine, true);
});

test("intake acknowledges only persisted signed contiguous headers, including a restart and duplicate", async (t) => {
  const f = fixture();
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "hook-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let envelope = f.envelope();
  let sequence = 1;
  const capabilities = { directory, witness: writerSession(f.config.deployment, () => {}).watch("intake", memoryWitness()), valid: () => true, webhook: f.keys.webhook,
    read: async () => envelope, header: () => { throw new Error("DELIVERY"); },
    capture: async ({ delivery, event }, digest, deployment) => {
      const record = { sequence, deployment, delivery, event, digest, captured_at: utc(f.now()), semantics: digest };
      return { record, signature: f.seal("channel", "delivery", record) };
    } };
  const send = (action) => run("intake", action, [], { ...f, capabilities });
  await send("init");
  assert.deepEqual(await send("accept"), { accepted: true, sequence: 1 });
  assert.deepEqual(await send("accept"), { accepted: true, sequence: 1 });
  assert.ok(!readFileSync(join(directory, "intake.json"), "utf8").includes(envelope.body));
  envelope = f.envelope();
  sequence = 3;
  await assert.rejects(send("accept"), /DELIVERY/);
  sequence = 2;
  assert.deepEqual(await send("accept"), { accepted: true, sequence: 2 });
  capabilities.valid = () => false;
  await assert.rejects(send("accept"), /REVOKED/);
});

test("manager rechecks the authorized lease before start and revokes independently", async (t) => {
  const s = await scenario(t);
  await s.close();
  let authorized = true;
  s.options.guard = (token) => {
    assert.equal(token.task_id, s.lease.task_id);
    if (!authorized) throw new Error("REVOKED");
  };
  await s.open(false);
  await s.call("prepare");
  authorized = false;
  await assert.rejects(s.call("execute"));
  await s.engine.watchdog();
  assert.equal(s.driver.starts, 0);
  assert.equal(s.driver.destroys, 1);
  assert.equal(s.engine.state.active, null);
});

test("terminal read preserves the measured failure after losing a poll response, across RPC and cleanup limits", async (t) => {
  for (const delay of [100, 40_000, 120_001]) {
    const s = await scenario(t);
    const observe = s.driver.observe;
    s.driver.observe = async (binding) => {
      const sample = await observe(binding);
      sample.observation.exit_code = 7;
      return sample;
    };
    const destroy = s.driver.fenceAndDestroy.bind(s.driver);
    s.driver.fenceAndDestroy = (...args) => { s.f.advance(delay); return destroy(...args); };
    await s.call("prepare");
    await s.call("execute");
    s.f.advance(1000);
    await s.call("poll"); // Deliberately discard the reply.
    await s.close();
    await s.open(false);
    const read = await s.call("read");
    assert.equal(read.first_reason, "TEST");
    assert.equal(read.observation.exit_code, 7);
    assert.equal(read.state, delay > limits.destroy ? "quarantined" : "destroyed");
    assert.equal(read.receipt.evidence_digest, digest(digest(s.lease)));
    assert.equal((await s.call("read")).receipt.finished_at, read.receipt.finished_at);
    await assert.rejects(s.call("read", { ...s.lease, generation: 2 }));
    await assert.rejects(s.call("execute"));
    assert.equal(s.driver.starts, 1);
    assert.equal(s.driver.destroys, 1);
    const entry = Object.values(s.f.state.jobs)[0].history.install[0];
    entry.recover = true;
    s.f.manager = manager(s.socket, s.key);
    await s.f.step();
    assert.equal(entry.result.exit_code, 7);
    assert.equal(entry.result.first_reason, "TEST");
    assert.equal(entry.result.reason, delay > limits.destroy ? "CLEANUP" : "TEST");
    assert.equal(s.f.state.quarantine, delay > limits.destroy);
  }
});

test("withdrawal reaches manager before controller, known wait survives independent inventory rejection", async (t) => {
  const s = await scenario(t);
  await s.call("prepare");
  await s.call("execute");
  const { approvals, channel } = s.f.sources;
  const cancel = s.f.envelope("control", { action: "cancel", sha: s.lease.tested_sha, subject: s.lease.task_id });
  channel.capture(cancel, digest(cancel), s.f.config.deployment);
  s.driver.revoked = approvals.check;
  const destroy = s.driver.fenceAndDestroy.bind(s.driver);
  s.driver.fenceAndDestroy = async (...args) => ({ ...await destroy(...args),
    observation: { execution: "started", signal: 9, exit_code: null } });
  s.driver.auditInventory = async () => [digest("residue")];
  await assert.rejects(s.engine.watchdog(), /QUARANTINE/);
  const row = await s.call("read");
  assert.equal(row.observation.signal, 9);
  assert.equal(row.first_reason, "CANCELLED");
  assert.equal(row.state, "quarantined");
  const entry = Object.values(s.f.state.jobs)[0].history.install[0];
  s.f.manager = manager(s.socket, s.key);
  entry.recover = true;
  await s.f.step();
  assert.equal(entry.result.first_reason, "CANCELLED");
  assert.equal(entry.result.reason, "CLEANUP");
  assert.equal(entry.result.exit_code, null);
  assert.equal(entry.result.signal, 9);
  assert.equal(s.driver.starts, 1);
});

test("witness outage triggers independent stop rather than just closing the listener", async (t) => {
  const s = await scenario(t);
  await s.call("prepare");
  await s.call("execute");
  const stopped = [];
  const witnessHead = s.options.witness.head;
  const faults = new Map();
  s.driver.emergencyStop = (key, cause) => { stopped.push(key); faults.set(key, { binding: key, cause, at: s.f.now() }); };
  s.driver.fault = (key) => faults.get(key);
  s.options.witness.head = () => { throw new Error("unreachable"); };
  await assert.rejects(s.engine.watchdog());
  assert.deepEqual(stopped, [digest(s.lease)]);
  assert.equal(s.engine.state.quarantine, true);
  await assert.rejects(s.call("execute"));
  s.options.witness.head = witnessHead;
  await s.close();
  await s.open(false);
  assert.equal((await s.call("read")).first_reason, "WITNESS");
  assert.equal(s.driver.starts, 1);
});

test("an unavailable reply retires that binding across reopen, a fresh lease may still claim", async (t) => {
  const s = await scenario(t);
  s.driver.available = async () => false;
  assert.equal((await s.call("prepare")).state, "unavailable");
  await s.close();
  s.driver.available = async () => true;
  await s.open(false);
  await assert.rejects(s.call("prepare"));
  const fresh = { ...s.lease, lease_digest: digest("new-attempt") };
  assert.equal((await s.call("prepare", fresh)).state, "ready");
  await assert.rejects(s.call("destroy", s.lease));
  assert.equal((await s.call("destroy", fresh)).observation.execution, "not_started");
  assert.equal(s.driver.starts, 0);
});

test("intake recovers missing capture acknowledgement after expiry without renewing approval", async (t) => {
  const f = fixture();
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "capture-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const channel = f.sources.channel;
  let envelope = f.envelope("control", { action: "cancel", subject: digest("task") });
  const capabilities = { directory, witness: writerSession(f.config.deployment, () => {}).watch("intake", memoryWitness()), valid: () => true, webhook: f.keys.webhook,
    read: () => envelope, header: channel.header, capture: channel.capture };
  const send = (action) => run("intake", action, [], { ...f, capabilities });
  await send("init");
  channel.capture(envelope, digest(envelope), f.config.deployment);
  f.advance(61_000);
  const first = f.sources.approvals.all()[0];
  envelope = f.envelope();
  assert.deepEqual(await send("accept"), { accepted: true, sequence: 2 });
  assert.deepEqual(f.sources.approvals.all(), [first]);
  const persisted = readFileSync(join(directory, "intake.json"), "utf8");
  assert.equal(JSON.parse(persisted).state.headers.length, 2);
  assert.ok(!persisted.includes(envelope.body));
});

test("on-time protected sample survives the normal 15 second poll interval, late collection cannot pass", async (t) => {
  for (const delay of [4999, 5001]) {
    const s = await scenario(t);
    await s.call("prepare");
    await s.call("execute");
    const finished = await s.driver.observe(digest(s.lease));
    finished.collected_at = utc(s.f.now() + delay);
    s.driver.observe = async () => finished;
    s.f.advance(15000);
    const response = await s.call("poll");
    assert.equal(response.first_reason, delay < 5000 ? "PASS" : "MISSING");
    assert.equal(response.observation.exit_code, 0);
    assert.equal(s.driver.starts, 1);
  }
});
