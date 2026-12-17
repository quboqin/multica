import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { digest, requireValid } from "./policy.mjs";

// The witness has a separate, monotonic head. An interrupted two-store
// commit freezes recovery; neither side may adopt the other automatically.
export function journal(directory, name, witness, initial) {
  const stat = lstatSync(directory);
  requireValid(directory === resolve(directory) && directory === realpathSync(directory) && stat.isDirectory() && stat.uid === process.getuid?.() &&
    (stat.mode & 0o777) === 0o700 && /^[a-z]+$/.test(name), "PRIVATE_DIRECTORY");
  const file = join(directory, name + ".json");
  const pendingFence = file + ".fence";
  const lock = file + ".lock";
  // Never infer death from a PID, timeout or missing response. Only the
  // external supervisor can attest to the exact retired writer incarnation.
  const owner = { id: randomUUID(), pid: process.pid };
  const claim = () => {
    const fd = openSync(lock, "wx", 0o600);
    try { writeFileSync(fd, JSON.stringify(owner)); fsyncSync(fd); }
    finally { closeSync(fd); }
  };
  try { claim(); }
  catch (error) {
    if (!(error instanceof Error && "code" in error) || error.code !== "EEXIST" || typeof witness?.retired !== "function" || initial) throw error;
    const recovery = lock + ".recovery";
    closeSync(openSync(recovery, "wx", 0o600));
    try {
      const previous = JSON.parse(readFileSync(lock, "utf8"));
      const head = witness.head(name);
      requireValid(previous.id && previous.pid && head && digest([name, readFileSync(file, "utf8")]) === head &&
        witness.retired(name, previous, head) === true, "LOCKED");
      renameSync(lock, lock + "." + digest(previous));
      claim();
    } finally { unlinkSync(recovery); }
  }
  const close = () => {
    requireValid(JSON.parse(readFileSync(lock, "utf8")).id === owner.id, "OWNER");
    unlinkSync(lock);
  };
  try {
    // A previous writer stopped with an uncertain commit. Even matching
    // heads cannot prove that the witnessed lease is safe to recover.
    requireValid(!lstatSync(pendingFence, { throwIfNoEntry: false }), "ROLLBACK");
    let version = 0;
    let previous = null;
    let broken = false;
    const head = () => witness.head(name);
    function replace(record, pending = false) {
      const tmp = pending ? pendingFence : join(directory, randomUUID());
      const fd = openSync(tmp, "wx", 0o600);
      try {
        writeFileSync(fd, record);
        fsyncSync(fd);
      } finally { closeSync(fd); }
      if (!pending) renameSync(tmp, file);
      const parent = openSync(directory, "r");
      try { fsyncSync(parent); } finally { closeSync(parent); }
    }
    // Only the deadline owner can stop before consulting the witness.
    // A lost commit then leaves a mismatched head, never a live old lease.
    function persist(stop) {
      let record;
      try {
        // Keep both versions intact. Even an incomplete exclusive marker
        // blocks reopening. It is never a witnessed source of evidence.
        if (broken && stop) replace(JSON.stringify({ version, previous, state }), true);
        requireValid(!broken, "ROLLBACK");
        // Callers already mutated state. Even a failed predecessor read
        // must invalidate this writer until the journal is reopened.
        broken = true;
        if (!stop) requireValid(head() === previous, "ROLLBACK");
        record = JSON.stringify({ version: ++version, previous, state });
        replace(record);
      } finally {
        stop?.();
      }
      if (stop) requireValid(head() === previous, "ROLLBACK");
      const next = digest([name, record]);
      witness.commit(name, previous, next, record);
      requireValid(head() === next, "WITNESS");
      previous = next;
      broken = false;
    }
    let state;
    if (initial) {
      requireValid(head() === null, "EXISTS");
      closeSync(openSync(file, "wx", 0o600));
      state = initial;
      persist(undefined);
    } else {
      const stat = lstatSync(file);
      requireValid(stat.isFile() && stat.uid === process.getuid?.() && !(stat.mode & 0o077), "PRIVATE_FILE");
      const record = readFileSync(file, "utf8");
      previous = digest([name, record]);
      requireValid(previous === head(), "ROLLBACK");
      ({ state, version } = JSON.parse(record));
      requireValid(Number.isSafeInteger(version) && version > 0, "VERSION");
    }
    return { state, save: () => persist(undefined), saveFence: (stop) => persist(stop),
      close, current: () => !broken && previous === head() };
  } catch (error) { close(); throw error; }
}
