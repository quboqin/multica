import test from "node:test";
import assert from "node:assert/strict";
import { withHandoff } from "./handoff-fixture.mjs";
import { TransportUnknown } from "./evidence.mjs";

test("final handoff: final sequential version read cannot miss a restored gate", async (t) => {
  await withHandoff(t, async ({ s, c, states, leases, resume }) => {
    let armed = false;
    let attempted = false;
    const activate = s.supervision.activate;
    const ownerIds = new Set();
    const rollback = [];
    s.supervision.activate = (role, owner) => {
      ownerIds.add(owner);
      const result = activate(role, owner);
      if (role === "intake") armed = true;
      return result;
    };
    s.supervision.abort = (role, owner) => {
      rollback.push({ role, owner });
      states.set(role, { action: "abort", owner });
      return true;
    };
    const version = leases.approvals.version;
    leases.approvals.version = () => {
      if (armed && !attempted) {
        attempted = true;
        c.gate.begin(s.key, s.taskId, s.view().sequence);
        c.gate.complete(s.key, s.taskId);
      }
      return version();
    };
    await assert.rejects(resume(), /VERSION|HANDOFF_SEALED/);
    assert.equal(attempted, true);
    assert.equal(ownerIds.size, 1);
    assert.equal(rollback.length, 6);
    assert.ok(rollback.every((row) => ownerIds.has(row.owner)));
    assert.deepEqual([...states.values()].map((row) => row.action), Array(6).fill("abort"));
    assert.equal(s.books.gate.read()[s.key], undefined);
    await assert.rejects(resume(() => assert.fail("cached success")), /RETIRED/);
    s.unchanged();
  });
});

test("final handoff: independent definite conflict supersedes the unknown transport result", async (t) => {
  await withHandoff(t, async ({ s, states, invoke, resume }) => {
    const transport = new TransportUnknown();
    await assert.rejects(resume(async () => { await invoke(); throw transport; }, {
      ...s.f, github: {
        get: async (path) => {
          const value = await s.f.github.get(path);
          return path.startsWith("/check-runs/") ? { ...value, id: value.id + 1 } : value;
        },
      },
    }), (error) => {
      assert.equal(error.message, "REPORT_CONFLICT");
      assert.equal(error.cause, transport);
      return true;
    });
    assert.equal(s.books.gate.read()[s.key].conflict, true);
    assert.deepEqual([...states.values()].map((row) => row.action), Array(6).fill("abort"));
    s.unchanged();
  });
});

test("final handoff: all actual holders reject writes until commit and resume them afterwards", async (t) => {
  await withHandoff(t, async ({ s, h, c, states, leases, resume }) => {
    const activate = s.supervision.activate;
    let checked = false;
    s.supervision.activate = (role, owner) => {
      if (role === "intake") {
        checked = true;
        for (const write of [
          () => leases.gate.begin(s.key, s.taskId, s.view().sequence),
          () => leases.gate.complete(s.key, s.taskId),
          () => leases.gate.freeze(s.key, s.taskId),
          () => leases.gate.registerRetry("unused", s.taskId, s.f.config.deployment),
          () => leases.approvals.record(undefined),
          () => leases.approvals.settle(undefined),
          () => leases.channel.capture(undefined),
        ]) assert.throws(write, /HANDOFF_SEALED/);
        assert.equal(c.highWater(), 2);
        assert.equal(c.gate.status(s.key), null);
        assert.equal(leases.approvals.lookup(s.id).rejected, "REPORT_PENDING");
        assert.equal(h.withdrawals.check(s.history()[0].lease), false);
      }
      return activate(role, owner);
    };
    const result = await resume();
    assert.equal(checked, true);
    c.gate.begin(s.key, s.taskId, s.view().sequence);
    c.gate.complete(s.key, s.taskId);
    const fresh = s.retry();
    const { digest } = await import("./policy.mjs");
    assert.equal(h.intake.capture(fresh, digest(fresh), s.f.config.deployment).record.sequence, 3);
    assert.equal(leases.approvals.lookup(fresh.delivery).reportPending, false);
    assert.deepEqual(await resume(() => assert.fail("repeated dispatch")), result);
    assert.deepEqual([...states.values()].map((row) => row.action), Array(6).fill("activate"));
    s.unchanged();
  });
});

test("final handoff: temporary independent missing evidence preserves the transport unknown outcome", async (t) => {
  await withHandoff(t, async ({ s, states, invoke, resume }) => {
    const transport = new TransportUnknown();
    await assert.rejects(resume(async () => { await invoke(); throw transport; }, {
      ...s.f, github: { get: async () => { throw new Error("NO_READER"); } },
    }), (error) => error === transport);
    assert.equal(s.books.gate.read()[s.key], undefined);
    assert.deepEqual([...states.values()].map((row) => row.action), Array(6).fill("abort"));
    s.unchanged();
  });
});

test("final handoff: an unknown release acknowledgement never returns or caches success", async (t) => {
  await withHandoff(t, async ({ s, states, leases, resume }) => {
    const seal = leases.approvals.seal;
    const transport = new TransportUnknown();
    leases.approvals.seal = (expected) => {
      const unseal = seal(expected);
      return () => { unseal(); throw transport; };
    };
    await assert.rejects(resume(), (error) => error === transport);
    assert.deepEqual([...states.values()].map((row) => row.action), Array(6).fill("abort"));
    await assert.rejects(resume(() => assert.fail("cached success")), /RETIRED/);
    assert.equal(s.books.gate.read()[s.key], undefined);
    s.unchanged();
  });
});

test("final handoff: a holder cannot seal while its existing write is in progress", async (t) => {
  await withHandoff(t, async ({ s, leases, resume }) => {
    await resume();
    const gate = leases.gate;
    const expected = gate.version();
    const witness = s.books.gate.witness;
    const head = witness.head;
    let attempted = false;
    witness.head = (...args) => {
      if (!attempted) {
        attempted = true;
        assert.throws(() => gate.seal(expected), /HANDOFF_SEALED/);
      }
      return head(...args);
    };
    try { gate.begin(s.key, s.taskId, s.view().sequence); }
    finally { witness.head = head; }
    assert.equal(attempted, true);
    assert.equal(gate.status(s.key).task, s.taskId);
    gate.complete(s.key, s.taskId);
    s.unchanged();
  });
});
