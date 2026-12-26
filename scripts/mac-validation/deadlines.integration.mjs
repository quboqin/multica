// Explicit slow integration run. All deadlines and Unix connections are
// real. Source, observed process, inventory and remote Checks are synthetic.
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { socketScenario } from "./socket-fixture.mjs";
import { exchange } from "./manager.mjs";

test("wall-clock disconnects with one original lease per isolated fixture", { timeout: 145000 }, async (t) => {
  const exercise = async (ms) => {
    const s = await socketScenario(t);
    const { run, lease, client, driver, view, f, server } = s;
    const started = performance.now();
    let done;
    const revoked = new Promise((resolve) => { done = resolve; });
    const destroy = driver.fenceAndDestroy;
    driver.fenceAndDestroy = async (...args) => {
      done();
      await sleep(ms);
      return destroy(...args);
    };
    if (ms < 30000) {
      // First connection probes the slot, the next one is the poll.
      server.once("connection", () => server.once("connection", (socket) => {
        revoked.then(() => socket.destroy());
      }));
    }
    const poll = run("tick");
    await revoked;
    const during = await exchange(client, "read", lease);
    assert.equal(during.state, "cleaning");
    assert.equal(during.first_reason, "TEST");
    assert.equal(during.observation.exit_code, 7);
    const { alerts } = await poll;
    const elapsed = performance.now() - started;
    assert.equal(alerts[0]?.code, "MANAGER_PENDING");
    if (ms < 30000) assert.ok(elapsed < 30000);
    else assert.ok(elapsed >= 29500 && elapsed < 32000);
    const pending = await run("tick");
    assert.equal(pending.alerts[0]?.code, "MANAGER_PENDING");
    assert.equal(view().slot, lease.task_id);
    assert.equal(s.entry().revoked.at, new Date(during.revoked_at).toISOString());
    await sleep(Math.max(0, ms + 250 - (Date.now() - during.revoked_at)));
    const end = await s.proof();
    assert.notEqual(end.nonce, during.nonce);
    assert.equal(end.revoked_at, during.revoked_at);
    assert.equal(end.state, ms > 120000 ? "quarantined" : "destroyed");
    if (end.cleanup) assert.ok(Date.parse(end.cleanup.verified_at) <= during.revoked_at + 120000);
    await run("tick");
    await run("tick");
    const { report, result } = s.entry();
    assert.equal(result.first_reason, "TEST");
    assert.equal(result.exit_code, 7);
    assert.equal(result.reason, ms > 120000 ? "CLEANUP" : "TEST");
    assert.equal(report?.conclusion, "failure");
    assert.equal(report.check_run_id, s.id);
    assert.equal(f.runs[0].conclusion, "failure");
    assert.equal(view().quarantine, ms > 120000);
    assert.equal(driver.starts, 1);
    assert.equal(driver.destroys, 1);
    t.diagnostic(JSON.stringify({ ms, elapsed: Math.round(elapsed), result: result.reason, idMatched: true }));
  };
  // The controller can miss the terminal frame entirely. After the 30s
  // poll timeout it sees only the provisional stop, then loses the socket
  // until its own 120s recovery budget has expired.
  const reconnect = async (passed) => {
    const s = await socketScenario(t, true);
    const { lease, driver, run, view, f } = s;
    const start = performance.now();
    const observe = driver.observe;
    driver.observe = async (key) => {
      if (passed) {
        const sample = await observe(key);
        sample.observation.exit_code = 0;
        return sample;
      }
      await sleep(20);
      throw new Error("PROBE");
    };
    const destroy = driver.fenceAndDestroy;
    driver.fenceAndDestroy = async (binding, removed) => {
      await sleep(33000);
      if (passed) return destroy(binding, removed);
      return { ...await destroy(binding, removed), exit: { binding, started_at: lease.issued_at,
        finished_at: lease.issued_at, observation: { execution: "started", exit_code: 7, signal: null }, timed_out: false } };
    };
    driver.auditInventory = async () => ["residue"];
    assert.equal((await run("tick")).alerts[0]?.code, "MANAGER_PENDING");
    const elapsed = performance.now() - start;
    assert.ok(elapsed >= 29500 && elapsed < 32000);
    assert.equal((await run("tick")).alerts[0]?.code, "MANAGER_PENDING");
    assert.equal(s.entry().first_reason, passed ? undefined : "SUPERVISOR");
    const at = Date.parse(s.entry().revoked.at);
    await new Promise((resolve) => s.server.close(resolve));
    await sleep(Math.max(0, at + 121000 - Date.now()));
    await run("tick");
    assert.equal(view().quarantine, true);
    assert.equal(s.entry().failureProof, "pending");
    assert.equal(s.entry().report, undefined);
    await s.reopen();
    const end = await s.proof();
    assert.equal(end.revoked_at, at);
    assert.equal(end.state, "quarantined");
    assert.equal(end.first_reason, passed ? "PASS" : "TEST");
    await run("tick");
    const { result, report } = s.entry();
    assert.deepEqual([result.first_reason, result.exit_code, result.finished_at],
      [passed ? "CLEANUP" : "TEST", passed ? 0 : 7, end.finished_at]);
    assert.equal(report?.check_run_id, s.id);
    assert.equal(report.conclusion, "failure");
    assert.equal(view().quarantine, true);
    assert.equal(f.runs.length, 1);
    assert.equal(driver.starts, 1);
    t.diagnostic(JSON.stringify({ passed, reconnect: Date.now() - at, elapsed: Math.round(elapsed), result: result.reason, idMatched: true }));
  };
  const outcomes = await Promise.allSettled([exercise(700), exercise(33000), exercise(121000), reconnect(false), reconnect(true)]);
  for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
});
