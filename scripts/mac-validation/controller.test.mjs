import test from "node:test";
import assert from "node:assert/strict";
import { audit, statistics } from "./controller.mjs";
import { limits } from "./policy.mjs";
import { fixture, head, next } from "./fixture.mjs";

test("fresh leases run serially, a test failure still allows the other slot user to run", async () => {
  const f = fixture();
  const job = await f.submit();
  f.onManager = (op, r) => { if (op === "poll" && r.receipt.cwd === ".") r.receipt.exit_code = 1; };
  await f.step();
  await f.step();
  await f.step();
  assert.deepEqual(f.calls, ["prepare", "execute", "poll", "prepare", "execute", "poll"]);
  assert.deepEqual(statistics(f.state).map((a) => a.reason), ["TEST", "PASS"]);
  assert.notEqual(job.history.install[0].lease.lease_digest, job.history.processtree[0].lease.lease_digest);
  assert.deepEqual(f.runs.map((r) => r.conclusion), ["failure", "success"]);
  await assert.rejects(audit(job, f));
});

test("a missing executor never starts, never has an exit code and never counts as skipped", async () => {
  for (const absent of [false, true]) {
    const f = fixture();
    if (absent) f.manager = null;
    else f.onManager = (op, r) => Object.assign(r, { state: "unavailable", allocated: false });
    const job = await f.submit();
    await f.step();
    await f.step(limits.queue);
    for (const item of statistics(f.state)) {
      assert.equal(item.exit_code, null);
      assert.equal(item.reason, "NO_EXECUTOR");
    }
    assert.ok(!f.calls.includes("execute"));
    assert.deepEqual(f.runs.map((r) => r.conclusion), ["action_required", "action_required"]);
    await assert.rejects(audit(job, f));
  }
});

test("identity or reporting failure, wrong app, stale head and ambiguous creates cannot start work", async () => {
  for (const change of [
    (f) => { f.github.write = null; }, (f) => { f.pull.head.sha = next; },
    (f) => { f.onApi = ({ method }) => { if (method === "POST") f.pull.head.sha = next; }; },
    (f) => { f.onApi = ({ method }) => { if (method === "POST") f.runs.at(-1).app.id = 15368; }; },
    (f) => { f.onApi = ({ method }) => { if (method === "POST") { f.runs.pop(); throw new Error("lost"); } }; },
  ]) {
    const f = fixture();
    const job = await f.submit();
    change(f);
    assert.ok((await f.step()).length);
    await f.step();
    assert.equal(f.calls.length, 0);
    assert.ok(f.requests.filter(({ method }) => method === "POST").length <= 2);
    await assert.rejects(audit(job, f));
  }
});

test("lost POST and PATCH acknowledgments reconcile without another creation or execution", async () => {
  const f = fixture(["scripts/install.sh"]);
  const job = await f.submit();
  f.onApi = ({ method }) => { if (method !== "GET") throw new Error("lost"); };
  await f.step();
  await f.step();
  assert.deepEqual((await audit(job, f)).map((r) => r.conclusion), ["success", "skipped"]);
  assert.equal(f.runs.length, 2);
  assert.equal(f.calls.filter((v) => v === "execute").length, 1);
  assert.equal(job.history.processtree[0].lease, undefined);
});

test("no execution before fresh offline guest, pinned tools and isolation are attested", async () => {
  for (const change of [{ go_version: "1.27.5" }, { os: "linux" }, { arch: "amd64" }, { offline: false },
    { private_user: false }, { fresh: false }, { no_credentials: false }, { no_shares: false }, { bsd_tools: false }]) {
    const f = fixture();
    Object.assign(f.isolation, change);
    await f.submit();
    await f.step();
    assert.deepEqual(f.calls, ["prepare", "destroy", "prepare", "destroy"]);
    assert.ok(statistics(f.state).every((e) => e.reason === "ISOLATION" && e.exit_code === null));
  }
});

