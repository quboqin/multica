import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { setImmediate } from "node:timers/promises";
import { withHandoff } from "./handoff-fixture.mjs";
import { partition } from "./succession-fixture.mjs";
import { entrypoint } from "./fixture.mjs";
import { journal } from "./journal.mjs";
import { locked } from "./store.mjs";
import { control } from "./runtime.mjs";
import { controllerReply, controllerCommandFailure } from "./evidence.mjs";
import { commandResult } from "../mac-validation-bootstrap.mjs";
import { closedFailure } from "./checks.mjs";
import { digest } from "./policy.mjs";

const caught = (p) => p.then((value) => ({ value }), (error) => ({ error }));

for (const mode of ["valid", "wrong-binding", "no-terminal"])
test(`initialization return: authenticated downgrade, ${mode}`, async (t) => {
  await withHandoff(t, async ({ s, c, states, resume }) => {
    let terminal; const events = [];
    s.supervision.activate = () => { events.push("activate"); return true; };
    s.supervision.abort = (role) => { events.push(role); if (mode === "valid" && role === "intake") throw new Error("ACK_LOST"); return role !== "reporter" || mode !== "valid"; };
    const ended = c.witness.recovery.ended;
    const endpoint = { ...c, witness: { ...c.witness, recovery: { ...c.witness.recovery,
      ended: (...args) => { terminal = args.at(-1); return ended(...args); },
    } } };
    const first = Object.freeze(new Error("AUDIT_INVALID"));
    const services = { ...s.f, github: { get: async () => { throw first; } } };
    const result = await caught(resume(async () => {
      const expected = { deployment: s.f.config.deployment, ownerId: states.get("gate").owner,
        taskId: s.taskId, checkId: s.checkId, candidateKey: s.key, nonce: digest("downgrade") };
      const stdout = []; const stderr = [];
      const exit = await commandResult(() => controllerReply(expected, () => mode === "no-terminal"
        ? Promise.reject(first) : control("resume", [s.taskId, s.checkId], endpoint, services, s.f.manager)),
      (line) => stdout.push(line), (line) => stderr.push(line));
      assert.deepEqual({ exit, stdout, stderr }, { exit: 1, stdout: [], stderr: ["BOOT_DENIED"] });
      throw controllerCommandFailure({ exit, stdout, stderr }, mode === "wrong-binding" ? { ...expected, nonce: digest("wrong") } : expected);
    }));
    assert.equal(events.includes("activate"), false); assert.equal(events.length, 6);
    assert.equal(result.error.audit, undefined); assert.equal(result.error.readback, undefined); assert.equal(result.error.source, undefined);
    if (mode === "valid") {
      assert.equal(terminal.error.message, "AUDIT_INVALID"); assert.equal(terminal.error.cause, first);
      assert.equal(closedFailure(terminal.error), undefined); assert.equal(terminal.release.status, "confirmed");
      assert.equal(result.error.message, "UNAUTHENTICATED_REJECTION"); assert.equal(result.error.original, terminal.error);
      assert.equal(result.error.cause, terminal.error); assert.equal(result.error.downgrade.reason, "UNAUTHENTICATED_REJECTION");
      assert.equal(result.error.commandFailure.message, "BOOT_DENIED"); assert.equal(result.error.termination.release.status, "confirmed");
      const rows = result.error.rollback.withdrawals;
      assert.equal(rows.length, 6); assert.equal(rows.filter((row) => row.status === "confirmed").length, 4);
      assert.equal(rows.find((row) => row.role === "reporter").status, "refused");
      assert.equal(rows.find((row) => row.role === "intake").status, "unknown");
      assert.equal(Object.hasOwn(terminal.error, "commandFailure"), false);
    } else {
      assert.equal(result.error.message, mode === "wrong-binding" ? "BINDING" : "BOOT_DENIED");
      assert.equal(result.error.original, undefined); assert.equal(result.error.downgrade, undefined);
    }
    s.unchanged();
  }, { closed: true });
});

