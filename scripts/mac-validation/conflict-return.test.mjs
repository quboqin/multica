import test from "node:test";
import assert from "node:assert/strict";
import { withHandoff } from "./handoff-fixture.mjs";
import { TransportUnknown } from "./evidence.mjs";
import { digest, scopes, task } from "./policy.mjs";
import { validateJob } from "./store.mjs";

function wrongCheck(s, reads) {
  return { ...s.f, github: { get: async (path) => {
    reads.push(path);
    const value = await s.f.github.get(path);
    return path.startsWith("/check-runs/") ? { ...value, id: value.id + 1 } : value;
  } } };
}

test("conflict return: confirmed target conflict survives a refused withdrawal", async (t) => {
  await withHandoff(t, async ({ s, states, invoke, resume }) => {
    const transport = new TransportUnknown();
    const reads = [];
    s.supervision.abort = (role, owner) => {
      if (role === "gate") return false;
      states.set(role, { action: "abort", owner });
      return true;
    };
    await assert.rejects(resume(async () => { await invoke(); throw transport; }, wrongCheck(s, reads)), (error) => {
      assert.equal(error.message, "REPORT_CONFLICT");
      assert.equal(error.cause, transport);
      assert.deepEqual(error.readback, { taskId: s.taskId, checkId: s.checkId });
      assert.equal(error.rollback.withdrawals.find((row) => row.role === "gate").status, "refused");
      assert.equal(error.rollback.withdrawals.length, 6);
      assert.equal(new Set(error.rollback.withdrawals.map((row) => row.ownerId)).size, 1);
      assert.equal(error.rollback.withdrawals.filter((row) => row.status === "confirmed").length, 5);
      return true;
    });
    assert.deepEqual(reads, ["/check-runs/" + s.checkId]);
    assert.equal(s.books.gate.read()[s.key].conflict, true);
    assert.ok([...states.values()].every((row) => row.action !== "activate"));
    assert.equal(states.get("gate").action, "freeze");
    await assert.rejects(resume(() => assert.fail("cached success")), /RETIRED/);
    s.unchanged();
  });
});

test("conflict return: close failure and unknown withdrawal cannot erase target evidence", async (t) => {
  await withHandoff(t, async ({ s, states, leases, invoke, resume }) => {
    const transport = new TransportUnknown();
    const lostWithdrawal = new TransportUnknown();
    const closeFailure = new Error("CLOSE_FAILED");
    const reads = [];
    const attempts = [];
    const close = leases.channel.close;
    leases.channel.close = () => { leases.channel.close = close; close(); throw closeFailure; };
    s.supervision.abort = (role, ownerId) => {
      attempts.push({ role, ownerId });
      if (role === "approvals") return false;
      if (role === "reporter") return undefined;
      states.set(role, { action: "abort", owner: ownerId });
      if (role === "gate") throw lostWithdrawal;
      return true;
    };
    await assert.rejects(resume(async () => { await invoke(); throw transport; }, wrongCheck(s, reads)), (error) => {
      assert.equal(error.message, "REPORT_CONFLICT");
      assert.equal(error.cause, transport);
      assert.deepEqual(error.readback, { taskId: s.taskId, checkId: s.checkId });
      const { ownerId, handles, withdrawals } = error.rollback;
      assert.deepEqual(attempts, ["gate", "approvals", "channel", "controller", "reporter", "intake"]
        .map((role) => ({ role, ownerId })));
      assert.deepEqual(handles.map((row) => row.role), ["supervisor", "channel", "approvals", "gate"]);
      assert.ok(handles.every((row) => row.ownerId === ownerId));
      assert.deepEqual(handles.map((row) => row.status), ["closed", "unknown", "closed", "closed"]);
      assert.equal(handles[1].cause, closeFailure);
      assert.deepEqual(withdrawals.map((row) => row.status),
        ["unknown", "refused", "confirmed", "confirmed", "unknown", "confirmed"]);
      assert.equal(withdrawals[0].cause, lostWithdrawal);
      assert.equal(states.get("gate").action, "abort");
      assert.equal(states.get("approvals").action, "freeze");
      return true;
    });
    assert.deepEqual(reads, ["/check-runs/" + s.checkId]);
    assert.equal(s.books.gate.read()[s.key].conflict, true);
    assert.ok([...states.values()].every((row) => row.action !== "activate"));
    await assert.rejects(resume(() => assert.fail("cached success")), /RETIRED/);
    s.unchanged();
  });
});

for (const unknown of [true, false]) test(`conflict return: another history conflict before target GET is a ledger failure, transport unknown=${unknown}`, async (t) => {
  let armed = false;
  let injected = false;
  let config;
  let keys;
  await withHandoff(t, async ({ s, states, invoke, resume }) => {
    ({ config, keys } = s.f);
    const transport = new TransportUnknown();
    const reads = [];
    await assert.rejects(resume(async () => {
      await invoke();
      armed = true;
      if (unknown) throw transport;
    }, wrongCheck(s, reads)), (error) => {
      assert.equal(error.message, "LEDGER_INVALID");
      assert.equal(error.cause.message, "REPORT_CONFLICT");
      assert.equal(error.transport, unknown ? transport : undefined);
      assert.equal(error.readback, undefined);
      return true;
    });
    assert.equal(injected, true);
    assert.deepEqual(reads, []);
    assert.equal(s.books.gate.read()[s.key], undefined);
    assert.deepEqual([...states.values()].map((row) => row.action), Array(6).fill("abort"));
    await assert.rejects(resume(() => assert.fail("cached success")), /RETIRED/);
    s.unchanged();
  }, { readback(state) {
    if (!armed) return state;
    const other = structuredClone(Object.values(state.jobs)[0]);
    other.candidate.request = digest("unrelated history");
    other.key = digest(other.candidate);
    delete other.grant;
    delete other.revocation;
    other.approved = false;
    other.history = Object.fromEntries(scopes.map((scope) => {
      const { queued_at, expires_at } = other.history[scope][0];
      return [scope, [{ plan: task(other.candidate, scope, 1), queued_at, expires_at }]];
    }));
    validateJob(other, config, keys);
    other.history.processtree[0].conflict = true;
    assert.throws(() => validateJob(other, config, keys), /^Error: REPORT_CONFLICT$/);
    injected = true;
    return { ...state, jobs: { ...state.jobs, [other.key]: other } };
  } });
});
