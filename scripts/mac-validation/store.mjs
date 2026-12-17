import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { configCheck, digest, requireValid, sha } from "./policy.mjs";

/** @import { Config, Ledger } from "./contracts.js" */

/** @param {Config} config @param {string} checkpoint */
export function initial(config, checkpoint) {
  configCheck(config);
  return {
    schema: 1, identity: digest(config), cursor: sha(checkpoint),
    deliveries: {}, jobs: {}, slot: null, quarantine: false,
  };
}

// One short-lived controller at a time. A stale lock requires supervised
// recovery; never steal it or silently initialize a missing ledger.
/** @param {string} directory @param {Config} config @param {(state:Ledger,save:()=>void)=>Promise<unknown>} work @param {string} [checkpoint] */
export async function locked(directory, config, work, checkpoint) {
  const stat = lstatSync(directory);
  requireValid(stat.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o077), "PRIVATE_DIRECTORY");
  const file = join(directory, "ledger.json");
  const lock = join(directory, "writer.lock");
  closeSync(openSync(lock, "wx", 0o600));
  try {
    const save = () => {
      const tmp = join(directory, randomUUID());
      const fd = openSync(tmp, "wx", 0o600);
      try {
        writeFileSync(fd, JSON.stringify(state));
        fsyncSync(fd);
      } finally { closeSync(fd); }
      renameSync(tmp, file);
      const parent = openSync(directory, "r");
      try { fsyncSync(parent); } finally { closeSync(parent); }
    };
    if (checkpoint) closeSync(openSync(file, "wx", 0o600));
    const state = checkpoint ? initial(config, checkpoint) : JSON.parse(readFileSync(file, "utf8"));
    requireValid(state.schema === 1 && state.identity === digest(config), "LEDGER");
    if (checkpoint) save();
    return await work(state, save);
  } finally { unlinkSync(lock); }
}