// Actual exclusive files and identity checks; selective I/O failures only.
function faults(t, lock, { write = false, close = false, main = false, recovery = false } = {}) {
  const first = Object.freeze(new Error(write ? "FIRST_WRITE_IO" : "FIRST_SYNC_IO"));
  const descriptor = Object.freeze(new Error("SECOND_CLOSE_IO"));
  const errors = { main: new Error("MAIN_CLEANUP"), recovery: new Error("RECOVERY_CLEANUP") };
  const original = { open: fs.openSync, write: fs.writeFileSync, sync: fs.fsyncSync, close: fs.closeSync, unlink: fs.unlinkSync };
  let fd; let armed = true;
  t.mock.method(fs, "openSync", (path, ...args) => {
    const value = original.open(path, ...args); if (path === lock) fd = value; return value;
  });
  t.mock.method(fs, "writeFileSync", (path, ...args) => {
    if (armed && path === fd && write) { original.write(path, "{"); throw first; }
    return original.write(path, ...args);
  });
  t.mock.method(fs, "fsyncSync", (file) => { if (armed && !write && file === fd) throw first; return original.sync(file); });
  t.mock.method(fs, "closeSync", (file) => {
    original.close(file);
    if (armed && file === fd) { armed = false; if (close) throw descriptor; }
  });
  t.mock.method(fs, "unlinkSync", (path) => {
    if (main && path === lock) throw errors.main;
    if (recovery && path === lock + ".recovery") throw errors.recovery;
    return original.unlink(path);
  });
  syncBuiltinESMExports();
  return { first, descriptor, errors, restore() { t.mock.restoreAll(); syncBuiltinESMExports(); } };
}

for (const write of [true, false]) for (const observed of [true, false])
test(`initialization return: first I/O and descriptor close, write=${write}, observed=${observed}`, (t) => {
  const book = partition(t, "intake", {}); const lock = book.file + ".lock";
  const f = faults(t, lock, { write, close: true }); const statuses = new Map();
  const lifecycle = observed ? { acquired: (writer, resource) => statuses.set(resource, { writer, status: "unknown" }),
    released: (writer, resource) => statuses.set(resource, { writer, status: "confirmed" }), failed: () => {} } : undefined;
  try {
    assert.throws(() => journal(book.directory, "intake", book.witness, undefined, lifecycle), (error) => {
      assert.equal(error.cause, f.first); assert.equal(error.descriptorClose, f.descriptor);
      assert.equal(error.release.status, write ? "unknown" : "confirmed");
      assert.deepEqual(error.release.locks, [{ resource: "main", status: write ? "unknown" : "confirmed" }]);
      assert.equal(fs.existsSync(lock), write);
      if (observed) assert.equal(statuses.get("main").status, write ? "unknown" : "confirmed");
      return true;
    });
  } finally { f.restore(); if (fs.existsSync(lock)) fs.unlinkSync(lock); }
});

for (const mode of ["none", "main", "recovery", "both"]) for (const observed of [false, true])
test(`initialization return: takeover final cleanup ${mode}, observed=${observed}`, async (t) => {
  const s = await entrypoint(t); const book = { directory: s.c.directory, witness: { ...s.c.witness, retired: () => true } };
  const lock = join(book.directory, "controller.json.lock"); const recovery = lock + ".recovery";
  const previous = JSON.stringify({ id: "retired-writer", pid: process.pid });
  fs.writeFileSync(lock, previous, { flag: "wx", mode: 0o600 });
  const main = mode === "main" || mode === "both"; const rec = mode === "recovery" || mode === "both";
  const f = faults(t, lock, { main, recovery: rec }); let receipt; let error;
  try {
    if (observed) {
      error = (await caught(locked(book.directory, s.f.config, () => assert.fail("business"), undefined, book.witness, s.f.keys,
        (row) => { receipt = row; }))).error;
      assert.equal(error, f.first);
    } else {
      try { journal(book.directory, "controller", book.witness); } catch (cause) { error = cause; }
      assert.equal(error.cause, f.first);
    }
    const release = observed ? receipt.release : error.release;
    assert.equal(release.status, main || rec ? "unknown" : "confirmed");
    assert.deepEqual(release.locks, [{ resource: "recovery", status: rec ? "unknown" : "confirmed" },
      { resource: "main", status: main ? "unknown" : "confirmed" }]);
    assert.equal(fs.existsSync(lock), main); assert.equal(fs.existsSync(recovery), rec);
    assert.deepEqual(release.cleanupHistory.map(({ resource, status }) => ({ resource, status })), [
      { resource: "main", status: main ? "unknown" : "confirmed" }, { resource: "recovery", status: rec ? "unknown" : "confirmed" }]);
    assert.equal(release.cause, main ? f.errors.main : rec ? f.errors.recovery : undefined);
    if (main) assert.equal(release.cleanupHistory[0].cause, f.errors.main);
    if (rec) assert.equal(release.cleanupHistory[1].cause, f.errors.recovery);
    for (const path of [lock, recovery]) if (fs.existsSync(path)) assert.equal(digest(JSON.parse(fs.readFileSync(path, "utf8")).id), release.writer);
    assert.equal(Object.isFrozen(release), true); assert.equal(Object.isFrozen(release.cleanupHistory), true);
  } finally {
    f.restore(); if (fs.existsSync(lock)) fs.unlinkSync(lock); if (fs.existsSync(recovery)) fs.unlinkSync(recovery);
  }
});

