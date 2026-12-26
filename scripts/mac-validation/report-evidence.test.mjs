import test from "node:test";
import assert from "node:assert/strict";
import { withHandoff } from "./handoff-fixture.mjs";
import { scenario, loseReadback } from "./succession-fixture.mjs";
import { ControllerAuditRefusal, TransportUnknown } from "./evidence.mjs";
import { readClosed } from "./checks.mjs";

function wrongReport(s) {
  const authority = s.f.authority;
  s.f.authority = async (request) => {
    const { record } = await authority(request);
    if (request.purpose === "report") record.target = "wrong binding";
    return { record, signature: s.f.seal("witness", "checkpoint", record) };
  };
}

function refuse(s, states) {
  s.supervision.abort = (role, owner) => {
    if (role === "reporter") return false;
    states.set(role, { action: "abort", owner });
    return true;
  };
}

for (const fault of ["gate", "controller"]) test(`report evidence: audit proof survives ${fault} witness failure`, async (t) => {
  await withHandoff(t, async ({ s, states, controlWitness, resume }) => {
    wrongReport(s);
    refuse(s, states);
    if (fault === "gate") loseReadback(s.books.gate.witness, (state) => state[s.key]?.conflict);
    else {
      const commit = controlWitness.commit;
      controlWitness.commit = (...args) => {
        if (JSON.parse(args[3]).state.jobs[s.key].conflict) throw new Error("CONTROL_SAVE_FAILED");
        return commit(...args);
      };
    }
    await assert.rejects(resume(), (error) => {
      assert.equal(error.message, "AUDIT_INVALID");
      assert.equal(error.source, "controller");
      assert.equal(error.stage, "report");
      assert.equal(error.cause.message, "CHECKPOINT_BINDING");
      assert.equal(error.readback.status, "matched");
      assert.equal(error.freeze.status, fault === "gate" ? "unknown" : "confirmed");
      assert.equal(error.registration.status, "unknown");
      assert.ok(error.registration.cause instanceof Error);
      assert.equal(error.rollback.withdrawals.length, 6);
      assert.equal(error.rollback.withdrawals.find((row) => row.role === "reporter").status, "refused");
      return true;
    });
    assert.ok([...states.values()].every((row) => row.action !== "activate"));
    await assert.rejects(resume(() => assert.fail("cached success")), /RETIRED/);
    s.unchanged();
  });
});

for (const unknown of [false, true]) test(`report evidence: supervisor rejects old reader audit, transport unknown=${unknown}`, async (t) => {
  await withHandoff(t, async ({ s, states, invoke, resume }) => {
    const authority = s.f.authority;
    let old;
    const transport = new TransportUnknown();
    const reader = { ...s.f, sequence: () => s.view().sequence, authority: async (request) => {
      const { record } = await authority(request);
      record.target = "wrong binding";
      return { record, signature: s.f.seal("witness", "checkpoint", record) };
    } };
    await assert.rejects(resume(async () => {
      await invoke();
      await assert.rejects(readClosed(reader, structuredClone(s.history()[0])), (error) => {
        old = error; return error.message === "AUDIT_INVALID";
      });
      s.f.git.pullRefs = () => { throw old; };
      if (unknown) throw transport;
    }), (error) => {
      assert.equal(error.message, "AUDIT_UNVERIFIED");
      assert.equal(error.cause, old);
      assert.equal(error.readback.status, "matched");
      assert.equal(error.audit.status, "unconfirmed");
      assert.equal(error.transport, unknown ? transport : undefined);
      assert.equal(error.rollback.withdrawals.length, 6);
      assert.equal(error.freeze, undefined);
      return true;
    });
    assert.deepEqual([...states.values()].map((row) => row.action), Array(6).fill("abort"));
    s.unchanged();
  });
});

for (const mode of ["local", "remote"]) for (const frozen of ["confirmed", "unknown"])
test(`report evidence: ${mode} report refusal, freeze ${frozen}`, async (t) => {
  await withHandoff(t, async ({ s, states, invoke, resume }) => {
    wrongReport(s);
    refuse(s, states);
    if (frozen === "unknown") loseReadback(s.books.gate.witness, (state) => state[s.key]?.conflict);
    await assert.rejects(resume(async () => {
      try { await invoke(); }
      catch (error) {
        if (mode === "local") throw error;
        throw new ControllerAuditRefusal({ deployment: s.f.config.deployment, ownerId: states.get("gate").owner,
          taskId: s.taskId, checkId: s.checkId, candidateKey: s.key, stage: "report",
          freeze: error.freeze, registration: error.registration, cause: error.cause });
      }
    }), (error) => {
      assert.equal(error.message, "AUDIT_INVALID");
      assert.equal(error.source, "controller");
      assert.equal(error.stage, "report");
      assert.equal(error.freeze.status, frozen);
      assert.equal(error.registration.status, frozen === "unknown" ? "unknown" : "confirmed");
      assert.equal(error.readback.status, "matched");
      assert.equal(error.cause.message, "CHECKPOINT_BINDING");
      assert.equal(error.rollback.withdrawals.find((row) => row.role === "reporter").status, "refused");
      return true;
    });
    s.unchanged();
  });
});

for (const shape of ["phase", "missing", "status", "inapplicable"]) test(`report evidence: reject malformed transport ${shape}`, async (t) => {
  await withHandoff(t, async ({ s, states }) => {
    const payload = { deployment: s.f.config.deployment, ownerId: states.get("gate").owner,
      taskId: s.taskId, checkId: s.checkId, candidateKey: s.key, cause: new Error("CHECKPOINT_BINDING"),
      stage: "report", freeze: { status: "confirmed" } };
    if (shape === "phase") payload.stage = "other";
    if (shape === "missing") delete payload.freeze;
    if (shape === "status") payload.freeze.status = "done";
    if (shape === "inapplicable") payload.stage = "audit";
    assert.throws(() => new ControllerAuditRefusal(payload), /BINDING/);
    assert.ok([...states.values()].every((row) => row.action === "freeze"));
    s.unchanged();
  });
});

for (const reason of ["CHECKPOINT_BINDING", "UNTRUSTED"]) test(`report evidence: ordinary tick stops with audit reason ${reason}`, async (t) => {
  const s = await scenario(t);
  s.deliver(s.f.envelope("control"));
  await s.run("drain");
  assert.equal(Object.keys(s.view().jobs).length, 2);
  const other = Object.values(s.view().jobs).find((job) => job.key !== s.key);
  s.hold();
  if (reason === "CHECKPOINT_BINDING") wrongReport(s);
  else {
    const authority = s.f.authority;
    s.f.authority = async (request) => {
      const { record } = await authority(request);
      if (request.purpose === "report") record.delivery.key = "wrong key";
      return { record, signature: s.f.seal("witness", "checkpoint", record) };
    };
  }
  const result = await s.run("tick");
  assert.equal(s.view().jobs[s.key].conflict, s.taskId);
  assert.ok(result.alerts.some((alert) => alert.code === "REPORT_CONFLICT" && alert.audit_code === "AUDIT_INVALID" &&
    alert.task_id === s.taskId && alert.reason === reason));
  assert.deepEqual(s.view().jobs[other.key], other);
  s.unchanged();
});
