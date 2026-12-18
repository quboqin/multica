import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { controllerReply, controllerInFlight, TransportUnknown } from "./evidence.mjs";
import { control } from "./runtime.mjs";
import { withHandoff } from "./handoff-fixture.mjs";
import { digest } from "./policy.mjs";

const cases = [
  ["in-flight", true], ["unknown", true], ["in-flight", false], ["unknown", false],
  ["wrong-binding", true], ["untrusted-frame", true], ["ordinary-failure", true],
];
for (const [mode, refused] of cases) test(`supervisor wait: ${mode}, original refused=${refused}`, async (t) => {
  await withHandoff(t, async ({ s, c, states, resume }) => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const received = Promise.withResolvers();
    const events = [];
    for (const action of ["activate", "abort"]) {
      const original = s.supervision[action];
      s.supervision[action] = (...args) => { events.push(action); return original(...args); };
    }
    const binding = { deployment: s.f.config.deployment, ownerId: states.get("gate").owner,
      taskId: s.taskId, checkId: s.checkId, candidateKey: s.key, nonce: digest("first") };
    const services = { ...s.f, github: { ...s.f.github, get: async (path) => {
      if (path === "/check-runs/" + s.checkId) {
        entered.resolve();
        await release.promise;
        const value = await s.f.github.get(path);
        return refused ? { ...value, id: value.id + 1 } : value;
      }
      return s.f.github.get(path);
    } } };
    let original;
    let settled = false;
    const operation = resume(async () => {
      original = controllerReply(binding, () => control("resume", [s.taskId, s.checkId], c, services, s.f.manager))
        .then((value) => ({ value }), (error) => ({ error }));
      await entered.promise;
      if (mode === "unknown") { received.resolve(); throw new TransportUnknown(); }
      const expected = { ...binding, nonce: digest("repeat") };
      const result = await controllerReply(expected,
        () => control("resume", [s.taskId, s.checkId], c, services, s.f.manager));
      assert.equal(result.code, "IN_FLIGHT");
      received.resolve();
      if (mode === "ordinary-failure") throw new Error("TEST_REFUSED");
      const frame = JSON.parse(JSON.stringify(result));
      if (mode === "untrusted-frame") return frame;
      return controllerInFlight(frame, mode === "wrong-binding" ? { ...expected, nonce: digest("wrong nonce") } : expected);
    }).then((value) => { settled = true; return { value }; }, (error) => { settled = true; return { error }; });
    await received.promise;
    const lock = join(c.directory, "controller.json.lock");
    const owner = readFileSync(lock, "utf8");
    const before = [join(c.directory, "controller.json"), ...Object.values(s.books).map((book) => book.file)]
      .map((file) => readFileSync(file, "utf8"));
    const counts = [s.f.requests.length, s.f.calls.length];
    try {
      await setImmediate(); await setImmediate();
      t.diagnostic(JSON.stringify({ mode, supervisorSettled: settled, activation: events.filter((e) => e === "activate").length,
        withdrawal: events.filter((e) => e === "abort").length, held: existsSync(lock) }));
      assert.deepEqual(events, []);
      assert.equal(settled, false);
      assert.equal(readFileSync(lock, "utf8"), owner);
      assert.ok([...states.values()].every((state) => state.action === "freeze" && state.owner === binding.ownerId));
      assert.deepEqual([join(c.directory, "controller.json"), ...Object.values(s.books).map((book) => book.file)]
        .map((file) => readFileSync(file, "utf8")), before);
      assert.deepEqual([s.f.requests.length, s.f.calls.length], counts);
      assert.throws(() => c.witness.recovery.ended(s.f.config, digest("wrong task"), s.checkId,
        { status: "completed" }), /BINDING/);
    } finally { release.resolve(); await original; await operation; }
    const terminal = await operation;
    if (refused) {
      assert.equal((await original).error.message, "REPORT_CONFLICT");
      const reason = mode === "ordinary-failure" ? "TEST_REFUSED" :
        ["wrong-binding", "untrusted-frame"].includes(mode) ? "BINDING" : "CONFLICT_UNVERIFIED";
      assert.equal(terminal.error.message, reason);
      if (reason === "CONFLICT_UNVERIFIED") {
        assert.equal(terminal.error.cause.message, "REPORT_CONFLICT");
        assert.equal(terminal.error.verification.status, "matched");
        assert.equal(terminal.error.rollback.withdrawals.length, 6);
        if (mode === "unknown") assert.equal(terminal.error.transport.message, "TRANSPORT_UNKNOWN");
      }
      assert.equal(events.filter((e) => e === "activate").length, 0);
      assert.equal(events.filter((e) => e === "abort").length, 6);
      assert.equal(s.view().jobs[s.key].conflict, s.taskId);
    } else {
      assert.equal((await original).error, undefined);
      assert.deepEqual(terminal.value, { reconciled: true, taskId: s.taskId, checkId: s.checkId });
      assert.equal(events.filter((e) => e === "activate").length, 6);
      assert.equal(events.filter((e) => e === "abort").length, 0);
    }
    assert.equal(existsSync(lock), false);
  }, { closed: true });
});
