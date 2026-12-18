import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { setImmediate } from "node:timers/promises";
import { entrypoint } from "./fixture.mjs";
import { withHandoff } from "./handoff-fixture.mjs";
import { journal } from "./journal.mjs";
import { locked } from "./store.mjs";
import { control } from "./runtime.mjs";
import { controllerReply, controllerCommandFailure } from "./evidence.mjs";
import { commandResult } from "../mac-validation-bootstrap.mjs";
import { digest } from "./policy.mjs";

const caught = (p) => p.then((value) => ({ value }), (error) => ({ error }));
const previous = JSON.stringify({ id: "prior-writer", pid: process.pid });

// Real exclusive files, identity reads and unlink. Only the selected I/O
// failures are synthetic; close really releases the test FD before throwing.
function failures(t, directory, { recoveryInit, both = false, directoryIO = false } = {}) {
  const lock = join(directory, "controller.json.lock"); const recovery = lock + ".recovery";
  const first = Object.freeze(new Error(recoveryInit === "write" ? "FIRST_REC_WRITE" : "FIRST_REC_SYNC"));
  const descriptor = Object.freeze(new Error("REC_DESCRIPTOR_CLOSE"));
  const mainInit = Object.freeze(new Error("MAIN_INIT_SYNC"));
  const syncs = { main: Object.freeze(new Error("MAIN_DIRECTORY_SYNC")), recovery: Object.freeze(new Error("REC_DIRECTORY_SYNC")) };
  const closes = { main: Object.freeze(new Error("MAIN_DIRECTORY_CLOSE")), recovery: Object.freeze(new Error("REC_DIRECTORY_CLOSE")) };
  const original = { open: fs.openSync, write: fs.writeFileSync, sync: fs.fsyncSync, close: fs.closeSync, unlink: fs.unlinkSync };
  const kinds = new Map(); let removed;
  t.mock.method(fs, "openSync", (path, ...args) => {
    const fd = original.open(path, ...args);
    if (path === lock && args[0] === "wx") kinds.set(fd, "main");
    else if (path === recovery && args[0] === "wx") kinds.set(fd, "recovery");
    else if (path === directory && args[0] === "r" && removed) kinds.set(fd, "directory:" + removed);
    return fd;
  });
  t.mock.method(fs, "writeFileSync", (fd, ...args) => {
    if (recoveryInit === "write" && kinds.get(fd) === "recovery") { original.write(fd, "{"); throw first; }
    return original.write(fd, ...args);
  });
  t.mock.method(fs, "fsyncSync", (fd) => {
    const kind = kinds.get(fd);
    if (recoveryInit === "sync" && kind === "recovery") throw first;
    if (both && kind === "main") throw mainInit;
    if (directoryIO && kind?.startsWith("directory:")) throw syncs[kind.slice(10)];
    return original.sync(fd);
  });
  t.mock.method(fs, "closeSync", (fd) => {
    const kind = kinds.get(fd); kinds.delete(fd); original.close(fd);
    if (recoveryInit && kind === "recovery") throw descriptor;
    if (directoryIO && kind?.startsWith("directory:")) throw closes[kind.slice(10)];
  });
  t.mock.method(fs, "unlinkSync", (path) => {
    original.unlink(path); if (path === lock) removed = "main"; else if (path === recovery) removed = "recovery";
  });
  syncBuiltinESMExports();
  return { lock, recovery, first, descriptor, mainInit, syncs, closes,
    restore() { t.mock.restoreAll(); syncBuiltinESMExports(); } };
}

for (const mode of ["write", "sync", "close-only"]) for (const observed of [false, true])
test(`descriptor evidence: recovery initialization ${mode}, observed=${observed}`, async (t) => {
  const s = await entrypoint(t); const lock = join(s.c.directory, "controller.json.lock");
  fs.writeFileSync(lock, previous, { flag: "wx", mode: 0o600 });
  let reads = 0;
  const witness = { ...s.c.witness, head: () => { reads++; return s.c.witness.head("controller"); }, retired: () => assert.fail("retire old writer") };
  const f = failures(t, s.c.directory, { recoveryInit: mode }); let receipt; let error;
  try {
    if (observed) error = (await caught(locked(s.c.directory, s.f.config, () => assert.fail("business"), undefined,
      witness, s.f.keys, (row) => { receipt = row; }))).error;
    else try { journal(s.c.directory, "controller", witness); } catch (cause) { error = cause; }
    const release = observed ? receipt.release : error.release;
    assert.equal(error.cause, mode === "close-only" ? f.descriptor : f.first);
    assert.equal(error.descriptorClose, f.descriptor); assert.equal(error.message, "JOURNAL_INITIALIZATION_FAILED");
    assert.equal(error.release.writer, release.writer); assert.match(release.writer, /^[a-f0-9]{64}$/);
    assert.equal(release.status, mode === "write" ? "unknown" : "confirmed");
    assert.deepEqual(release.locks, [{ resource: "recovery", status: mode === "write" ? "unknown" : "confirmed" }]);
    assert.equal(fs.existsSync(f.recovery), mode === "write"); assert.equal(fs.readFileSync(lock, "utf8"), previous);
    assert.equal(reads, 0); assert.equal(release.cleanupHistory.length, 1);
  } finally {
    f.restore(); if (fs.existsSync(f.recovery)) fs.unlinkSync(f.recovery);
    assert.equal(fs.readFileSync(lock, "utf8"), previous); fs.unlinkSync(lock);
  }
});

