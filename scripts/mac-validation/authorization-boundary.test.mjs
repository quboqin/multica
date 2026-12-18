import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { controllerReply, controllerRefusal } from "./evidence.mjs";
import { control } from "./runtime.mjs";
import { withHandoff } from "./handoff-fixture.mjs";
import { digest } from "./policy.mjs";

const target = () => ({ deployment: digest("deployment"), nonce: digest("nonce"), ownerId: digest("owner"),
  taskId: digest("task"), checkId: 7, candidateKey: digest("candidate") });
const reply = (expected) => ({ ...expected, schema: 1, status: "rejected", code: "AUDIT_INVALID",
  source: "controller", stage: "report", reason: "CHECKPOINT_BINDING", readback: { status: "matched" },
  freeze: { status: "unknown" }, registration: { status: "unknown" } });

for (const mode of ["normal", "audit-failure", "duplicate"]) test(`authorization boundary: candidate mismatch before ${mode}`, async (t) => {
  await withHandoff(t, async ({ s, c, states, resume }) => {
    const result = mode === "duplicate" ? await resume() : undefined;
    const events = [];
    const tracked = (name, fn) => (...args) => { events.push(name); return fn(...args); };
    const ports = { ...c, witness: { ...c.witness, recovery: { ...c.witness.recovery,
      // The fourth argument queries immutable admission metadata only.
      // Count actual recovery starts alongside the other business operations.
      begin: (...args) => args[3] ? c.witness.recovery.begin(...args) : tracked("begin", c.witness.recovery.begin)(...args)
    }, commit: tracked("save", c.witness.commit) },
    highWater: tracked("highWater", c.highWater), delivery: tracked("delivery", c.delivery),
    settle: tracked("settle", c.settle), gate: Object.fromEntries(Object.entries(c.gate)
      .map(([key, fn]) => [key, tracked("gate." + key, fn)])) };
    const services = { ...s.f, github: { ...s.f.github, get: tracked("GET", s.f.github.get) },
      authority: tracked("authority", async (request) => {
        const value = await s.f.authority(request);
        if (mode === "audit-failure" && request.purpose === "report") {
          value.record.target = "wrong binding";
          value.signature = s.f.seal("witness", "checkpoint", value.record);
        }
        return value;
      }) };
    const invoke = () => control("resume", [s.taskId, s.checkId], ports, services, s.f.manager);
    const files = [join(c.directory, "controller.json"), ...Object.values(s.books).map((book) => book.file)];
    const snapshot = () => files.map((file) => readFileSync(file, "utf8"));
    const before = snapshot();
    const pending = structuredClone(s.pending);
    const binding = { deployment: s.f.config.deployment, nonce: digest("current"), ownerId: states.get("gate").owner,
      taskId: s.taskId, checkId: s.checkId, candidateKey: digest("wrong candidate") };
    const check = async () => {
      let rejection;
      try { await controllerReply(binding, invoke); } catch (error) { rejection = error; }
      t.diagnostic(JSON.stringify({ mode, businessCalls: events.length, unchanged: snapshot().every((value, i) => value === before[i]) }));
      assert.deepEqual(events, []);
      assert.deepEqual(snapshot(), before);
      assert.deepEqual(s.pending, pending);
      assert.match(rejection?.message ?? "accepted", /BINDING/);
    };
    if (mode === "duplicate") {
      await check();
      assert.deepEqual(await controllerReply({ ...binding, candidateKey: s.key }, invoke), result);
      assert.deepEqual(events, []);
    } else {
      const stopped = new Error("TEST_STOP");
      let failure;
      await assert.rejects(resume(async () => {
        try { await check(); } catch (error) { failure = error; }
        throw stopped;
      }), (error) => error === stopped);
      if (failure) throw failure;
      assert.ok([...states.values()].every((state) => state.action !== "activate"));
    }
    s.unchanged();
  });
});

for (const side of ["expected", "received", "both"]) test(`authorization boundary: nonce required on ${side}`, () => {
  const expected = target();
  const received = reply(expected);
  if (side !== "received") delete expected.nonce;
  if (side !== "expected") delete received.nonce;
  assert.throws(() => controllerRefusal(received, expected), /BINDING/);
});

test("authorization boundary: malformed nonce cannot pass by equality", () => {
  for (const nonce of [null, "", "short", "A".repeat(64), "0".repeat(64), 7, {}]) {
    const valid = target();
    assert.throws(() => controllerRefusal(reply({ ...valid, nonce }), { ...valid, nonce }), /BINDING/);
    assert.throws(() => controllerRefusal(reply(valid), { ...valid, nonce }), /BINDING/);
    assert.throws(() => controllerRefusal(reply({ ...valid, nonce }), valid), /BINDING/);
  }
});

for (const field of ["freeze", "registration"]) for (const extra of ["cause", "detail"])
  test(`authorization boundary: ${field} cannot carry ${extra}`, () => {
    const expected = target();
    const value = reply(expected);
    value[field][extra] = { message: "SYNTHETIC_UNBOUNDED_DETAIL" };
    assert.throws(() => controllerRefusal(value, expected), /BINDING/);
  });

test("authorization boundary: legal states remain separate and bounded", () => {
  const expected = target();
  for (const freeze of ["confirmed", "unknown"]) for (const registration of ["confirmed", "unknown"]) {
    const value = reply(expected);
    value.freeze = { status: freeze };
    value.registration = { status: registration };
    const error = controllerRefusal(value, expected);
    assert.equal(error.message, "AUDIT_INVALID");
    assert.equal(error.cause.message, "CHECKPOINT_BINDING");
    assert.equal(error.freeze.status, freeze);
    assert.equal(error.registration.status, registration);
    assert.equal(error.freeze.cause, undefined);
    assert.equal(error.registration.cause, undefined);
    assert.notEqual(error.freeze, value.freeze);
    assert.notEqual(error.registration, value.registration);
  }
  const value = reply(expected);
  value.stage = "audit";
  delete value.freeze;
  assert.equal(controllerRefusal(value, expected).freeze, undefined);
});
