import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { controllerReply } from "./evidence.mjs";
import { control } from "./runtime.mjs";
import { withHandoff } from "./handoff-fixture.mjs";
import { digest } from "./policy.mjs";

function request(s, c, states, services = s.f) {
  const binding = { deployment: s.f.config.deployment, nonce: digest("request"), ownerId: states.get("gate").owner,
    taskId: s.taskId, checkId: s.checkId, candidateKey: s.key };
  return (patch = {}) => {
    const target = { ...binding, ...patch };
    return controllerReply(target, () => control("resume", [target.taskId, target.checkId], c, services, s.f.manager));
  };
}

function observed(s, c, states) {
  return {
    files: [join(c.directory, "controller.json"), ...Object.values(s.books).map((book) => book.file)]
      .map((file) => readFileSync(file, "utf8")),
    requests: s.f.requests.length, operations: s.f.calls.length,
    states: [...states].map(([key, value]) => [key, { ...value }]),
  };
}

function wrongTargets(s) {
  return [{ candidateKey: digest("other candidate") }, { taskId: digest("other task") },
    { checkId: s.checkId + 1 }, { ownerId: digest("other owner") }];
}

for (const negative of [false, true]) test(`signed retry: successor generation, wrong targets=${negative}`, async (t) => {
  await withHandoff(t, async ({ s, h, c, states, resume }) => {
    const invoke = request(s, c, states);
    const result = await resume(() => invoke());
    const original = structuredClone(s.history()[0]);
    const retry = s.retry();
    h.intake.capture(retry, digest(retry), s.f.config.deployment);
    await control("drain", [], c, { ...s.f, gate: c.gate }, s.f.manager);
    t.diagnostic(JSON.stringify({ setup: "successor", generations: s.history().length, rejection: s.view().deliveries[retry.delivery]?.rejection }));
    assert.equal(s.history().length, 2);
    assert.notEqual(s.history()[1].plan.task_id, s.taskId);
    assert.deepEqual(s.history()[0], original);
    const before = observed(s, c, states);
    if (negative) {
      for (const patch of wrongTargets(s)) await assert.rejects(invoke(patch), /BINDING|GRANT/);
    } else {
      let value;
      let failure;
      try { value = await invoke({ nonce: digest("redelivery") }); } catch (error) { failure = error; }
      t.diagnostic(JSON.stringify({ phase: "successor", result: failure?.message ?? "original", generation: 2 }));
      assert.equal(failure, undefined);
      assert.deepEqual(value, result);
      assert.deepEqual(await invoke(), result);
    }
    assert.deepEqual(observed(s, c, states), before);
    assert.deepEqual(s.history()[0], original);
    assert.equal(s.history().length, 2);
  });
});

for (const negative of [false, true]) test(`signed retry: original controller holds lock, wrong targets=${negative}`, async (t) => {
  await withHandoff(t, async ({ s, c, states, resume }) => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let held = false;
    const services = { ...s.f, github: { ...s.f.github, get: async (path) => {
      if (!held && path === "/check-runs/" + s.checkId) {
        held = true;
        entered.resolve();
        await release.promise;
      }
      return s.f.github.get(path);
    } } };
    const invoke = request(s, c, states, services);
    const original = resume(() => invoke());
    await entered.promise;
    const lock = join(c.directory, "controller.json.lock");
    try {
      assert.equal(existsSync(lock), true);
      const owner = readFileSync(lock, "utf8");
      const before = observed(s, c, states);
      if (negative) {
        for (const patch of wrongTargets(s)) await assert.rejects(invoke(patch), /BINDING|GRANT/);
      } else {
        let reason;
        try { await invoke({ nonce: digest("concurrent") }); } catch (error) { reason = error.message; }
        t.diagnostic(JSON.stringify({ phase: "locked", result: reason, ownerRetained: readFileSync(lock, "utf8") === owner }));
        assert.equal(reason, "IN_FLIGHT");
      }
      assert.deepEqual(observed(s, c, states), before);
      assert.equal(readFileSync(lock, "utf8"), owner);
      assert.ok([...states.values()].every((state) => state.action === "freeze"));
    } finally { release.resolve(); await original; }
    assert.equal(existsSync(lock), false);
    assert.ok([...states.values()].every((state) => state.action === "activate"));
    s.unchanged();
  });
});
