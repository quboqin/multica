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
import { journal } from "./journal.mjs";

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
  const driver = {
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
      return { binding, state: "finished", started_at: lease.issued_at, finished_at: utc(f.now()),
        observation: { execution: "started", exit_code: 0, signal: null }, timed_out: false,
        cases: commands.install.cases, evidence_digest: digest(binding) };
    },
    async fenceAndDestroy(binding, resources) {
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
  await assert.rejects(s.open(false), /RECOVERY/);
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
  const capabilities = { directory, witness: memoryWitness(), valid: () => true, webhook: f.keys.webhook,
    read: async () => envelope,
    capture: async ({ delivery, event }, digest, deployment) => {
      const record = { sequence, deployment, delivery, event, digest };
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
