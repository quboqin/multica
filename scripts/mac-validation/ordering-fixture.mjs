// Disposable process. Synthetic lease, real journal and witness, no VM.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { witnessStore } from "./evidence.mjs";
import { reportGate } from "./checks.mjs";
import { journal } from "./journal.mjs";
import { deadlineOwner, guardedDriver, guestChannel } from "./provider.mjs";
import { simulatedDriver } from "./socket-fixture.mjs";
import { commands, digest } from "./policy.mjs";

const [mode, root, records] = process.argv.slice(2);
const token = JSON.parse(readFileSync(0, "utf8"));
if (mode === "resume") {
  const db = journal(root, "sample", witnessStore(records, digest("deployment"), "sample"));
  const channel = guestChannel(token, db, { arm() {} }, () => Date.parse(token.issued_at));
  const snapshot = channel.sample();
  assert.equal(snapshot.state, "exited");
  assert.throws(() => channel.events.finished(token, { ...db.state.exit, cases: commands.install.cases,
    evidence_digest: digest(token) }), /PROBE/);
  assert.equal(snapshot.sample_closed, true);
  db.close();
  process.exit(0);
}
if (mode === "complete") {
  const gate = journal(root, "gate", witnessStore(records, digest("deployment"), "gate"));
  reportGate(gate, Date.now).complete(token.key, token.task);
  gate.close();
  process.exit(0);
}
const witness = witnessStore(records, digest("deployment"), "owner");
const db = journal(root, "owner", witness, {});
const key = digest(token);
let now = Date.parse(token.issued_at);
let reads = 0;
const owner = deadlineOwner(db, () => now, (binding) => {
  writeFileSync(join(root, "stopped"), JSON.stringify({ binding, now, reads }), { flag: "wx" });
  if (mode === "kill") process.kill(process.pid, "SIGKILL");
});
const vm = simulatedDriver({ sources: { approvals: {} } });
vm.observe = async (binding) => ({ state: "running", binding });
const driver = guardedDriver(vm, owner, { list: vm.inventory }, { check: () => false });
assert.ok(owner.arm(key, token));
now += 45000;
await driver.observe(key);
now += 15000;
const commit = witness.commit;
const head = witness.head;
witness.commit = (...args) => {
  commit(...args);
  witness.head = (...args) => {
    if (++reads === 1) throw new Error("OFFLINE");
    return head(...args);
  };
};
await assert.rejects(driver.observe(key), /OFFLINE/);
assert.throws(() => driver.emergencyStop(key, "SUPERVISOR"), /ROLLBACK/);
assert.equal(db.current(), false);
db.close();
