import test from "node:test";
import assert from "node:assert/strict";
import { withHandoff } from "./handoff-fixture.mjs";
import { ControllerAuditRefusal, TransportUnknown } from "./evidence.mjs";

function refuse(s, states) {
  s.supervision.abort = (role, owner) => {
    if (role === "reporter") return false;
    states.set(role, { action: "abort", owner });
    return true;
  };
}

function stopped(s, states, error) {
  assert.equal(error.rollback.withdrawals.length, 6);
  assert.equal(error.rollback.withdrawals.find((row) => row.role === "reporter").status, "refused");
  assert.equal(error.rollback.withdrawals.filter((row) => row.status === "confirmed").length, 5);
  assert.equal(new Set(error.rollback.withdrawals.map((row) => row.ownerId)).size, 1);
  assert.ok([...states.values()].every((row) => row.action !== "activate"));
  s.unchanged();
}

for (const field of ["target", "purpose"]) for (const unknown of [false, true])
test(`failure report: signed challenge ${field} mismatch, transport unknown=${unknown}`, async (t) => {
  await withHandoff(t, async ({ s, states, invoke, resume }) => {
    const transport = new TransportUnknown();
    const authority = s.f.authority;
    const services = { ...s.f, authority: async (request) => {
      const { record } = await authority(request);
      record[field] = "different binding";
      return { record, signature: s.f.seal("witness", "checkpoint", record) };
    } };
    refuse(s, states);
    await assert.rejects(resume(async () => { await invoke(); if (unknown) throw transport; }, services), (error) => {
      assert.equal(error.message, "AUDIT_INVALID");
      assert.equal(error.cause.message, "CHECKPOINT_BINDING");
      assert.equal(error.transport, unknown ? transport : undefined);
      assert.deepEqual(error.readback, { taskId: s.taskId, checkId: s.checkId, status: "matched" });
      assert.equal(error.source, undefined);
      stopped(s, states, error);
      return true;
    });
  });
});

for (const mode of ["local", "remote", "untrusted", "other-owner"]) test(`failure report: controller audit refusal provenance ${mode}`, async (t) => {
  await withHandoff(t, async ({ s, states, invoke, resume }) => {
    const run = s.f.sources.reports.get(s.taskId);
    run.id++;
    refuse(s, states);
    const reads = [];
    let rejection;
    const call = async () => {
      try { return await invoke(); }
      catch (error) {
        rejection = error;
        if (mode === "remote" || mode === "other-owner") throw new ControllerAuditRefusal({ deployment: s.f.config.deployment,
          ownerId: mode === "remote" ? states.get("gate").owner : s.f.config.deployment,
          taskId: s.taskId, checkId: s.checkId, candidateKey: s.key, cause: error.cause });
        if (mode === "untrusted") throw Object.assign(new Error("AUDIT_INVALID"),
          { audit: error.audit, readback: error.readback });
        throw error;
      }
    };
    await assert.rejects(resume(call, { ...s.f, github: { get: async (path) => {
      reads.push(path); return s.f.github.get(path);
    } } }), (error) => {
      if (mode === "untrusted" || mode === "other-owner") {
        assert.equal(error.message, "HANDOFF_UNCERTAIN");
        assert.equal(error.source, undefined);
        assert.equal(error.readback, undefined);
        return true;
      }
      assert.equal(error.message, "AUDIT_INVALID");
      assert.equal(error.source, "controller");
      assert.equal(error.cause.message, "CHECK_ID");
      assert.equal(error.rejection.cause, rejection.cause);
      assert.deepEqual(error.readback, { taskId: s.taskId, checkId: s.checkId, status: "matched" });
      assert.equal(s.view().jobs[s.key].conflict, s.taskId);
      stopped(s, states, error);
      return true;
    });
    assert.deepEqual(reads, []);
    assert.equal(s.books.gate.read()[s.key], undefined);
    await assert.rejects(resume(() => assert.fail("cached success")), /RETIRED/);
  }, { closed: true });
});

for (const fault of ["expired", "offline", "named"]) for (const unknown of [false, true])
test(`failure report: temporary audit ${fault}, transport unknown=${unknown}`, async (t) => {
  await withHandoff(t, async ({ s, states, invoke, resume }) => {
    const transport = new TransportUnknown();
    const authority = s.f.authority;
    const services = { ...s.f, authority: async (request) => {
      if (fault === "offline") throw new Error("AUTHORITY_OFFLINE");
      if (fault === "named") throw new Error("CHECKPOINT_BINDING");
      const { record } = await authority(request);
      record.expires_at = new Date(s.f.now() - 1).toISOString();
      return { record, signature: s.f.seal("witness", "checkpoint", record) };
    } };
    await assert.rejects(resume(async () => { await invoke(); if (unknown) throw transport; }, services), (error) => {
      if (unknown) assert.equal(error, transport);
      else assert.equal(error.message, { offline: "AUTHORITY_OFFLINE", named: "CHECKPOINT_BINDING", expired: "CHECKPOINT" }[fault]);
      assert.equal(error.audit, undefined);
      assert.equal(error.readback, undefined);
      assert.equal(error.freeze, undefined);
      return true;
    });
    assert.equal(s.books.gate.read()[s.key], undefined);
    assert.deepEqual([...states.values()].map((row) => row.action), Array(6).fill("abort"));
    s.unchanged();
  });
});

for (const unknown of [false, true]) test(`failure report: first control witness read fails, transport unknown=${unknown}`, async (t) => {
  await withHandoff(t, async ({ s, states, controlWitness, invoke, resume }) => {
    const transport = new TransportUnknown();
    const witnessError = new Error("CONTROL_OFFLINE");
    const head = controlWitness.head;
    const reads = [];
    let rejection;
    s.f.onApi = ({ method, path, value }) => {
      if (method === "GET" && path === "/check-runs/" + s.checkId) value.id++;
    };
    refuse(s, states);
    try {
      await assert.rejects(resume(async () => {
        await assert.rejects(invoke(), (error) => { rejection = error; return error.message === "REPORT_CONFLICT"; });
        controlWitness.head = () => { throw witnessError; };
        throw unknown ? transport : rejection;
      }, { ...s.f, github: { get: async (path) => { reads.push(path); return s.f.github.get(path); } } }), (error) => {
        assert.equal(error.message, "CONTROL_WITNESS_UNAVAILABLE");
        assert.equal(error.cause, unknown ? transport : rejection);
        assert.equal(error.reply.status, unknown ? "unknown" : "rejected");
        assert.equal(error.witness.cause, witnessError);
        assert.equal(error.registration.status, "unconfirmed");
        assert.equal(error.readback, undefined);
        assert.equal(error.freeze, undefined);
        stopped(s, states, error);
        return true;
      });
    } finally { controlWitness.head = head; }
    assert.deepEqual(reads, []);
    assert.equal(s.view().jobs[s.key].conflict, s.taskId);
  }, { closed: true });
});
