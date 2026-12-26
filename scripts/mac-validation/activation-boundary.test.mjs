import test from "node:test";
import assert from "node:assert/strict";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { withHandoff } from "./handoff-fixture.mjs";
import { scenario, partition } from "./succession-fixture.mjs";
import { deliveryOwner, reopenDelivery } from "./evidence.mjs";

test("activation boundary: a slow controller audit cannot be replaced with a fast supervisor audit", async (t) => {
  await withHandoff(t, async ({ s, states, resume }) => {
    let audits = 0;
    s.f.onSnapshot = (record) => {
      if (record.purpose === "audit" && ++audits <= 2) s.f.advance(16_000);
    };
    await assert.rejects(resume(), /CHECKPOINT_EXPIRED/);
    assert.equal(audits, 2);
    assert.deepEqual([...states.values()].map((row) => row.action), Array(6).fill("abort"));
    s.unchanged();
  }, { closed: true });
});

test("activation boundary: reopening the gate during activation prevents intake activation", async (t) => {
  await withHandoff(t, async ({ s, c, states, resume }) => {
    const activated = [];
    const activate = s.supervision.activate;
    s.supervision.activate = (role, owner) => {
      activated.push(role);
      if (role === "controller") c.gate.begin(s.key, s.taskId, s.view().sequence);
      return activate(role, owner);
    };
    await assert.rejects(resume(), /VERSION|GATE|DELIVERY_GAP|HANDOFF_SEALED/);
    assert.ok(!activated.includes("intake"));
    assert.deepEqual([...states.values()].map((row) => row.action), Array(6).fill("abort"));
    assert.equal(s.books.gate.read()[s.key], undefined);
    s.unchanged();
  });
});

test("activation boundary: even restoring a closed gate cannot restore the verified journal version", async (t) => {
  await withHandoff(t, async ({ s, c, resume }) => {
    const activated = [];
    const activate = s.supervision.activate;
    s.supervision.activate = (role, owner) => {
      activated.push(role);
      if (role === "controller") {
        c.gate.begin(s.key, s.taskId, s.view().sequence);
        c.gate.complete(s.key, s.taskId);
      }
      return activate(role, owner);
    };
    await assert.rejects(resume(), /VERSION|HANDOFF_SEALED/);
    assert.ok(!activated.includes("intake"));
    assert.equal(s.books.gate.read()[s.key], undefined);
    s.unchanged();
  });
});

test("activation boundary: restoring the gate during the independent Check read invalidates its version", async (t) => {
  await withHandoff(t, async ({ s, c, states, resume }) => {
    let changed = false;
    await assert.rejects(resume(undefined, { ...s.f, github: {
      get: async (path) => {
        if (!changed && path.startsWith("/check-runs/")) {
          changed = true;
          c.gate.begin(s.key, s.taskId, s.view().sequence);
          c.gate.complete(s.key, s.taskId);
        }
        return s.f.github.get(path);
      },
    } }), /VERSION/);
    assert.equal(changed, true);
    assert.equal(s.books.gate.read()[s.key], undefined);
    assert.deepEqual([...states.values()].map((row) => row.action), Array(6).fill("abort"));
    s.unchanged();
  });
});

for (const message of ["REVOKED", "LOST_RESPONSE"]) {
  test("activation boundary: an explicit " + message + " rejection cannot authorize activation", async (t) => {
    await withHandoff(t, async ({ s, states, invoke, resume }) => {
      const refusal = new Error(message);
      await assert.rejects(resume(async () => { await invoke(); throw refusal; }), (error) => error === refusal);
      assert.deepEqual([...states.values()].map((row) => row.action), Array(6).fill("abort"));
      assert.equal(s.reads().length, 1);
      s.unchanged();
    });
  });
}

