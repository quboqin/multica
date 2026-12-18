import test from "node:test";
import assert from "node:assert/strict";
import { scenario } from "./succession-fixture.mjs";
import { deliveryOwner, reopenDelivery } from "./evidence.mjs";
import { writerSession } from "./journal.mjs";
import { control } from "./runtime.mjs";

async function withHandoff(t, check) {
  const s = await scenario(t);
  s.hold();
  s.close();
  const states = new Map();
  for (const action of ["freeze", "activate", "abort"]) {
    s.supervision[action] = (role, owner) => {
      states.set(role, { action, owner });
      return true;
    };
  }
  const h = reopenDelivery(s.options);
  const session = writerSession(s.f.config.deployment, () => {});
  const c = { ...s.c, ...h.controller(session.watch("controller", s.c.witness)) };
  Object.assign(s.f.sources, { channel: h.signer.channel, approvals: h.signer.approvals });
  s.f.sources.reports.status = h.signer.status;
  s.f.sources.proposal = () => Object.values(s.view().jobs)[0];
  const invoke = () => control("resume", [s.taskId, s.checkId], c, s.f, s.f.manager);
  const resume = (call = invoke, services = s.f) => h.resume({
    taskId: s.taskId, checkId: s.checkId, services, invoke: call,
  });
  try { await check({ s, h, c, states, invoke, resume }); }
  finally { h.close(); session.close(); }
}

test("handoff control: controller cannot directly activate or abort six endpoints", async (t) => {
  await withHandoff(t, async ({ c, states }) => {
    assert.equal(c.witness.recovery.finish, undefined);
    assert.equal(c.witness.recovery.abort, undefined);
    assert.deepEqual([...states.values()].map((s) => s.action), Array(6).fill("freeze"));
  });
});

test("handoff control: duplicate normal resume preserves all active endpoints", async (t) => {
  await withHandoff(t, async ({ s, h, c, states, invoke, resume }) => {
    const result = await resume();
    assert.deepEqual([...states.values()].map((s) => s.action), Array(6).fill("activate"));
    const before = s.reads().length;
    assert.deepEqual(await invoke(), result);
    assert.deepEqual(await resume(() => assert.fail("second dispatch")), result);
    assert.equal(s.reads().length, before);
    assert.equal(c.highWater(), 2);
    assert.equal(h.signer.channel.highWater(), 2);
    await assert.rejects(h.resume({ taskId: s.taskId, checkId: s.checkId + 1 }), /RETIRED/);
    assert.deepEqual([...states.values()].map((s) => s.action), Array(6).fill("activate"));
    s.unchanged();
  });
});

test("handoff control: a claimed success without settlement and closure cannot activate", async (t) => {
  await withHandoff(t, async ({ s, states, resume }) => {
    await assert.rejects(resume(() => ({ reconciled: true, taskId: s.taskId, checkId: s.checkId })), /GAP/);
    assert.deepEqual([...states.values()].map((s) => s.action), Array(6).fill("abort"));
    assert.equal(s.books.gate.read()[s.key].task, s.taskId);
    assert.equal(s.books.channel.read().length, 1);
    s.unchanged();
  });
});

test("handoff control: missing independent Check evidence cannot activate a completed controller", async (t) => {
  await withHandoff(t, async ({ s, states, resume }) => {
    await assert.rejects(resume(undefined, { ...s.f, github: {
      get: async () => { throw new Error("NO_READER"); }, write: () => assert.fail("write"),
    } }), /NO_READER/);
    assert.deepEqual([...states.values()].map((s) => s.action), Array(6).fill("abort"));
    assert.equal(s.books.gate.read()[s.key], undefined);
    assert.equal(s.books.approvals.read()[s.id].rejected, "REPORT_PENDING");
    s.unchanged();
  });
});

test("handoff control: independent wrong Check freezes the candidate before activation", async (t) => {
  await withHandoff(t, async ({ s, states, resume }) => {
    await assert.rejects(resume(undefined, { ...s.f, github: {
      get: async (path) => {
        const value = await s.f.github.get(path);
        return path.startsWith("/check-runs/") ? { ...value, id: value.id + 1 } : value;
      },
    } }), /REPORT_CONFLICT/);
    assert.deepEqual([...states.values()].map((s) => s.action), Array(6).fill("abort"));
    assert.equal(s.books.gate.read()[s.key].conflict, true);
    s.unchanged();
  });
});

