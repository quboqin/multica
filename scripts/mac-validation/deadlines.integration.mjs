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
  const outcomes = await Promise.allSettled([700, 33000, 121000].map(exercise));
  for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
});