for (const [name, change, outcome] of [
  ["no receipt", (r) => { delete r.receipt; }, "MISSING"],
  ["wrong SHA", (r) => { r.receipt.tested_sha = next; }, "MISSING"],
  ["command substitution", (r) => { r.receipt.argv = ["true"]; }, "MISSING"],
  ["unexpected fields", (r) => { r.receipt.stdout = "private"; }, "MISSING"],
  ["old lease", (r) => { r.receipt.lease_digest = "a".repeat(64); }, "MISSING"],
  ["old generation", (r) => { r.receipt.generation = 0; }, "MISSING"],
  ["missing round", (r) => { r.receipt.cases.TestCombinedOutputKillsDescendantsHoldingOutput = 2; }, "TEST"],
  ["skips", (r) => { r.receipt.cases.skipped = 1; }, "TEST"],
  ["signal", (r) => { r.receipt.exit_code = null; r.receipt.signal = 9; }, "TEST"],
  ["contradictory exit and signal", (r) => { r.receipt.signal = 9; }, "MISSING"],
  ["timeout", (r) => { r.receipt.timed_out = true; }, "TIMEOUT"],
  ["unknown cleanup", (r) => { delete r.cleanup; }, "CLEANUP"],
  ["residue", (r) => { r.cleanup.no_residue = false; }, "CLEANUP"],
]) test("rejects " + name, async () => {
  const f = fixture(["server/internal/daemon/processtree/run.go"]);
  const job = await f.submit();
  f.onManager = (operation, reply) => { if (operation === "poll") change(reply); };
  await f.step();
  await f.step();
  assert.equal(job.history.processtree[0].result.reason, outcome);
  assert.equal(f.state.quarantine, outcome === "CLEANUP");
  await assert.rejects(audit(job, f));
  assert.equal(JSON.stringify(f.state).includes('"stdout"'), false);
});

test("unconfirmed destruction quarantines the slot even with a zero exit", async () => {
  const f = fixture();
  await f.submit();
  await f.step();
  f.onManager = (op) => { if (op === "destroy") throw new Error("unreachable"); };
  await f.step(limits.heartbeat);
  await f.step(limits.destroy);
  assert.equal(f.state.quarantine, true);
  assert.equal(statistics(f.state)[0].reason, "CLEANUP");
  assert.equal(f.calls.filter((v) => v === "execute").length, 1);
});

test("lost heartbeat revokes a lease; only an authorized new generation may recover", async () => {
  const f = fixture(["scripts/install.sh"]);
  const job = await f.submit();
  await f.step();
  const first = job.history.install[0];
  await f.step(limits.heartbeat);
  assert.equal(first.result.reason, "MISSING");
  assert.ok(!f.calls.includes("poll"));
  await assert.rejects(f.control("retry", first.plan.task_id, next));
  await f.control("retry", first.plan.task_id, head);
  await assert.rejects(f.control("retry", first.plan.task_id, head));
  await f.step();
  await f.step();
  assert.equal(first.report.conclusion, "failure");
  assert.equal(job.history.install[1].report.conclusion, "success");
  assert.notEqual(first.lease.lease_digest, job.history.install[1].lease.lease_digest);
  assert.equal((await audit(job, f))[0].conclusion, "success");
});

test("authorized cancellation, hard timeout and interrupted dispatch always revoke the lease", async () => {
  for (const [mode, reason] of [["cancel", "CANCELLED"], ["timeout", "TIMEOUT"], ["crash", "MISSING"]]) {
    const f = fixture(["scripts/install.sh"]);
    const job = await f.submit();
    const entry = job.history.install[0];
    await f.step();
    if (mode === "cancel") await f.control("cancel", entry.plan.task_id);
    if (mode === "crash") delete entry.dispatched;
    await f.step(mode === "timeout" ? limits.run : 1000);
    assert.equal(entry.result.reason, reason);
    assert.equal(f.calls.at(-1), "destroy");
    await assert.rejects(audit(job, f));
  }
});

test("a stale head after execution cannot be reported or audited", async () => {
  const f = fixture(["scripts/install.sh"]);
  const job = await f.submit();
  await f.step();
  f.pull.head.sha = next;
  await f.step();
  assert.equal(f.runs[0].status, "in_progress");
  await assert.rejects(audit(job, f));
});

test("lost checks write retries only the verified receipt and audit catches changed proof", async () => {
  const f = fixture(["scripts/install.sh"]);
  const job = await f.submit();
  await f.step();
  const write = f.github.write;
  f.github.write = null;
  assert.equal((await f.step())[0].code, "UNREPORTED");
  const first = job.history.install[0].result;
  f.github.write = write;
  await f.step();
  assert.deepEqual(f.calls, ["prepare", "execute", "poll"]);
  assert.equal(job.history.install[0].result, first);
  await audit(job, f);
  const out = f.runs[0].output;
  out.summary = JSON.stringify({ ...JSON.parse(out.summary), receipt_digest: "f".repeat(64) });
  await assert.rejects(audit(job, f), /READBACK/);
});