test("handoff control: concurrent duplicates leave the owning reconciliation running", async (t) => {
  await withHandoff(t, async ({ s, states, invoke, resume }) => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const operation = resume(async () => {
      const result = await invoke();
      entered.resolve();
      await release.promise;
      return result;
    });
    await entered.promise;
    try {
      await assert.rejects(invoke(), /IN_FLIGHT/);
      await assert.rejects(resume(() => assert.fail("duplicate dispatch")), /IN_FLIGHT/);
      assert.deepEqual([...states.values()].map((s) => s.action), Array(6).fill("freeze"));
    } finally { release.resolve(); }
    await operation;
    assert.deepEqual([...states.values()].map((s) => s.action), Array(6).fill("activate"));
    assert.equal(s.history().length, 1);
    s.unchanged();
  });
});

test("handoff control: a lost controller response is independently reconciled once", async (t) => {
  await withHandoff(t, async ({ s, states, invoke, resume }) => {
    const result = await resume(async () => { await invoke(); throw new Error("LOST_RESPONSE"); });
    assert.deepEqual(result, { reconciled: true, taskId: s.taskId, checkId: s.checkId });
    const before = s.reads().length;
    assert.deepEqual(await resume(() => assert.fail("duplicate dispatch")), result);
    assert.equal(s.reads().length, before);
    assert.deepEqual([...states.values()].map((s) => s.action), Array(6).fill("activate"));
    s.unchanged();
  });
});

test("handoff control: partial activation failure withdraws only its own six changes", async (t) => {
  await withHandoff(t, async ({ s, states, resume }) => {
    const ids = new Set([...states.values()].map((s) => s.owner));
    const activated = [];
    const aborted = [];
    s.supervision.activate = (role, owner) => {
      assert.ok(ids.has(owner));
      activated.push(role);
      if (role === "reporter") return false;
      states.set(role, { action: "activate", owner });
      return true;
    };
    s.supervision.abort = (role, owner) => {
      assert.ok(ids.has(owner));
      aborted.push(role);
      states.set(role, { action: "abort", owner });
      return true;
    };
    await assert.rejects(resume(), /IN_FLIGHT/);
    assert.equal(ids.size, 1);
    assert.match([...ids][0], /^[a-f0-9]{64}$/);
    assert.equal(activated.length, 5);
    assert.equal(aborted.length, 6);
    assert.deepEqual([...states.values()].map((s) => s.action), Array(6).fill("abort"));
    const before = [...states.values()];
    await assert.rejects(resume(), /RETIRED/);
    assert.deepEqual([...states.values()], before);
    assert.equal(s.books.gate.read()[s.key], undefined);
    assert.equal(s.books.approvals.read()[s.id].rejected, "REPORT_PENDING");
    s.unchanged();
  });
});

test("handoff control: channel receives only lookup and record while capture remains usable", async (t) => {
  const s = await scenario(t);
  s.hold();
  s.close();
  const options = s.options;
  const owners = options.owners;
  const open = owners.channel.open;
  let grants;
  owners.channel.open = (dependencies) => { grants = dependencies.approvals; return open(dependencies); };
  const h = reopenDelivery({ ...options, owners });
  try {
    assert.deepEqual(Object.keys(grants).sort(), ["lookup", "record"]);
    assert.equal(grants.all, undefined);
    assert.equal(grants.check, undefined);
    assert.equal(grants.settle, undefined);
    assert.equal(h.intake.capture(s.early, s.pending[0].fingerprint, s.f.config.deployment).record.sequence, 2);
  } finally { h.close(); }
});

test("handoff control: channel holder rejects an overbroad authorization endpoint before opening its book", async (t) => {
  const s = await scenario(t);
  s.close();
  const before = s.books.channel.read();
  const owner = deliveryOwner("channel", { config: s.f.config, keys: s.f.keys, now: s.now,
    book: s.books.channel, archive: s.archive, seal: s.options.seal, alert() {} });
  try {
    assert.throws(() => owner.open({ approvals: {
      lookup() {}, record() {}, all() {}, check() {}, settle() {},
    } }));
    assert.deepEqual(s.books.channel.read(), before);
  } finally { owner.close(); }
});
