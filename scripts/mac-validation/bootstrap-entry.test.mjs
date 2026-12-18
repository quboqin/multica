import test from "node:test";
import assert from "node:assert/strict";
import { formatBootstrapFailure } from "../mac-validation-bootstrap.mjs";

const deployment = "a".repeat(64);
const taskId = "b".repeat(64);
const candidateKey = "c".repeat(64);
const ownerId = "d".repeat(64);

test("deployment entry preserves a bindable controller refusal", () => {
  const error = new Error("AUDIT_INVALID");
  Object.assign(error, {
    cause: "CHECKPOINT_BINDING",
    source: "controller",
    stage: "report",
    controller: { ownerId, candidateKey },
    audit: { candidateKey },
    readback: { taskId, checkId: 17, status: "matched" },
    freeze: { status: "unknown" },
    registration: { status: "confirmed" },
    rollback: { ownerId, withdrawals: [{ role: "controller", status: "confirmed", ownerId },
      { role: "attacker", status: "confirmed" }] },
  });

  assert.deepEqual(formatBootstrapFailure(error, { deployment, role: "controller" }), {
    schema: 1,
    status: "rejected",
    code: "AUDIT_INVALID",
    source: "controller",
    stage: "report",
    deployment,
    owner_id: ownerId,
    task_id: taskId,
    check_id: 17,
    candidate_key: candidateKey,
    readback: { status: "matched" },
    freeze: { status: "unknown" },
    registration: { status: "confirmed" },
    rollback: { owner_id: ownerId, withdrawals: [{ role: "controller", status: "confirmed" }] },
    reason: "CHECKPOINT_BINDING",
  });
});

test("deployment entry leaves unbound ownership and state unconfirmed", () => {
  const error = new Error("AUDIT_INVALID");
  Object.assign(error, {
    audit: { candidateKey },
    readback: { taskId, checkId: 23, status: "matched" },
  });

  assert.deepEqual(formatBootstrapFailure(error, { deployment, role: "controller" }), {
    schema: 1,
    status: "rejected",
    code: "AUDIT_INVALID",
    source: "controller",
    stage: "audit",
    deployment,
    owner_id: null,
    task_id: taskId,
    check_id: 23,
    candidate_key: candidateKey,
    readback: { status: "matched" },
    freeze: { status: "unconfirmed" },
    registration: { status: "unconfirmed" },
    rollback: { owner_id: null, withdrawals: [] },
  });
});

test("deployment entry refuses generic or malformed failures", () => {
  assert.equal(formatBootstrapFailure(new Error("BOOT_DENIED"), { deployment, role: "controller" }), null);

  const malformed = new Error("AUDIT_INVALID");
  Object.assign(malformed, { audit: { candidateKey: "secret" }, readback: { taskId, checkId: 1 }, cause: "DO_NOT_LEAK" });
  assert.equal(formatBootstrapFailure(malformed, { deployment, role: "controller" }), null);
  assert.equal(formatBootstrapFailure(new Error("AUDIT_INVALID"), { deployment, role: "reporter" }), null);
});
