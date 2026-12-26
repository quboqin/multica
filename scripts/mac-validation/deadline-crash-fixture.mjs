// Isolated deadline process. Only a synthetic lease and a local stop marker.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { witnessStore } from "./evidence.mjs";
import { journal } from "./journal.mjs";
import { deadlineOwner } from "./provider.mjs";
import { digest, utc } from "./policy.mjs";

const [root, records] = process.argv.slice(2);
const witness = witnessStore(records, digest("deployment"), "owner");
const db = journal(root, "owner", witness, {});
let now = 0;
const token = { issued_at: utc(0), expires_at: utc(3600000) };
const owner = deadlineOwner(db, () => now, (binding) => {
  writeFileSync(join(root, "stopped"), JSON.stringify({ binding, now }), { flag: "wx" });
  process.kill(process.pid, "SIGKILL");
});
owner.arm(digest(token), token);
now = 60000;
witness.head = () => { throw new Error("OFFLINE"); };
owner.sweep();