for (const both of [false, true]) for (const observed of [false, true])
test(`descriptor evidence: directory sync then close, both=${both}, observed=${observed}`, async (t) => {
  const s = await entrypoint(t); const lock = join(s.c.directory, "controller.json.lock");
  if (both) fs.writeFileSync(lock, previous, { flag: "wx", mode: 0o600 });
  const f = failures(t, s.c.directory, { both, directoryIO: true });
  const business = Object.freeze(new Error("BUSINESS_FIRST")); let receipt;
  const result = await caught(locked(s.c.directory, s.f.config, () => { throw business; }, undefined,
    { ...s.c.witness, retired: () => true }, s.f.keys, observed ? (row) => { receipt = row; } : undefined));
  try {
    assert.equal(observed ? result.error : result.error.cause, both ? f.mainInit : business);
    const release = observed ? receipt.release : result.error.release;
    assert.equal(release.cause, f.syncs.main); assert.equal(release.status, "unknown");
    assert.deepEqual(release.locks.map((row) => row.status), Array(both ? 2 : 1).fill("unknown"));
    assert.deepEqual(release.cleanupHistory.map((row) => row.resource), both ? ["main", "recovery"] : ["main"]);
    for (const row of release.cleanupHistory) {
      assert.equal(row.cause, f.syncs[row.resource]); assert.equal(row.descriptorClose, f.closes[row.resource]);
      assert.equal(row.status, "unknown"); assert.equal(Object.isFrozen(row), true);
    }
    assert.equal(fs.existsSync(lock), false); assert.equal(fs.existsSync(f.recovery), false);
  } finally { f.restore(); for (const path of [lock, f.recovery]) if (fs.existsSync(path)) fs.unlinkSync(path); }
});

for (const mode of ["recovery", "cleanup"])
test(`descriptor evidence: actual command and supervisor ${mode}`, async (t) => {
  await withHandoff(t, async ({ s, c, states, resume }) => {
    const lock = join(c.directory, "controller.json.lock");
    fs.writeFileSync(lock, previous, { flag: "wx", mode: 0o600 });
    const f = failures(t, c.directory, mode === "recovery" ? { recoveryInit: "sync" } : { both: true, directoryIO: true });
    const events = []; let receipt; let command; let settled = false;
    for (const action of ["activate", "abort"]) s.supervision[action] = () => { events.push(action); return true; };
    const ended = c.witness.recovery.ended;
    const endpoint = { ...c, witness: { ...c.witness, retired: () => true, recovery: { ...c.witness.recovery,
      ended: (...args) => { receipt = args; return ended(...args); },
    } } };
    const operation = caught(resume(async () => {
      const expected = { deployment: s.f.config.deployment, ownerId: states.get("gate").owner,
        taskId: s.taskId, checkId: s.checkId, candidateKey: s.key, nonce: digest("descriptor evidence") };
      command = (async () => {
        const stdout = []; const stderr = [];
        const exit = await commandResult(() => controllerReply(expected,
          () => control("resume", [s.taskId, s.checkId], endpoint, s.f, s.f.manager)),
        (line) => stdout.push(line), (line) => stderr.push(line));
        return { exit, stdout, stderr };
      })();
      throw controllerCommandFailure(await command, expected);
    })).then((value) => { settled = true; return value; });
    try {
      assert.deepEqual(await command, { exit: 1, stdout: [], stderr: ["BOOT_DENIED"] }); await setImmediate();
      const initial = receipt.at(-1).release;
      if (mode === "cleanup") {
        assert.equal(settled, false); assert.deepEqual(events, []);
        assert.ok([...states.values()].every((row) => row.action === "freeze"));
        assert.equal(initial.cause, f.syncs.main);
        assert.deepEqual(initial.cleanupHistory.map((row) => row.descriptorClose), [f.closes.main, f.closes.recovery]);
        assert.equal(fs.existsSync(lock), false); assert.equal(fs.existsSync(f.recovery), false);
        f.restore();
        // Re-establish persistence and absence in the test before supplementing.
        const fd = fs.openSync(c.directory, "r"); fs.fsyncSync(fd); fs.closeSync(fd);
        for (const path of [lock, f.recovery]) assert.equal(fs.existsSync(path), false);
        ended(...receipt.slice(0, 4), { release: { status: "confirmed", writer: initial.writer,
          locks: initial.locks.map((row) => ({ ...row, status: "confirmed" })) } });
      }
      const result = await operation;
      assert.deepEqual(events, Array(6).fill("abort")); assert.equal(result.error.commandFailure.message, "BOOT_DENIED");
      assert.equal(result.error.rollback.withdrawals.length, 6); assert.equal(result.error.termination.release.status, "confirmed");
      if (mode === "recovery") {
        assert.equal(result.error.original.cause, f.first); assert.equal(result.error.original.descriptorClose, f.descriptor);
        assert.equal(fs.readFileSync(lock, "utf8"), previous);
      } else {
        assert.equal(result.error.original, f.mainInit);
        assert.equal(result.error.termination.firstRelease.cleanupHistory[0].cause, f.syncs.main);
        assert.equal(result.error.termination.firstRelease.cleanupHistory[1].descriptorClose, f.closes.recovery);
      }
      s.unchanged();
    } finally {
      f.restore();
      if (!settled && receipt) ended(...receipt.slice(0, 4), { release: { status: "confirmed", writer: receipt.at(-1).release.writer,
        locks: receipt.at(-1).release.locks.map((row) => ({ ...row, status: "confirmed" })) } });
      await operation; for (const path of [lock, f.recovery]) if (fs.existsSync(path)) fs.unlinkSync(path);
    }
  }, { closed: true });
});
