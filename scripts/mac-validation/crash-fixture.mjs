// A real, disposable child process, talking only to synthetic endpoints.
// This module is excluded from the deployed bundle.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "./fixture.mjs";
import { journal } from "./journal.mjs";
import { witnessStore } from "./evidence.mjs";
import { publish, reportGate } from "./checks.mjs";

const [root, data, witness, gates, gateWitness, mode] = process.argv.slice(2);
const f = fixture();
const job = await f.submit();
const task = job.history.install[0].plan.task_id;
const external = witnessStore(witness, f.config.deployment, "reporter");
const gate = journal(gates, "gate", witnessStore(gateWitness, f.config.deployment, "gate"), {});
f.gate = reportGate(gate, f.now);
f.gate.begin(job.key, task, f.sequence());
const db = journal(data, "reporter", external, {});
f.onApi = ({ method, value }) => {
  if (method !== "POST") return;
  writeFileSync(join(root, "remote.json"), JSON.stringify(value), { flag: "wx" });
  if (mode === "kill") {
    gate.close();
    process.kill(process.pid, "SIGKILL");
  }
  value.id++;
};
try { await publish(f, task, db); }
catch {
  // Emulate an entrypoint exposing no error details.
  db.close();
  gate.close();
  process.exitCode = 1;
}
