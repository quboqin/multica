import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { controllerReply, TransportUnknown } from "./evidence.mjs";
import { control } from "./runtime.mjs";
import { commandResult } from "../mac-validation-bootstrap.mjs";
import { withHandoff } from "./handoff-fixture.mjs";
import { digest } from "./policy.mjs";

const bindingFor = (s, states) => ({ deployment: s.f.config.deployment, nonce: digest("current request"),
  ownerId: states.get("gate").owner, taskId: s.taskId, checkId: s.checkId, candidateKey: s.key });
const snapshot = (s, c, states) => ({
  files: [join(c.directory, "controller.json"), ...Object.values(s.books).map((book) => book.file)]
    .map((file) => readFileSync(file, "utf8")), requests: s.f.requests.length, operations: s.f.calls.length,
  endpoints: JSON.stringify([...states]),
});
async function command(binding, invoke) {
  const stdout = [];
  const stderr = [];
  const exit = await commandResult(() => controllerReply(binding, invoke),
    (line) => stdout.push(line), (line) => stderr.push(line));
  return { stdout, stderr, exit };
}
function waiting(result, binding) {
  assert.equal(result.exit, 1);
  assert.deepEqual(result.stderr, []);
  assert.equal(result.stdout.length, 1);
  const value = JSON.parse(result.stdout[0]);
  assert.deepEqual(value, { schema: 1, status: "in_flight", code: "IN_FLIGHT", source: "controller", ...binding });
}

test("retry entry: known in-flight result survives final command output", async (t) => {
  await withHandoff(t, async ({ s, c, states, resume }) => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    let held = false;
    const services = { ...s.f, github: { ...s.f.github, get: async (path) => {
      if (!held && path === "/check-runs/" + s.checkId) { held = true; entered.resolve(); await release.promise; }
      return s.f.github.get(path);
    } } };
    const binding = bindingFor(s, states);
    const invoke = () => control("resume", [s.taskId, s.checkId], c, services, s.f.manager);
    const original = resume(() => controllerReply(binding, invoke));
    await entered.promise;
    try {
      const lock = readFileSync(join(c.directory, "controller.json.lock"), "utf8");
      const before = snapshot(s, c, states);
      const result = await command(binding, invoke);
      t.diagnostic(JSON.stringify({ phase: "command", exit: result.exit, finalJSON: result.stdout.length, diagnostic: result.stderr[0] }));
      waiting(result, binding);
      assert.deepEqual(snapshot(s, c, states), before);
      assert.equal(readFileSync(join(c.directory, "controller.json.lock"), "utf8"), lock);
    } finally { release.resolve(); await original; }
    assert.ok([...states.values()].every((row) => row.action === "activate"));
  });
});

test("retry entry: independent retry before the first witness read completes", async (t) => {
  await withHandoff(t, async ({ s, c, states, resume }) => {
    const binding = bindingFor(s, states);
    const head = c.witness.head;
    let sampled = false;
    let primary;
    let fault;
    c.witness.head = (...args) => {
      if (!sampled && existsSync(join(c.directory, "controller.json.lock"))) {
        sampled = true;
        try {
          const lock = readFileSync(join(c.directory, "controller.json.lock"), "utf8");
          const before = snapshot(s, c, states);
          const patches = [{}, { candidateKey: digest("wrong candidate") }, { taskId: digest("wrong task") },
            { checkId: s.checkId + 1 }, { ownerId: digest("wrong owner") }];
          for (const [i, patch] of patches.entries()) {
            const request = { ...binding, ...patch, nonce: digest("child " + i) };
            const query = {};
            try { query.value = c.witness.recovery.begin(s.f.config, request.taskId, request.checkId, request); }
            catch (error) { query.error = error.message; }
            const child = spawnSync(process.execPath, [fileURLToPath(new URL("./retry-command.integration.mjs", import.meta.url))], {
              input: JSON.stringify({ binding: request, config: s.f.config, directory: c.directory, query }),
              encoding: "utf8", env: { PATH: process.env.PATH, LANG: "C", TZ: "UTC" }, timeout: 5000,
            });
            assert.notEqual(child.pid, process.pid);
            const result = { stdout: child.stdout.trim() ? child.stdout.trim().split("\n") : [],
              stderr: child.stderr.trim() ? child.stderr.trim().split("\n") : [], exit: child.status };
            if (!i) { primary = { result, request }; }
            else { assert.equal(result.exit, 1); assert.deepEqual(result.stdout, []); assert.deepEqual(result.stderr, ["BOOT_DENIED"]); }
            assert.deepEqual(snapshot(s, c, states), before);
            assert.equal(readFileSync(join(c.directory, "controller.json.lock"), "utf8"), lock);
          }
        } catch (error) { fault = error; }
      }
      return head(...args);
    };
    await resume(() => controllerReply(binding, () => control("resume", [s.taskId, s.checkId], c, s.f, s.f.manager)));
    if (fault) throw fault;
    assert.equal(sampled, true);
    t.diagnostic(JSON.stringify({ phase: "early-lock", exit: primary.result.exit,
      finalJSON: primary.result.stdout.length, diagnostic: primary.result.stderr[0] }));
    waiting(primary.result, primary.request);
    assert.ok([...states.values()].every((row) => row.action === "activate"));
  });
});

