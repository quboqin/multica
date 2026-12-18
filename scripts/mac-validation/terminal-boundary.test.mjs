import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { controllerReply, TransportUnknown } from "./evidence.mjs";
import { control } from "./runtime.mjs";
import { withHandoff } from "./handoff-fixture.mjs";
import { digest } from "./policy.mjs";
import { writerSession } from "./journal.mjs";

const binding = (s, states) => ({ deployment: s.f.config.deployment, ownerId: states.get("gate").owner,
  taskId: s.taskId, checkId: s.checkId, candidateKey: s.key, nonce: digest("original invocation") });
const caught = (promise) => promise.then((value) => ({ value }), (error) => ({ error }));
const turn = async () => { await setImmediate(); await setImmediate(); };
function watch(s) {
  const events = [];
  for (const action of ["activate", "abort"]) {
    const fn = s.supervision[action];
    s.supervision[action] = (...args) => { events.push(action); return fn(...args); };
  }
  return events;
}

for (const retired of [false, true]) test(`terminal boundary: only original permit and connection can end, retired=${retired}`, async (t) => {
  await withHandoff(t, async ({ s, h, c, states, resume, controlWitness }) => {
    const entered = Promise.withResolvers(); const release = Promise.withResolvers();
    const events = watch(s);
    const ports = { ...s.f, github: { ...s.f.github, get: async (path) => {
      entered.resolve(); await release.promise; return s.f.github.get(path);
    } } };
    let permit;
    const begin = c.witness.recovery.begin;
    const endpoint = { ...c, witness: { ...c.witness, recovery: { ...c.witness.recovery,
      begin: (...args) => { const admitted = begin(...args); permit = admitted.permit; return admitted; },
    } } };
    const peer = writerSession(s.f.config.deployment, () => {});
    t.after(() => peer.close());
    const other = h.controller(peer.watch("controller", controlWitness)).witness.recovery;
    const original = caught(resume(() => controllerReply(binding(s, states),
      () => control("resume", [s.taskId, s.checkId], endpoint, ports, s.f.manager))));
    await entered.promise;
    const lock = join(c.directory, "controller.json.lock"); const owner = readFileSync(lock, "utf8");
    try {
      assert.throws(() => c.witness.recovery.ended(s.f.config, s.taskId, s.checkId, { status: "completed" }), /BINDING/);
      const result = { status: "completed", release: { status: "confirmed", writer: digest(JSON.parse(owner).id) } };
      const repeat = await controllerReply({ ...binding(s, states), nonce: digest("repeat") },
        () => control("resume", [s.taskId, s.checkId], c, ports, s.f.manager));
      assert.equal(repeat.code, "IN_FLIGHT"); assert.equal(repeat.permit, undefined);
      assert.equal(other.begin(s.f.config, s.taskId, s.checkId, binding(s, states)), "IN_FLIGHT");
      if (retired) {
        assert.throws(() => h.close(), /IN_FLIGHT/);
        assert.throws(() => c.witness.recovery.begin(s.f.config, s.taskId, s.checkId), /RETIRED/);
      }
      assert.throws(() => c.witness.recovery.ended(s.f.config, s.taskId, s.checkId, digest("wrong permit"), result), /BINDING/);
      assert.throws(() => other.ended(s.f.config, s.taskId, s.checkId, permit, result), /BINDING/);
      await turn(); assert.deepEqual(events, []); assert.equal(readFileSync(lock, "utf8"), owner);
    } finally { release.resolve(); await original; }
    if (retired) assert.equal((await original).error.message, "RETIRED");
    else assert.equal((await original).error, undefined);
    assert.throws(() => c.witness.recovery.ended(s.f.config, s.taskId, s.checkId, permit,
      { release: { status: "confirmed", writer: digest(JSON.parse(owner).id) } }), /BINDING/);
  }, { closed: true });
});

