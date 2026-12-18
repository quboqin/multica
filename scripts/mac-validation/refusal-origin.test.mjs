import test from "node:test";
import assert from "node:assert/strict";
import { withHandoff } from "./handoff-fixture.mjs";
import { readClosed } from "./checks.mjs";

function refuse(s, states) {
  const attempts = [];
  s.supervision.abort = (role, owner) => {
    attempts.push({ role, owner });
    if (role === "reporter") return false;
    states.set(role, { action: "abort", owner });
    return true;
  };
  return attempts;
}

function owned(states, attempts) {
  assert.equal(attempts.length, 6);
  assert.equal(new Set(attempts.map((row) => row.role)).size, 6);
  const owners = new Set([...states.values()].map((row) => row.owner));
  assert.equal(owners.size, 1);
  assert.ok(attempts.every((row) => owners.has(row.owner)));
}

function wrongReport(s, field) {
  const authority = s.f.authority;
  s.f.authority = async (request) => {
    const { record } = await authority(request);
    if (request.purpose === "report") record[field] = "wrong binding";
    return { record, signature: s.f.seal("witness", "checkpoint", record) };
  };
}

for (const field of ["target", "purpose"]) test(`refusal origin: open gate report ${field} failure retains controller stage and original`, async (t) => {
  await withHandoff(t, async ({ s, states, resume }) => {
    wrongReport(s, field);
    const attempts = refuse(s, states);
    await assert.rejects(resume(), (error) => {
      assert.equal(error.message, "AUDIT_INVALID");
      assert.equal(error.source, "controller");
      assert.equal(error.stage, "report");
      assert.equal(error.cause.message, "CHECKPOINT_BINDING");
      assert.deepEqual(error.readback, { taskId: s.taskId, checkId: s.checkId, status: "matched" });
      assert.equal(error.rollback.withdrawals.find((row) => row.role === "reporter").status, "refused");
      return true;
    });
    assert.equal(s.view().jobs[s.key].conflict, s.taskId);
    assert.equal(s.books.gate.read()[s.key].conflict, true);
    assert.ok([...states.values()].every((row) => row.action !== "activate"));
    owned(states, attempts);
    assert.equal(s.reads().filter((path) => path === "/check-runs/" + s.checkId).length, 1);
    await assert.rejects(resume(() => assert.fail("cached success")), /RETIRED/);
    s.unchanged();
  });
});

for (const forwarded of [false, true]) test(`refusal origin: previous controller refusal is not current evidence, internal forward=${forwarded}`, async (t) => {
  let previous;
  let target;
  await withHandoff(t, async ({ s, invoke, resume }) => {
    s.f.sources.reports.get(s.taskId).id++;
    target = [s.taskId, s.checkId];
    await assert.rejects(resume(async () => {
      try { await invoke(); }
      catch (error) { previous = error; throw error; }
    }), /AUDIT_INVALID/);
    assert.equal(previous.message, "AUDIT_INVALID");
  }, { closed: true });
  await withHandoff(t, async ({ s, states, invoke, resume }) => {
    assert.deepEqual([s.taskId, s.checkId], target);
    const attempts = refuse(s, states);
    if (forwarded) s.f.git.pullRefs = () => { throw previous; };
    await assert.rejects(resume(forwarded ? invoke : async () => { throw previous; }), (error) => {
      assert.equal(error.source, undefined);
      assert.equal(error.readback, undefined);
      assert.equal(error.message, forwarded ? "AUDIT_UNVERIFIED" : "HANDOFF_UNCERTAIN");
      if (forwarded) {
        assert.equal(error.original.message, "AUDIT_UNVERIFIED");
        assert.equal(error.audit, undefined);
        assert.equal(error.rollback.withdrawals.length, 6);
      }
      return true;
    });
    assert.ok([...states.values()].every((row) => row.action !== "activate"));
    owned(states, attempts);
    await assert.rejects(resume(() => assert.fail("cached success")), /RETIRED/);
    s.unchanged();
  }, { closed: true });
});

test("refusal origin: another reader in this callback is not controller provenance", async (t) => {
  await withHandoff(t, async ({ s, states, resume }) => {
    const attempts = refuse(s, states);
    const authority = s.f.authority;
    await assert.rejects(resume(async () => readClosed({ ...s.f,
      sequence: () => s.view().sequence,
      authority: async (request) => {
        const { record } = await authority(request);
        record.target = "wrong binding";
        return { record, signature: s.f.seal("witness", "checkpoint", record) };
      },
    }, structuredClone(s.history()[0]))), (error) => {
      assert.equal(error.source, undefined);
      assert.equal(error.readback, undefined);
      assert.equal(error.message, "HANDOFF_UNCERTAIN");
      return true;
    });
    assert.ok([...states.values()].every((row) => row.action !== "activate"));
    owned(states, attempts);
    await assert.rejects(resume(() => assert.fail("cached success")), /RETIRED/);
    s.unchanged();
  }, { closed: true });
});

for (const fault of ["expired", "offline", "named"]) test(`refusal origin: open report ${fault} is not bound audit evidence`, async (t) => {
  await withHandoff(t, async ({ s, states, resume }) => {
    const authority = s.f.authority;
    s.f.authority = async (request) => {
      if (request.purpose !== "report") return authority(request);
      if (fault === "offline") throw new Error("AUTHORITY_OFFLINE");
      if (fault === "named") throw new Error("CHECKPOINT_BINDING");
      const { record } = await authority(request);
      record.expires_at = new Date(s.f.now() - 1).toISOString();
      return { record, signature: s.f.seal("witness", "checkpoint", record) };
    };
    await assert.rejects(resume(), (error) => {
      assert.equal(error.message, { expired: "CHECKPOINT", offline: "AUTHORITY_OFFLINE", named: "CHECKPOINT_BINDING" }[fault]);
      assert.equal(error.source, undefined);
      assert.equal(error.readback, undefined);
      assert.equal(error.audit, undefined);
      return true;
    });
    assert.equal(s.view().jobs[s.key].conflict, undefined);
    assert.equal(s.books.gate.read()[s.key].conflict, undefined);
    assert.deepEqual([...states.values()].map((row) => row.action), Array(6).fill("abort"));
    s.unchanged();
  });
});

test("refusal origin: actual open gate Check mismatch remains independent Check conflict", async (t) => {
  await withHandoff(t, async ({ s, states, resume }) => {
    s.f.onApi = ({ method, path, value }) => {
      if (method === "GET" && path === "/check-runs/" + s.checkId) value.id++;
    };
    const attempts = refuse(s, states);
    await assert.rejects(resume(), (error) => {
      assert.equal(error.message, "REPORT_CONFLICT");
      assert.equal(error.source, undefined);
      assert.equal(error.audit, undefined);
      assert.deepEqual(error.readback, { taskId: s.taskId, checkId: s.checkId });
      assert.equal(error.freeze.status, "confirmed");
      assert.equal(error.rollback.withdrawals.find((row) => row.role === "reporter").status, "refused");
      return true;
    });
    assert.equal(s.view().jobs[s.key].conflict, s.taskId);
    assert.equal(s.books.gate.read()[s.key].conflict, true);
    owned(states, attempts);
    assert.ok([...states.values()].every((row) => row.action !== "activate"));
    s.unchanged();
  });
});