for (const mode of ["refused", "rejected"]) {
test("activation boundary: " + mode + " freeze with shared holders preserves active locks and endpoints", async (t) => {
  await withHandoff(t, async ({ s, h, c, states, resume, owners, options }) => {
    const result = await resume();
    const before = [...states.values()];
    let rollbacks = 0;
    const supervision = { freeze: () => { if (mode === "rejected") throw new Error("REVOKED"); return false; }, activate: () => assert.fail("activate"),
      abort: () => { rollbacks++; return false; } };
    assert.throws(() => reopenDelivery({ ...options, owners, supervision }), /IN_FLIGHT|HANDOFF_UNCERTAIN|REVOKED/);
    assert.equal(rollbacks, 0);
    assert.equal(c.highWater(), 2);
    assert.equal(h.signer.channel.highWater(), 2);
    for (const [name, book] of Object.entries(s.books))
      assert.ok(lstatSync(join(book.directory, name + ".json.lock")).isFile());
    assert.deepEqual([...states.values()], before);
    assert.deepEqual(await resume(() => assert.fail("dispatch")), result);
    s.unchanged();
  });
});
}

test("activation boundary: partial open closes its new gate and preserves shared approval and channel holders", async (t) => {
  await withHandoff(t, async ({ s, c, h, resume, owners, options }) => {
    await resume();
    const fresh = partition(t, "gate", {});
    const replacement = deliveryOwner("gate", { config: s.f.config, keys: s.f.keys, now: s.now,
      book: fresh, alert() {} });
    const supervision = { freeze: () => true, activate: () => assert.fail("activate"), abort: () => true };
    assert.throws(() => reopenDelivery({ ...options, owners: { ...owners, gate: replacement }, supervision }), /LOCKED/);
    assert.equal(lstatSync(join(fresh.directory, "gate.json.lock"), { throwIfNoEntry: false }), undefined);
    assert.equal(c.highWater(), 2);
    assert.equal(h.signer.channel.highWater(), 2);
    for (const [name, book] of Object.entries(s.books))
      assert.ok(lstatSync(join(book.directory, name + ".json.lock")).isFile());
    s.unchanged();
  });
});

for (const shape of ["hidden", "symbol", "inherited", "accessor", "null method", "string method"]) {
  test("activation boundary: reject " + shape + " channel capability before taking the lock", async (t) => {
    const s = await scenario(t);
    s.close();
    const capabilities = { lookup() {}, record() {} };
    let getterCalls = 0;
    if (shape === "hidden") Object.defineProperty(capabilities, "all", { value() {} });
    if (shape === "symbol") capabilities[Symbol("settle")] = () => {};
    if (shape === "inherited") Object.setPrototypeOf(capabilities, { all() {} });
    if (shape === "accessor") Object.defineProperty(capabilities, "lookup", { get() { getterCalls++; return () => {}; } });
    if (shape === "null method") capabilities.record = null;
    if (shape === "string method") capabilities.lookup = "endpoint";
    const before = s.books.channel.read();
    const owner = deliveryOwner("channel", { config: s.f.config, keys: s.f.keys, now: s.now,
      book: s.books.channel, archive: s.archive, seal: s.options.seal, alert() {} });
    try {
      assert.throws(() => owner.open({ approvals: capabilities }, s.f.config.deployment));
      assert.equal(getterCalls, 0);
      assert.equal(lstatSync(join(s.books.channel.directory, "channel.json.lock"), { throwIfNoEntry: false }), undefined);
      assert.deepEqual(s.books.channel.read(), before);
    } finally { assert.equal(owner.close, undefined); }
  });
}

test("activation boundary: valid null-prototype capabilities are copied before channel capture", async (t) => {
  const s = await scenario(t);
  s.close();
  let lookups = 0;
  let records = 0;
  const capabilities = Object.assign(Object.create(null), {
    lookup() { lookups++; return null; }, record() { records++; },
  });
  const owner = deliveryOwner("channel", { config: s.f.config, keys: s.f.keys, now: s.now,
    book: s.books.channel, archive: s.archive, seal: s.options.seal, alert() {} });
  const lease = owner.open({ approvals: capabilities }, s.f.config.deployment);
  try {
    capabilities.lookup = () => assert.fail("retained object");
    capabilities.record = () => assert.fail("retained object");
    assert.equal(lease.capture(s.early, s.pending[0].fingerprint, s.f.config.deployment).record.sequence, 2);
    assert.equal(lookups, 1);
    assert.equal(records, 1);
    assert.equal(lease.highWater(), 2);
    assert.equal(owner.close, undefined);
  } finally { lease.close(); }
});