test("retry entry: independent supervisor success retains the original candidate", async (t) => {
  await withHandoff(t, async ({ s, h, c, states, resume }) => {
    const result = await resume(async () => { throw new TransportUnknown(); });
    const binding = bindingFor(s, states);
    const original = structuredClone(s.history()[0]);
    const fresh = s.retry();
    h.intake.capture(fresh, digest(fresh), s.f.config.deployment);
    await control("drain", [], c, { ...s.f, gate: c.gate }, s.f.manager);
    assert.equal(s.history().length, 2);
    const before = snapshot(s, c, states);
    const output = await command(binding, () => control("resume", [s.taskId, s.checkId], c, s.f, s.f.manager));
    t.diagnostic(JSON.stringify({ phase: "independent-success", exit: output.exit, finalJSON: output.stdout.length, diagnostic: output.stderr[0] }));
    assert.equal(output.exit, 0);
    assert.deepEqual(output.stderr, []);
    assert.deepEqual(output.stdout.map((line) => JSON.parse(line)), [result]);
    for (const patch of [{ candidateKey: digest("wrong") }, { taskId: digest("wrong") },
      { checkId: s.checkId + 1 }, { ownerId: digest("wrong") }]) {
      const request = { ...binding, ...patch };
      const denied = await command(request, () => control("resume", [request.taskId, request.checkId], c, s.f, s.f.manager));
      assert.equal(denied.exit, 1);
      assert.deepEqual(denied.stdout, []);
      assert.deepEqual(denied.stderr, ["BOOT_DENIED"]);
    }
    assert.deepEqual(snapshot(s, c, states), before);
    assert.deepEqual(s.history()[0], original);
  }, { closed: true });
});

test("retry entry: a public in-flight error cannot supply a trusted reply", async () => {
  const binding = { deployment: digest("deployment"), nonce: digest("nonce"), ownerId: digest("owner"),
    taskId: digest("task"), checkId: 1, candidateKey: digest("candidate") };
  const result = await command(binding, async () => { throw Object.assign(new Error("IN_FLIGHT"), {
    source: "controller", status: "in_flight", ...binding,
  }); });
  assert.deepEqual(result, { exit: 1, stdout: [], stderr: ["BOOT_DENIED"] });
});

test("retry entry: independent confirmation retains the unknown delivery operation", async (t) => {
  await withHandoff(t, async ({ s, c, states, resume }) => {
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const services = { ...s.f, github: { get: async (path) => {
      entered.resolve();
      await release.promise;
      return s.f.github.get(path);
    } } };
    const original = resume(async () => { throw new TransportUnknown(); }, services);
    await entered.promise;
    try {
      const before = snapshot(s, c, states);
      const binding = bindingFor(s, states);
      waiting(await command(binding, () => control("resume", [s.taskId, s.checkId], c, s.f, s.f.manager)), binding);
      assert.deepEqual(snapshot(s, c, states), before);
      assert.ok([...states.values()].every((row) => row.action === "freeze"));
    } finally { release.resolve(); await original; }
    assert.ok([...states.values()].every((row) => row.action === "activate"));
  }, { closed: true });
});

test("retry entry: unavailable first witness cannot reserve a target or mint in-flight", async (t) => {
  let unavailable = false;
  await withHandoff(t, async ({ s, c, states, resume }) => {
    const stopped = new Error("TEST_STOP");
    let failure;
    await assert.rejects(resume(async () => {
      try {
        unavailable = true;
        const before = snapshot(s, c, states);
        const result = await command(bindingFor(s, states), () => control("resume", [s.taskId, s.checkId], c, s.f, s.f.manager));
        assert.deepEqual(result, { exit: 1, stdout: [], stderr: ["BOOT_DENIED"] });
        assert.deepEqual(snapshot(s, c, states), before);
        assert.equal(existsSync(join(c.directory, "controller.json.lock")), false);
      } catch (error) { failure = error; }
      finally { unavailable = false; }
      throw stopped;
    }), (error) => error === stopped);
    if (failure) throw failure;
  }, { readback: (state) => { if (unavailable) throw new Error("WITNESS_UNAVAILABLE"); return state; } });
});