test("initialization return: actual supervisor keeps two failed locks frozen through partial proof", async (t) => {
  await withHandoff(t, async ({ s, c, states, resume }) => {
    const lock = join(c.directory, "controller.json.lock"); const recovery = lock + ".recovery";
    fs.writeFileSync(lock, JSON.stringify({ id: "retired-writer", pid: process.pid }), { flag: "wx", mode: 0o600 });
    const f = faults(t, lock, { main: true, recovery: true });
    const events = []; let receipt; let command; let settled = false;
    for (const action of ["activate", "abort"]) s.supervision[action] = () => { events.push(action); return true; };
    const ended = c.witness.recovery.ended;
    const endpoint = { ...c, witness: { ...c.witness, retired: () => true, recovery: { ...c.witness.recovery,
      ended: (...args) => { receipt = args; return ended(...args); },
    } } };
    const operation = caught(resume(async () => {
      const expected = { deployment: s.f.config.deployment, ownerId: states.get("gate").owner,
        taskId: s.taskId, checkId: s.checkId, candidateKey: s.key, nonce: digest("initialization") };
      command = (async () => {
        const stdout = []; const stderr = [];
        const exit = await commandResult(() => controllerReply(expected,
          () => control("resume", [s.taskId, s.checkId], endpoint, s.f, s.f.manager)),
        (line) => stdout.push(line), (line) => stderr.push(line));
        return { exit, stdout, stderr };
      })();
      throw controllerCommandFailure(await command, expected);
    })).then((value) => { settled = true; return value; });
    await command; await setImmediate();
    const initial = receipt.at(-1).release;
    try {
      assert.equal(receipt.at(-1).error, f.first); assert.equal(initial.cause, f.errors.main);
      assert.deepEqual(initial.cleanupHistory.map((row) => row.cause), [f.errors.main, f.errors.recovery]);
      assert.equal(settled, false); assert.deepEqual(events, []);
      assert.ok([...states.values()].every((row) => row.action === "freeze"));
      f.restore();
      for (const path of [lock, recovery]) assert.equal(digest(JSON.parse(fs.readFileSync(path, "utf8")).id), initial.writer);
      fs.unlinkSync(lock);
      const partial = ended(...receipt.slice(0, 4), { release: { status: "unknown", writer: initial.writer,
        locks: initial.locks.map((row) => ({ ...row, status: row.resource === "main" ? "confirmed" : "unknown" })) } });
      assert.equal(partial.first.cause, f.errors.main); await setImmediate();
      assert.equal(settled, false); assert.deepEqual(events, []); assert.equal(fs.existsSync(recovery), true);
    } finally {
      f.restore();
      for (const path of [lock, recovery]) if (fs.existsSync(path)) fs.unlinkSync(path);
      ended(...receipt.slice(0, 4), { release: { status: "confirmed", writer: initial.writer,
        locks: initial.locks.map((row) => ({ ...row, status: "confirmed" })) } });
      await operation;
    }
    const result = await operation;
    assert.equal(result.error.original, f.first); assert.equal(result.error.commandFailure.message, "BOOT_DENIED");
    assert.equal(result.error.termination.firstRelease.cause, f.errors.main);
    assert.deepEqual(result.error.termination.firstRelease.cleanupHistory.map((row) => row.cause), [f.errors.main, f.errors.recovery]);
    assert.equal(result.error.termination.release.status, "confirmed");
    assert.equal(result.error.termination.releaseHistory.length, 3);
    assert.deepEqual(events, Array(6).fill("abort")); s.unchanged();
  }, { closed: true });
});