for (const refused of [true, false]) test(`terminal boundary: release unknown preserves business, refused=${refused}`, async (t) => {
  await withHandoff(t, async ({ s, c, states, resume }) => {
    const entered = Promise.withResolvers(); const release = Promise.withResolvers();
    const events = watch(s); const refusal = new Error("READER_REFUSED"); const transport = new TransportUnknown();
    let receipt; let original;
    const ended = c.witness.recovery.ended;
    const endpoint = { ...c, witness: { ...c.witness, recovery: { ...c.witness.recovery,
      ended: (...args) => { receipt = args; return ended(...args); },
    } } };
    const services = { ...s.f, github: { ...s.f.github, get: async (path) => {
      entered.resolve(); await release.promise; chmodSync(c.directory, 0o500);
      if (refused) throw refusal;
      return s.f.github.get(path);
    } } };
    let settled = false;
    const operation = caught(resume(async () => {
      original = caught(controllerReply(binding(s, states), () => control("resume", [s.taskId, s.checkId], endpoint, services, s.f.manager)));
      await entered.promise; throw transport;
    })).then((result) => { settled = true; return result; });
    await entered.promise;
    const lock = join(c.directory, "controller.json.lock"); const owner = readFileSync(lock, "utf8");
    release.resolve();
    try {
      const result = await original; await turn();
      t.diagnostic(JSON.stringify({ business: receipt.at(-1).status, release: receipt.at(-1).release.status, supervisorSettled: settled, events: events.length, held: existsSync(lock) }));
      if (refused) { assert.equal(result.error.message, refusal.message); assert.equal(result.error.cause, refusal); }
      else { assert.equal(result.error, undefined); assert.equal(result.value.status, "release_pending"); }
      assert.equal(receipt.at(-1).status, refused ? "rejected" : "completed");
      assert.equal(receipt.at(-1).release.status, "unknown");
      assert.equal(receipt.at(-1).release.writer, digest(JSON.parse(owner).id));
      assert.throws(() => ended(...receipt.slice(0, 4), { release: { status: "confirmed", writer: digest("wrong writer"), locks: receipt.at(-1).release.locks.map((row) => ({ ...row, status: "confirmed" })) } }), /BINDING/);
      assert.deepEqual(events, []); assert.equal(settled, false);
      assert.equal(readFileSync(lock, "utf8"), owner);
      assert.ok([...states.values()].every((row) => row.action === "freeze"));
    } finally {
      chmodSync(c.directory, 0o700);
      assert.equal(readFileSync(lock, "utf8"), owner); unlinkSync(lock); assert.equal(existsSync(lock), false);
      if (receipt?.length === 5) ended(...receipt.slice(0, 4), { release: { status: "confirmed", writer: digest(JSON.parse(owner).id), locks: receipt.at(-1).release.locks.map((row) => ({ ...row, status: "confirmed" })) } });
      await operation;
    }
    const result = await operation;
    if (refused) { assert.equal(result.error.original, (await original).error); assert.equal(result.error.transport, transport); }
    else assert.deepEqual(result.value, { reconciled: true, taskId: s.taskId, checkId: s.checkId });
    assert.equal(events.filter((event) => event === "activate").length, refused ? 0 : 6);
    assert.equal(events.filter((event) => event === "abort").length, refused ? 6 : 0);
  }, { closed: true });
});

test("terminal boundary: failure before acquiring a foreign lock is explicit", async (t) => {
  await withHandoff(t, async ({ s, c, states, resume }) => {
    const lock = join(c.directory, "controller.json.lock");
    const bytes = JSON.stringify({ id: "foreign-writer", pid: process.pid });
    writeFileSync(lock, bytes, { flag: "wx", mode: 0o600 });
    let receipt;
    const ended = c.witness.recovery.ended;
    const endpoint = { ...c, witness: { ...c.witness, recovery: { ...c.witness.recovery,
      ended: (...args) => { receipt = args.at(-1); return ended(...args); },
    } } };
    try {
      const result = await caught(resume(() => controllerReply(binding(s, states),
        () => control("resume", [s.taskId, s.checkId], endpoint, s.f, s.f.manager))));
      assert.equal(result.error.original.code, "EEXIST");
      assert.equal(receipt.release.status, "not_acquired"); assert.equal(readFileSync(lock, "utf8"), bytes);
    } finally { assert.equal(readFileSync(lock, "utf8"), bytes); unlinkSync(lock); }
  }, { closed: true });
});

for (const fault of ["expiry", "audit"]) for (const order of ["terminal-first", "unknown-first"])
test(`terminal boundary: ${fault} stops both orders, ${order}`, async (t) => {
  await withHandoff(t, async ({ s, c, states, resume }) => {
    const entered = Promise.withResolvers(); const release = Promise.withResolvers();
    const transport = new TransportUnknown(); const events = watch(s);
    let audits = 0; let original; let refusal;
    if (fault === "expiry") s.f.onSnapshot = (record) => { if (record.purpose === "audit" && ++audits <= 2) s.f.advance(16_000); };
    else s.f.sources.reports.get(s.taskId).id++;
    const services = { ...s.f, github: { ...s.f.github, get: async (path) => {
      if (order === "unknown-first") { entered.resolve(); await release.promise; }
      return s.f.github.get(path);
    } } };
    const operation = caught(resume(async () => {
      original = caught(controllerReply(binding(s, states), () => control("resume", [s.taskId, s.checkId], c, services, s.f.manager)));
      if (order === "terminal-first") { const ended = await original; refusal = ended.error ?? ended.value; throw transport; }
      await entered.promise; throw transport;
    }));
    if (order === "unknown-first") { await entered.promise; await turn(); assert.deepEqual(events, []); release.resolve(); }
    const result = await operation; const ended = await original; refusal ??= ended.error ?? ended.value;
    t.diagnostic(JSON.stringify({ order, original: refusal?.message ?? refusal?.code, supervisor: result.error?.message, activation: events.filter((event) => event === "activate").length }));
    assert.equal(refusal.message ?? refusal.code, fault === "expiry" ? "CHECKPOINT_EXPIRED" : "AUDIT_INVALID");
    if (fault === "audit") {
      assert.equal(refusal.status, "rejected");
      assert.equal(result.error.message, "CONFLICT_UNVERIFIED");
      assert.equal(result.error.rejection.message, "AUDIT_INVALID"); assert.equal(result.error.rejection.source, "controller");
      assert.equal(result.error.rejection.cause.message, "CHECK_ID"); assert.equal(result.error.verification.status, "matched");
    } else assert.equal(result.error.message, refusal.message);
    assert.equal(result.error.transport, transport);
    assert.equal(events.filter((event) => event === "activate").length, 0);
    assert.equal(s.view().jobs[s.key].conflict, fault === "audit" ? s.taskId : undefined);
  }, { closed: true });
});
