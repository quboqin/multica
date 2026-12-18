import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import * as evidence from "./evidence.mjs";
import { commandResult } from "../mac-validation-bootstrap.mjs";
import { control } from "./runtime.mjs";
import { withHandoff } from "./handoff-fixture.mjs";
import { writerSession } from "./journal.mjs";
import { digest } from "./policy.mjs";

const caught = (p) => p.then((value) => ({ value }), (error) => ({ error }));
const turn = async () => { await setImmediate(); await setImmediate(); };
const binding = (s, states) => ({ deployment: s.f.config.deployment, ownerId: states.get("gate").owner,
  taskId: s.taskId, checkId: s.checkId, candidateKey: s.key, nonce: digest("normal invocation") });
function eventsFor(s) {
  const events = [];
  for (const action of ["activate", "abort"]) {
    const prior = s.supervision[action];
    s.supervision[action] = (...args) => { events.push(action); return prior(...args); };
  }
  return events;
}

for (const mode of ["valid", "wrong-binding", "unmarked", "wrong-writer", "ordinary-failure", "refused"])
test(`normal release: command release proof, ${mode}`, async (t) => {
  await withHandoff(t, async ({ s, c, states, resume }) => {
    const events = eventsFor(s); let receipt; let command;
    const ended = c.witness.recovery.ended;
    const endpoint = { ...c, witness: { ...c.witness, recovery: { ...c.witness.recovery,
      ended: (...args) => { receipt = args; return ended(...args); },
    } } };
    const services = { ...s.f, github: { ...s.f.github, get: async (path) => {
      const row = await s.f.github.get(path); chmodSync(c.directory, 0o500);
      if (mode === "refused") throw new Error("BUSINESS_REFUSED");
      return row;
    } } };
    const expected = binding(s, states);
    let readbacks = 0; let requests = 0;
    const readers = { ...s.f, github: { get: async (path) => {
      requests++; if (path === "/check-runs/" + s.checkId) readbacks++; return s.f.github.get(path);
    } } };
    const operation = caught(resume(async () => {
      command = (async () => {
        const stdout = []; const stderr = [];
        const exit = await commandResult(() => evidence.controllerReply(expected,
          () => control("resume", [s.taskId, s.checkId], endpoint, services, s.f.manager)),
        (line) => stdout.push(line), (line) => stderr.push(line));
        return { stdout, stderr, exit };
      })();
      const result = await command;
      if (!result.stdout.length) throw new Error("BOOT_DENIED");
      const reply = JSON.parse(result.stdout[0]);
      if (mode === "ordinary-failure") throw new Error("TEST_REFUSED");
      if (mode === "unmarked") return reply;
      if (mode === "wrong-writer") reply.release.writer = digest("another writer");
      return evidence.controllerReleasePending(reply, mode === "wrong-binding" ? { ...expected, nonce: digest("wrong nonce") } : expected);
    }, readers));
    const frame = await command; await turn();
    const lock = join(c.directory, "controller.json.lock"); const owner = readFileSync(lock, "utf8");
    try {
      assert.deepEqual(events, []); assert.equal(frame.exit, 1);
      assert.equal(requests, 0); assert.ok([...states.values()].every((row) => row.action === "freeze"));
      if (mode === "refused") { assert.deepEqual(frame.stderr, ["BOOT_DENIED"]); assert.deepEqual(frame.stdout, []); }
      else {
        assert.deepEqual(frame.stderr, []); assert.equal(frame.stdout.length, 1);
        const reply = JSON.parse(frame.stdout[0]); assert.equal(reply.status, "release_pending");
        if (mode === "valid") for (const patch of [{ extra: true }, { business: { status: "rejected" } },
          { release: { ...reply.release, extra: true } }, { nonce: "0".repeat(64) }])
          assert.throws(() => evidence.controllerReleasePending({ ...reply, ...patch }, expected), /BINDING/);
      }
    } finally {
      chmodSync(c.directory, 0o700); assert.equal(readFileSync(lock, "utf8"), owner); unlinkSync(lock);
      assert.equal(existsSync(lock), false);
      ended(...receipt.slice(0, 4), { release: { status: "confirmed", writer: digest(JSON.parse(owner).id), locks: receipt.at(-1).release.locks.map((row) => ({ ...row, status: "confirmed" })) } });
      await operation;
    }
    const result = await operation;
    t.diagnostic(JSON.stringify({ exit: frame.exit, diagnostic: frame.stderr[0], result: result.error?.message ?? "confirmed" }));
    if (mode === "valid") {
      assert.equal(result.error, undefined);
      assert.deepEqual(result.value, { reconciled: true, taskId: s.taskId, checkId: s.checkId });
    } else assert.equal(result.error.message, mode === "ordinary-failure" ? "TEST_REFUSED" : mode === "refused" ? "BOOT_DENIED" : "BINDING");
    assert.equal(readbacks, mode === "valid" ? 1 : 0);
    assert.equal(events.filter((row) => row === "activate").length, mode === "valid" ? 6 : 0);
    assert.equal(events.filter((row) => row === "abort").length, mode === "valid" ? 0 : 6);
  }, { closed: true });
});

