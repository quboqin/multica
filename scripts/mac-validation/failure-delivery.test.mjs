import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { withHandoff } from "./handoff-fixture.mjs";
import { scenario, loseReadback } from "./succession-fixture.mjs";
import { ControllerAuditRefusal, TransportUnknown } from "./evidence.mjs";
import { readClosed } from "./checks.mjs";
import { digest } from "./policy.mjs";

const manifest = { roles: Object.fromEntries(["controller", "reporter", "intake", "manager", "verifier", "guest", "mirror"]
  .map((role, i) => [role, { uid: 61298 + i }])) };

for (const fault of ["controller", "gate", "readback", "none"]) test(`failure delivery: independent controller, ${fault}`, async (t) => {
  await withHandoff(t, async ({ s, states, resume }) => {
    s.supervision.abort = (role, owner) => {
      if (role === "reporter") return false;
      states.set(role, { action: "abort", owner });
      return true;
    };
    const nonce = randomUUID();
    let raw;
    await assert.rejects(resume(async () => {
      const child = spawnSync(process.execPath, ["--experimental-test-module-mocks",
        fileURLToPath(new URL("./controller-process.integration.mjs", import.meta.url)), fault, nonce],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe", "pipe"], timeout: 15_000 });
      assert.equal(child.status, 0, "independent controller harness failed");
      raw = JSON.parse(child.output[3]);
      assert.equal(raw.nonce, nonce);
      assert.equal(raw.pid, child.pid);
      assert.notEqual(raw.pid, process.pid);
      assert.equal(raw.taskId, s.taskId);
      assert.equal(raw.checkId, s.checkId);
      assert.equal(raw.message, "AUDIT_INVALID");
      assert.equal(raw.stage, "report");
      assert.equal(raw.source, "controller");
      assert.equal(raw.cause.message, "CHECKPOINT_BINDING");
      assert.equal(raw.readback.status, "matched");
      assert.equal(raw.freeze.status, fault === "gate" ? "unknown" : "confirmed");
      throw new ControllerAuditRefusal({ ...raw, ownerId: states.get("gate").owner });
    }), (error) => {
      assert.equal(error.message, "AUDIT_INVALID");
      assert.equal(error.source, "controller");
      assert.equal(error.cause.message, "CHECKPOINT_BINDING");
      assert.equal(error.registration.status, fault === "none" ? "confirmed" : "unknown");
      assert.equal(error.freeze.status, fault === "gate" ? "unknown" : "confirmed");
      assert.equal(error.stage, "report");
      assert.equal(error.rollback.withdrawals.find((row) => row.role === "reporter").status, "refused");
      return true;
    });
    assert.ok([...states.values()].every((row) => row.action !== "activate"));
    assert.equal(errorOwner(states), states.get("gate").owner);
    await assert.rejects(resume(() => assert.fail("cached success")), /RETIRED/);
    s.unchanged();
  }, { deployment: digest(manifest) });
});

function errorOwner(states) {
  const owners = new Set([...states.values()].map((row) => row.owner));
  assert.equal(owners.size, 1);
  return [...owners][0];
}

for (const unknown of [false, true]) test(`failure delivery: wrapped authority refusal, transport unknown=${unknown}`, async (t) => {
  await withHandoff(t, async ({ s, invoke, resume }) => {
    const transport = new TransportUnknown();
    let old;
    const authority = s.f.authority;
    await assert.rejects(resume(async () => {
      await invoke();
      await assert.rejects(readClosed({ ...s.f, sequence: () => s.view().sequence, authority: async (request) => {
        const { record } = await authority(request);
        record.target = "wrong binding";
        return { record, signature: s.f.seal("witness", "checkpoint", record) };
      } }, structuredClone(s.history()[0])), (error) => { old = error; return true; });
      s.f.authority = async () => { throw old; };
      if (unknown) throw transport;
    }, { ...s.f, authority: async (request) => s.f.authority(request) }), (error) => {
      assert.equal(error.message, "AUDIT_UNVERIFIED");
      assert.equal(error.transport, unknown ? transport : undefined);
      assert.equal(error.cause.cause, old);
      assert.equal(error.readback.status, "matched");
      assert.equal(error.audit.status, "unconfirmed");
      assert.equal(error.rollback.withdrawals.length, 6);
      return true;
    });
    s.unchanged();
  });
});

for (const fault of ["commit", "readback", "gate", "none"]) test(`failure delivery: tick returns conflict despite ${fault}`, async (t) => {
  const s = await scenario(t);
  s.deliver(s.f.envelope("control"));
  await s.run("drain");
  const other = Object.values(s.view().jobs).find((job) => job.key !== s.key);
  s.hold();
  const authority = s.f.authority;
  s.f.authority = async (request) => {
    const { record } = await authority(request);
    if (request.purpose === "report") record.target = "wrong binding";
    return { record, signature: s.f.seal("witness", "checkpoint", record) };
  };
  if (fault === "commit") {
    const commit = s.c.witness.commit;
    s.c.witness.commit = (...args) => {
      if (JSON.parse(args[3]).state.jobs[s.key].conflict) throw new Error("SAVE_FAILED_PRIVATE_DETAIL");
      return commit(...args);
    };
  }
  if (fault === "readback") loseReadback(s.c.witness, (state) => state.jobs[s.key]?.conflict);
  if (fault === "gate") {
    loseReadback(s.books.gate.witness, (state) => state[s.key]?.conflict);
    const commit = s.c.witness.commit;
    s.c.witness.commit = (...args) => { s.f.gate.status(s.key); return commit(...args); };
  }
  const result = await s.run("tick");
  const alert = result.alerts.find((row) => row.code === "REPORT_CONFLICT");
  assert.equal(alert.reason, "CHECKPOINT_BINDING");
  assert.equal(alert.freeze.status, fault === "gate" ? "unknown" : "confirmed");
  assert.equal(alert.registration.status, fault === "none" ? "confirmed" : "unknown");
  assert.equal(alert.audit_code, "AUDIT_INVALID");
  assert.ok(!JSON.stringify(result).includes("PRIVATE_DETAIL"));
  assert.deepEqual(s.view().jobs[other.key], other);
  s.unchanged();
});
