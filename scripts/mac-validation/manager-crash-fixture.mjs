// Isolated test process. Use a one-use synthetic RPC key over IPC.
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import { once } from "node:events";
import { fixture } from "./fixture.mjs";
import { simulatedDriver } from "./socket-fixture.mjs";
import { witnessStore } from "./evidence.mjs";
import { openManager, listen } from "./service.mjs";

const [directory, records, socket] = process.argv.slice(2);
const [encoded] = await once(process, "message");
const key = Buffer.from(encoded, "hex");
const f = fixture(undefined, true);
const driver = simulatedDriver(f);
const witness = witnessStore(records, f.config.deployment, "manager");
driver.fenceAndDestroy = () => {
  const row = engine.state.tasks[engine.state.active];
  writeFileSync(join(directory, "interrupted.json"), JSON.stringify({
    started: driver.starts, revoked_at: row.revoked_at, exit: row.observation.exit_code,
  }), { flag: "wx" });
  process.kill(process.pid, "SIGKILL");
};
const engine = await openManager({ directory, witness, driver, initialize: true, guard: f.guard });
await listen({ socket, key, image: f.config.image_digest, engine });
process.send("ready");
