import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { directory, entrypoint, fixture, head } from "./fixture.mjs";
import { authorizations, witnessStore } from "./evidence.mjs";
import { reportGate } from "./checks.mjs";
import { receive } from "./intake.mjs";
import { journal } from "./journal.mjs";
import { digest } from "./policy.mjs";

for (const point of ["complete", "register"]) {
  test("C1/A1: gate save loses only the predecessor read at " + point, async (t) => {
    const { f, c, run, deliver, view } = await entrypoint(t, fixture());
    const { approvals, channel } = f.sources;
    let db, grants;
    function close() {
      db?.close();
      grants?.close();
      db = grants = undefined;
    }
    t.after(close);
    const root = directory(t);
    const records = directory(t);
    const witness = witnessStore(records, f.config.deployment, "gate");
    const approvalRoot = directory(t);
    const approvalWitness = witnessStore(directory(t), f.config.deployment, "approvals");
    function open(initial = false) {
      db = journal(root, "gate", witness, initial ? {} : undefined);
      f.gate = reportGate(db, f.now);
      grants = journal(approvalRoot, "approvals", approvalWitness, initial ? {} : undefined);
      Object.assign(approvals, authorizations(grants, f.config, f.keys, f.gate.registerRetry));
      c.settle = approvals.settle;
    }
    open(true);
    const job = () => Object.values(view().jobs)[0];
    const history = () => job().history.processtree;
    deliver(f.envelope());
    await run("drain");
    await run("tick");
    await run("tick");
    await run("tick");
    assert.equal(job().history.install[0].report.conclusion, "success");
    f.onManager = (op, r) => { if (op === "poll") r.receipt.exit_code = 7; };
    await run("tick");
    await run("tick");
    const [old] = history();
    const { task_id: task, candidate_key: key } = old.plan;
    assert.equal(old.report.conclusion, "failure");
    assert.ok(old.result.cleanup_digest);
    const retry = () => f.envelope("control", { action: "retry", subject: task, sha: head });
    const early = retry();
    const id = early.delivery;
    const at = f.now();
    const identity = digest(receive(early, f.config, f.keys, at));
    const writes = () => f.requests.filter((r) => r.method !== "GET").length;
    const reads = () => f.requests.filter((r) => r.method === "GET" && r.path === "/check-runs/" + old.check_run_id).length;
    const count = writes();
    const before = reads();
    const starts = () => f.calls.filter((op) => op === "execute").length;
    const executed = starts();

    // Seed an outstanding read for the persisted failure. Only the gate
    // witness fails, after the in-memory change but before replacing the file.
    f.gate.begin(key, task, view().sequence);
    assert.equal(f.gate.status(key).task, task);
    const file = () => readFileSync(join(root, "gate.json"), "utf8");
    const original = file();
    const read = witness.head;
    const prior = read("gate");
    assert.equal(prior, digest(["gate", original]));
    assert.equal(JSON.parse(original).state[key].task, task);
    const closing = point === "complete";
    let successful = 0;
    let failed = 0;
    witness.head = (name) => {
      if (closing ? !db.state[key] : db.state.retries?.[digest(id)]) {
        witness.head = read;
        failed++;
        throw new Error("OFFLINE");
      }
      successful++;
      return read(name);
    };
    if (closing) {
      const { alerts } = await run("tick");
      assert.ok(alerts.some((a) => a.code === "UNREPORTED"));
      assert.equal(reads(), before + 1);
    } else assert.throws(() => deliver(early), /OFFLINE/);
    assert.ok(successful > 0);
    assert.equal(failed, 1);
    assert.equal(file(), original);
    assert.equal(read("gate"), prior);
    assert.equal(Boolean(db.state[key]), !closing);
    assert.equal(Boolean(db.state.retries?.[digest(id)]), !closing);
    assert.equal(approvals.lookup(id), undefined);
    assert.equal(channel.highWater(), 1);

    // Attempt registration on the very same writer before reopening it.
    const current = db.current();
    let failure;
    try { deliver(early); } catch (error) { failure = error; }
    const saved = JSON.parse(file()).state;
    t.diagnostic("C1 " + JSON.stringify({ point, current, accepted: !failure, held: !!saved[key],
      gate: saved.retries?.[digest(id)]?.pending ?? null, grant: approvals.lookup(id)?.reportPending ?? null,
      sequence: channel.highWater() }));
    assert.equal(failure?.message, "GATE");
    assert.equal(current, false);
    assert.throws(() => f.gate.status(key), /GATE/);
    assert.throws(() => f.gate.retryPending(id, identity), /GATE/);
    assert.throws(() => f.gate.complete(key, task), /GATE/);
    assert.throws(db.save, /ROLLBACK/);
    assert.equal(file(), original);
    assert.equal(read("gate"), prior);
    close();

    // Recover only the witnessed state. Redeliver while still held,
    // then transfer the sole writer to a separate process for completion.
    open();
    assert.equal(f.gate.status(key).task, task);
    assert.equal(approvals.lookup(id), undefined);
    assert.equal(channel.highWater(), 1);
    deliver(early);
    const intent = approvals.lookup(id);
    assert.equal(digest(intent.request), identity);
    assert.equal(intent.reportPending, true);
    assert.equal(f.gate.retryPending(id, identity), true);
    close();
    completeInChild(root, records, key, task);
    open();
    assert.equal(f.gate.status(key), null);
    assert.equal(f.gate.retryPending(id, identity), true);
    assert.deepEqual(approvals.lookup(id), intent);
    deliver(early);
    await run("drain");
    assert.equal(channel.highWater(), 2);
    assert.equal(view().deliveries[id].rejection, "REPORT_PENDING");
    assert.equal(approvals.lookup(id).rejected, "REPORT_PENDING");
    await run("tick");
    assert.equal(history().length, 1);
    assert.deepEqual(history()[0].report, old.report);
    assert.equal(writes(), count);
    assert.equal(starts(), executed);
    const fresh = retry();
    assert.equal(f.now(), at);
    deliver(fresh);
    await run("drain");
    assert.equal(approvals.lookup(fresh.delivery).reportPending, false);
    assert.equal(approvals.lookup(fresh.delivery).status, "effective");
    assert.equal(history().length, 2);
    assert.equal(history()[1].plan.generation, 2);
    assert.equal(history()[1].authorization.request, fresh.delivery);
    assert.equal(writes(), count);
    assert.equal(starts(), executed);
  });
}

function completeInChild(root, records, key, task) {
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./ordering-fixture.mjs", import.meta.url)),
    "complete", root, records], { input: JSON.stringify({ key, task }), timeout: 5000 });
  assert.equal(child.status, 0);
}
