import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { digest, hex, repoId, requireValid } from "./policy.mjs";

// Closing a descriptor cannot replace the operation's first rejection.
// Callers decide how to report both errors and the resources they acquired.
function ioAndClose(fd, work) {
  let rejected = false;
  let first;
  let descriptorClose;
  try { work(); } catch (error) { rejected = true; first = error; }
  try { closeSync(fd); }
  catch (error) { descriptorClose = error; if (!rejected) { rejected = true; first = error; } }
  return { rejected, first, descriptorClose };
}

class JournalReleaseFailure extends Error {
  constructor(first, cleanup, release, message = "JOURNAL_RELEASE_UNKNOWN", descriptorClose = undefined) {
    super(message, { cause: first });
    this.cleanup = cleanup;
    this.release = release;
    if (descriptorClose !== undefined) this.descriptorClose = descriptorClose;
  }
}

// Closing is part of the same operation. Keep the business rejection when
// release also fails, without mutating an exception supplied by a dependency.
export async function withJournal(db, work) {
  let first;
  try { return await work(db); }
  catch (error) { first = error; throw error; }
  finally { db.close(first); }
}

// The witness has a separate, monotonic head. An interrupted two-store
// commit freezes recovery; neither side may adopt the other automatically.
export function journal(directory, name, witness, initial, lifecycle = /** @type {{acquired: (writer: string, resource?: string) => void, released: (writer: string, resource?: string) => void, failed: (cause: unknown, resource?: string, descriptorClose?: unknown) => void} | undefined} */ (undefined)) {
  const stat = lstatSync(directory);
  requireValid(directory === resolve(directory) && directory === realpathSync(directory) && stat.isDirectory() && stat.uid === process.getuid?.() &&
    (stat.mode & 0o777) === 0o700 && /^[a-z]+$/.test(name), "PRIVATE_DIRECTORY");
  const file = join(directory, name + ".json");
  const pendingFence = file + ".fence";
  const lock = file + ".lock";
  const recovery = lock + ".recovery";
  // Never infer death from a PID, timeout or missing response. Only the
  // external supervisor can attest to the exact retired writer incarnation.
  const owner = { id: randomUUID(), pid: process.pid };
  const resources = new Map();
  const cleanupHistory = [];
  let initialization;
  let cleanupCause;
  const acquired = (resource) => { resources.set(resource, "unknown"); lifecycle?.acquired(digest(owner.id), resource); };
  const failed = (cause, resource, descriptorClose) => { cleanupCause ??= cause; lifecycle?.failed(cause, resource, descriptorClose); };
  const failure = (first, cleanup, message = "JOURNAL_RELEASE_UNKNOWN", descriptorClose = undefined) => new JournalReleaseFailure(first, cleanup, Object.freeze({
    status: [...resources.values()].includes("unknown") ? "unknown" : "confirmed", writer: digest(owner.id), cause: cleanupCause,
    locks: Object.freeze([...resources].map(([resource, status]) => Object.freeze({ resource, status }))),
    cleanupHistory: Object.freeze([...cleanupHistory]),
  }), message, descriptorClose);
  const clearOwned = (path, resource) => {
    const held = JSON.parse(readFileSync(path, "utf8"));
    requireValid(held.id === owner.id && (resource !== "recovery" || held.kind === "recovery"), "OWNER");
    unlinkSync(path);
    const parent = openSync(directory, "r");
    const attempt = ioAndClose(parent, () => fsyncSync(parent));
    if (attempt.rejected) return attempt;
    requireValid(!lstatSync(path, { throwIfNoEntry: false }), "RELEASE_UNKNOWN");
    resources.set(resource, "confirmed");
    lifecycle?.released(digest(owner.id), resource);
    return attempt;
  };
  const releaseOwned = (path, resource) => {
    let attempt;
    try {
      attempt = clearOwned(path, resource);
    } catch (first) { attempt = { rejected: true, first, descriptorClose: undefined }; }
    if (attempt.rejected) {
      const { first, descriptorClose } = attempt;
      cleanupHistory.push(Object.freeze({ resource, status: "unknown", cause: first,
        ...(descriptorClose === undefined ? {} : { descriptorClose }) }));
      failed(first, resource, descriptorClose);
      throw first;
    }
    cleanupHistory.push(Object.freeze({ resource, status: "confirmed" }));
  };
  // Materialize only after all acquired resources have been attempted.
  const initializationFailure = () => lifecycle && initialization.descriptorClose === undefined ? initialization.first :
    failure(initialization.first, cleanupCause, "JOURNAL_INITIALIZATION_FAILED", initialization.descriptorClose);
  const claim = () => {
    const fd = openSync(lock, "wx", 0o600);
    const attempt = ioAndClose(fd, () => { acquired("main"); writeFileSync(fd, JSON.stringify(owner)); fsyncSync(fd); });
    if (attempt.rejected) {
      initialization = attempt;
      // Exclusive creation already acquired a resource. Only remove it
      // after reading our complete identity; partial bytes remain unknown.
      try { releaseOwned(lock, "main"); } catch { /* Final snapshot follows the remaining resource attempts. */ }
      throw attempt.first;
    }
  };
  try { claim(); }
  catch (error) {
    if (initialization) throw initializationFailure();
    if (resources.has("main") || !(error instanceof Error && "code" in error) || error.code !== "EEXIST" || typeof witness?.retired !== "function" || initial) throw error;
    const fd = openSync(recovery, "wx", 0o600);
    const attempt = ioAndClose(fd, () => {
      acquired("recovery"); writeFileSync(fd, JSON.stringify({ ...owner, kind: "recovery" })); fsyncSync(fd);
    });
    let rejected = false;
    let first;
    try {
      if (attempt.rejected) { initialization = attempt; throw attempt.first; }
      const previous = JSON.parse(readFileSync(lock, "utf8"));
      const head = witness.head(name);
      requireValid(previous.id && previous.pid && head && digest([name, readFileSync(file, "utf8")]) === head &&
        witness.retired(name, previous, head) === true, "LOCKED");
      renameSync(lock, lock + "." + digest(previous));
      claim();
    } catch (error) { rejected = true; first = error; }
    const refusal = rejected ? first : undefined;
    try { releaseOwned(recovery, "recovery"); }
    catch (error) {
      if (!rejected) { rejected = true; first = error; }
    }
    if (initialization) throw initializationFailure();
    if (!lifecycle && cleanupCause !== undefined) throw failure(refusal, cleanupCause);
    if (rejected) throw first;
  }
  let closed = false;
  const close = (first = undefined) => {
    closed = true;
    try { releaseOwned(lock, "main"); }
    catch (error) { throw lifecycle ? error : failure(first, error); }
  };
  try {
    // A previous writer stopped with an uncertain commit. Even matching
    // heads cannot prove that the witnessed lease is safe to recover.
    requireValid(!lstatSync(recovery, { throwIfNoEntry: false }), "LOCKED");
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
    let stage = "predecessor";
    function persist(stop) {
      let record;
      try {
        requireValid(!closed, "CLOSED");
        // Keep both versions intact. Even an incomplete exclusive marker
        // blocks reopening. It is never a witnessed source of evidence.
        if (broken && stop) replace(JSON.stringify({ version, previous, state }), true);
        requireValid(!broken, "ROLLBACK");
        // Callers already mutated state. Even a failed predecessor read
        // must invalidate this writer until the journal is reopened.
        broken = true;
        stage = "predecessor";
        if (!stop) requireValid(head() === previous, "ROLLBACK");
        stage = "local";
        record = JSON.stringify({ version: ++version, previous, state });
        replace(record);
      } finally {
        stop?.();
      }
      if (stop) requireValid(head() === previous, "ROLLBACK");
      const next = digest([name, record]);
      stage = "commit_unknown";
      witness.commit(name, previous, next, record);
      stage = "readback";
      requireValid(head() === next, "WITNESS");
      previous = next;
      broken = false;
    }
    function save() {
      const first = !closed && !broken;
      try { persist(undefined); }
      catch (error) {
        if (first) witness.failed?.(name, digest(owner.id), stage);
        throw error;
      }
    }
    let state;
    if (initial) {
      requireValid(head() === null, "EXISTS");
      closeSync(openSync(file, "wx", 0o600));
      state = initial;
      save();
    } else {
      const stat = lstatSync(file);
      requireValid(stat.isFile() && stat.uid === process.getuid?.() && !(stat.mode & 0o077), "PRIVATE_FILE");
      const record = readFileSync(file, "utf8");
      previous = digest([name, record]);
      requireValid(previous === head(), "ROLLBACK");
      ({ state, version } = JSON.parse(record));
      requireValid(Number.isSafeInteger(version) && version > 0, "VERSION");
    }
    return { state, save, saveFence: (stop) => persist(stop),
      close, current: () => !closed && !broken && previous === head() };
  } catch (error) {
    try { close(); }
    catch (release) {
      if (!lifecycle) throw failure(error, release instanceof JournalReleaseFailure ? release.cleanup : release);
    }
    throw error;
  }
}