test("normal release: closing an independent query session leaves the holder live", async (t) => {
  await withHandoff(t, async ({ s, h, c, states, resume, controlWitness }) => {
    const entered = Promise.withResolvers(); const release = Promise.withResolvers();
    const peer = writerSession(s.f.config.deployment, () => {}); t.after(() => peer.close());
    const query = { ...c, ...h.controller(peer.watch("controller", controlWitness)) };
    const services = { ...s.f, github: { ...s.f.github, get: async (path) => {
      entered.resolve(); await release.promise; return s.f.github.get(path);
    } } };
    const events = eventsFor(s);
    const original = caught(resume(() => evidence.controllerReply(binding(s, states),
      () => control("resume", [s.taskId, s.checkId], c, services, s.f.manager))));
    await entered.promise;
    const lock = join(c.directory, "controller.json.lock"); const owner = readFileSync(lock, "utf8");
    try {
      const reply = await evidence.controllerReply({ ...binding(s, states), nonce: digest("query") },
        () => control("resume", [s.taskId, s.checkId], query, s.f, s.f.manager));
      assert.equal(reply.code, "IN_FLIGHT"); peer.close();
      assert.throws(() => query.witness.recovery.begin(s.f.config, s.taskId, s.checkId), /RETIRED/);
      assert.throws(() => query.highWater(), /RETIRED/);
      assert.doesNotThrow(() => c.witness.recovery.guard());
      assert.equal(readFileSync(lock, "utf8"), owner); assert.deepEqual(events, []);
    } finally { release.resolve(); await original; }
    assert.equal((await original).error, undefined);
    assert.equal(events.filter((row) => row === "activate").length, 6);
  }, { closed: true });
});

for (const fault of ["witness", "retirement"]) test(`normal release: recovery-lock cleanup preserves ${fault} refusal`, async (t) => {
  await withHandoff(t, async ({ s, c, states, resume }) => {
    const lock = join(c.directory, "controller.json.lock"); const recovery = lock + ".recovery";
    const foreign = JSON.stringify({ id: "prior-writer", pid: process.pid });
    writeFileSync(lock, foreign, { flag: "wx", mode: 0o600 });
    const first = new Error("FIRST_WITNESS_REFUSED"); let receipt; let original;
    const ended = c.witness.recovery.ended;
    const endpoint = { ...c, witness: { ...c.witness, retired: () => { chmodSync(c.directory, 0o500); return false; },
      head: (...args) => { if (fault === "witness" && existsSync(recovery)) { chmodSync(c.directory, 0o500); throw first; } return c.witness.head(...args); },
      recovery: { ...c.witness.recovery, ended: (...args) => { receipt = args; return ended(...args); } },
    } };
    const events = eventsFor(s); let settled = false;
    const operation = caught(resume(async () => {
      original = caught(evidence.controllerReply(binding(s, states), () => control("resume", [s.taskId, s.checkId], endpoint, s.f, s.f.manager)));
      const result = await original; if (result.error) throw result.error; return result.value;
    })).then((result) => { settled = true; return result; });
    const result = await original; await turn(); const bytes = readFileSync(recovery, "utf8");
    try {
      t.diagnostic(JSON.stringify({ first: result.error?.message, release: receipt.at(-1).release.status, events: events.length, settled }));
      if (fault === "witness") assert.equal(result.error, first); else assert.equal(result.error.message, "LOCKED");
      assert.deepEqual(events, []); assert.equal(settled, false);
      assert.equal(receipt.at(-1).release.status, "unknown"); assert.equal(readFileSync(lock, "utf8"), foreign);
      assert.deepEqual(receipt.at(-1).release.locks, [{ resource: "recovery", status: "unknown" }]);
      assert.equal(receipt.at(-1).release.writer, digest(JSON.parse(bytes).id));
      assert.equal(receipt.at(-1).release.cause.code, "EACCES");
    } finally {
      chmodSync(c.directory, 0o700); assert.equal(readFileSync(recovery, "utf8"), bytes); unlinkSync(recovery);
      assert.equal(existsSync(recovery), false);
      if (receipt.at(-1).release.status === "unknown") ended(...receipt.slice(0, 4), {
        release: { status: "confirmed", writer: receipt.at(-1).release.writer, locks: receipt.at(-1).release.locks.map((row) => ({ ...row, status: "confirmed" })) },
      });
      await operation; assert.equal(readFileSync(lock, "utf8"), foreign); unlinkSync(lock);
    }
    assert.equal((await operation).error.original, result.error);
    assert.equal(Object.hasOwn(result.error, "rollback"), false);
    assert.equal(events.filter((row) => row === "activate").length, 0);
    assert.equal(events.filter((row) => row === "abort").length, 6);
  }, { closed: true });
});

test("normal release: public release diagnostics cannot mint a command reply", async () => {
  const request = { deployment: digest("deployment"), ownerId: digest("owner"), taskId: digest("task"),
    candidateKey: digest("candidate"), nonce: digest("nonce"), checkId: 1 };
  const stdout = []; const stderr = [];
  const exit = await commandResult(() => evidence.controllerReply(request, async () => {
    throw Object.assign(new Error("RELEASE_PENDING"), { ...request, status: "release_pending", business: { status: "completed" },
      release: { status: "unknown", writer: digest("writer") } });
  }), (line) => stdout.push(line), (line) => stderr.push(line));
  assert.equal(exit, 1); assert.deepEqual(stdout, []); assert.deepEqual(stderr, ["BOOT_DENIED"]);
});