// One incarnation of a protected endpoint and its dependencies. Bind at
// the final call site as well as at ingress. A retired binding never follows
// a replacement writer, even if the two journal heads are identical.
export function writerSession(deployment, alert) {
  requireValid(hex(deployment) && typeof alert === "function", "SESSION");
  let active = true;
  let running = 0;
  const books = new Map();
  const guard = () => requireValid(active, "RETIRED");
  const notify = (code, fields) => {
    try { Promise.resolve(alert({ code, repoId, deployment, ...fields })).catch(() => {}); }
    catch { /* A diagnostic sink cannot restore a writer or veto a stop. */ }
  };
  function watch(role, witness) {
    guard();
    requireValid(/^[a-z]+$/.test(role), "PARTITION");
    return {
      role, deployment, ordinary: bind, safety,
      maintenance: { head: witness.head.bind(witness), commit: witness.commit.bind(witness),
        retired: witness.retired?.bind(witness) },
      head: bind((...args) => witness.head(...args)),
      commit: bind((...args) => witness.commit(...args)),
      retired: witness.retired && bind(witness.retired.bind(witness)),
      failed(name, writer, stage) {
        active = false;
        notify("BUSINESS_PAUSED", { role, name, writer, stage });
      },
    };
  }
  function bind(fn) {
    guard();
    return (...args) => {
      guard();
      running++;
      let pending = false;
      try {
        const result = fn(...args);
        if (typeof result?.then === "function") {
          pending = true;
          return Promise.resolve(result).then((value) => { guard(); return value; })
            .finally(() => { running--; });
        }
        guard();
        return result;
      } finally { if (!pending) running--; }
    };
  }
  return {
    guard, watch, bind,
    reopen(name, { directory, witness }) {
      guard();
      requireValid(!books.has(name), "LOCKED");
      const db = journal(directory, name, watch(name, witness), undefined);
      books.set(name, db);
      return db;
    },
    close() {
      active = false;
      requireValid(!running, "IN_FLIGHT");
      for (const [name, db] of books) {
        db.close();
        books.delete(name);
      }
    },
    // Only the independent supervisor receives these callbacks. They do
    // not acquire business locks, disarm a lease or compute a new deadline.
    safety,
  };
  function safety(code, fn) {
    requireValid(code === "STOP" || code === "CLEANUP", "SAFETY");
    const failed = (error) => { notify(code + "_FAILED", {}); throw error; };
    return (...args) => {
      try {
        const result = fn(...args);
        return typeof result?.then === "function" ? Promise.resolve(result).catch(failed) : result;
      } catch (error) { return failed(error); }
    };
  }
}
