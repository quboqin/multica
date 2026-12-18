import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { setImmediate } from "node:timers/promises";
import { controllerReply, controllerCommandFailure } from "./evidence.mjs";
import { commandResult } from "../mac-validation-bootstrap.mjs";
import { control } from "./runtime.mjs";
import { withHandoff } from "./handoff-fixture.mjs";
import { partition } from "./succession-fixture.mjs";
import { journal, writerSession } from "./journal.mjs";
import { digest } from "./policy.mjs";

const caught = (p) => p.then((value) => ({ value }), (error) => ({ error }));
const turn = async () => { await setImmediate(); await setImmediate(); };
const proof = (release) => ({ status: "confirmed", writer: release.writer,
  locks: release.locks.map((row) => ({ ...row, status: "confirmed" })) });
const binding = (s, states) => ({ deployment: s.f.config.deployment, ownerId: states.get("gate").owner,
  taskId: s.taskId, checkId: s.checkId, candidateKey: s.key, nonce: digest("original command") });
function watch(s) {
  const events = [];
  for (const action of ["activate", "abort"]) {
    const prior = s.supervision[action];
    s.supervision[action] = (...args) => { events.push(action); return prior(...args); };
  }
  return events;
}
function remove(path, bytes) {
  assert.equal(fs.readFileSync(path, "utf8"), bytes); fs.unlinkSync(path); assert.equal(fs.existsSync(path), false);
}

for (const mode of ["verified", "plain", "wrong-nonce"]) test(`release evidence: actual failed command, ${mode}`, async (t) => {
  await withHandoff(t, async ({ s, c, states, resume }) => {
    const lock = join(c.directory, "controller.json.lock"); const recovery = lock + ".recovery";
    const foreign = JSON.stringify({ id: "prior-writer", pid: process.pid });
    fs.writeFileSync(lock, foreign, { flag: "wx", mode: 0o600 });
    const first = new Error("FIRST_WITNESS_REFUSED"); const expected = binding(s, states);
    let receipt; let command; let settled = false;
    const ended = c.witness.recovery.ended;
    const endpoint = { ...c, witness: { ...c.witness, retired: () => false,
      head: (...args) => { if (fs.existsSync(recovery)) { fs.chmodSync(c.directory, 0o500); throw first; } return c.witness.head(...args); },
      recovery: { ...c.witness.recovery, ended: (...args) => { receipt = args; return ended(...args); } },
    } };
    const events = watch(s);
    const operation = caught(resume(async () => {
      command = (async () => {
        const stdout = []; const stderr = [];
        const exit = await commandResult(() => controllerReply(expected, () => control("resume", [s.taskId, s.checkId], endpoint, s.f, s.f.manager)),
          (line) => stdout.push(line), (line) => stderr.push(line));
        return { exit, stdout, stderr };
      })();
      const result = await command;
      if (mode === "plain") throw new Error("BOOT_DENIED");
      throw controllerCommandFailure(result, mode === "wrong-nonce" ? { ...expected, nonce: digest("wrong") } : expected);
    })).then((value) => { settled = true; return value; });
    const result = await command; await turn(); const bytes = fs.readFileSync(recovery, "utf8");
    try {
      assert.deepEqual(result, { exit: 1, stdout: [], stderr: ["BOOT_DENIED"] });
      assert.equal(receipt.at(-1).error, first); assert.equal(receipt.at(-1).release.cause.code, "EACCES");
      assert.equal(settled, false); assert.deepEqual(events, []);
    } finally {
      fs.chmodSync(c.directory, 0o700); remove(recovery, bytes);
      ended(...receipt.slice(0, 4), { release: proof(receipt.at(-1).release) });
      await operation; remove(lock, foreign);
    }
    const failure = (await operation).error;
    if (mode === "verified") {
      assert.equal(failure.original, first); assert.equal(failure.commandFailure.message, "BOOT_DENIED");
      assert.equal(Object.hasOwn(first, "rollback"), false);
      assert.equal(failure.rollback.withdrawals.length, 6);
      assert.equal(failure.termination.firstRelease.cause.code, "EACCES");
      assert.equal(failure.termination.release.status, "confirmed");
    } else assert.equal(failure.message, mode === "plain" ? "BOOT_DENIED" : "BINDING");
    assert.equal(events.filter((row) => row === "activate").length, 0);
    assert.equal(events.filter((row) => row === "abort").length, 6);
  }, { closed: true });
});

test("release evidence: both owned locks require a complete consistent proof", async (t) => {
  await withHandoff(t, async ({ s, c, states, resume }) => {
    const lock = join(c.directory, "controller.json.lock"); const recovery = lock + ".recovery";
    fs.writeFileSync(lock, JSON.stringify({ id: "retired-writer", pid: process.pid }), { flag: "wx", mode: 0o600 });
    const unlink = fs.unlinkSync; let armed = true;
    const cleanup = Object.assign(new Error("TEST_RECOVERY_CLEANUP"), { code: "EACCES" });
    t.mock.method(fs, "unlinkSync", (path) => { if (armed && path === recovery) throw cleanup; return unlink(path); });
    syncBuiltinESMExports();
    let receipt; let original; let settled = false;
    const ended = c.witness.recovery.ended; const events = watch(s);
    const endpoint = { ...c, witness: { ...c.witness, retired: () => true,
      recovery: { ...c.witness.recovery, ended: (...args) => { receipt = args; return ended(...args); } },
    } };
    const operation = caught(resume(async () => {
      original = caught(controllerReply(binding(s, states), () => control("resume", [s.taskId, s.checkId], endpoint, s.f, s.f.manager)));
      const result = await original; if (result.error) throw result.error; return result.value;
    })).then((result) => { settled = true; return result; });
    await original; await turn();
    const initial = receipt.at(-1).release; const mainBytes = fs.readFileSync(lock, "utf8"); const recoveryBytes = fs.readFileSync(recovery, "utf8");
    try {
      assert.equal(initial.cause, cleanup); assert.equal(initial.status, "unknown");
      assert.deepEqual(new Set(initial.locks.map((row) => row.resource)), new Set(["main", "recovery"]));
      assert.equal(digest(JSON.parse(mainBytes).id), initial.writer); assert.equal(digest(JSON.parse(recoveryBytes).id), initial.writer);
      const bad = [
        { status: "confirmed", writer: initial.writer },
        { ...proof(initial), locks: [{ resource: "recovery", status: "confirmed" }] },
        { ...proof(initial), locks: [{ resource: "main", status: "unknown" }, { resource: "recovery", status: "confirmed" }] },
      ];
      for (const release of bad) assert.throws(() => ended(...receipt.slice(0, 4), { release }), /BINDING/);
      await turn(); assert.equal(settled, false); assert.deepEqual(events, []);
      armed = false; remove(recovery, recoveryBytes);
      const partial = ended(...receipt.slice(0, 4), { release: { status: "unknown", writer: initial.writer,
        locks: [{ resource: "main", status: "unknown" }, { resource: "recovery", status: "confirmed" }] } });
      assert.deepEqual(partial.first.locks, initial.locks); assert.equal(partial.first.cause, cleanup);
      assert.equal(partial.current.status, "unknown"); assert.equal(partial.history.length, 2);
      assert.equal(Object.isFrozen(partial.first), true); assert.equal(Object.isFrozen(partial.first.locks), true);
      assert.throws(() => ended(...receipt.slice(0, 4), { release: initial }), /BINDING/);
      await turn(); assert.equal(settled, false); assert.deepEqual(events, []); assert.equal(fs.readFileSync(lock, "utf8"), mainBytes);
    } finally {
      armed = false;
      if (fs.existsSync(recovery)) remove(recovery, recoveryBytes);
      if (fs.existsSync(lock)) remove(lock, mainBytes);
      if (!settled) ended(...receipt.slice(0, 4), { release: proof(initial) });
      await operation; t.mock.restoreAll(); syncBuiltinESMExports();
    }
    const failure = (await operation).error;
    assert.equal(failure.original, cleanup); assert.equal(failure.termination.firstRelease.cause, cleanup);
    assert.equal(failure.termination.releaseHistory.length, 3);
    assert.ok(failure.termination.release.locks.every((row) => row.status === "confirmed"));
    assert.equal(events.filter((row) => row === "activate").length, 0); assert.equal(events.filter((row) => row === "abort").length, 6);
  }, { closed: true });
});

test("release evidence: shared reopen retains validation and main-lock cleanup failure", (t) => {
  const book = partition(t, "reporter", {}); const lock = book.file + ".lock";
  const first = new Error("FIRST_RECORD_REFUSED");
  book.witness.head = () => { fs.chmodSync(book.directory, 0o500); throw first; };
  const session = writerSession(digest("deployment"), () => {});
  try {
    assert.throws(() => session.reopen("reporter", book), (error) => {
      assert.equal(error.message, "JOURNAL_RELEASE_UNKNOWN"); assert.equal(error.cause, first);
      assert.equal(error.cleanup.code, "EACCES"); assert.equal(error.release.cause, error.cleanup);
      assert.deepEqual(error.release.locks, [{ resource: "main", status: "unknown" }]);
      assert.equal(error.release.writer, digest(JSON.parse(fs.readFileSync(lock, "utf8")).id)); return true;
    });
  } finally {
    fs.chmodSync(book.directory, 0o700); session.close();
    if (fs.existsSync(lock)) remove(lock, fs.readFileSync(lock, "utf8"));
  }
});

for (const role of ["intake", "reporter", "session"]) test(`release evidence: shared journal returns cleanup evidence, ${role}`, (t) => {
  const name = role === "session" ? "channel" : role;
  const book = partition(t, name, {}); const lock = book.file + ".lock"; const recovery = lock + ".recovery";
  const foreign = JSON.stringify({ id: "prior-writer", pid: process.pid }); fs.writeFileSync(lock, foreign, { flag: "wx", mode: 0o600 });
  const first = new Error("FIRST_" + role.toUpperCase() + "_REFUSED"); const head = book.witness.head;
  book.witness.retired = () => false;
  book.witness.head = (...args) => { if (fs.existsSync(recovery)) { fs.chmodSync(book.directory, 0o500); throw first; } return head(...args); };
  const session = writerSession(digest("deployment"), () => {});
  let failure;
  try {
    try { if (role === "session") session.reopen(name, book); else journal(book.directory, name, book.witness); }
    catch (error) { failure = error; }
    assert.equal(failure.message, "JOURNAL_RELEASE_UNKNOWN"); assert.equal(failure.cause, first);
    assert.equal(failure.cleanup.code, "EACCES"); assert.equal(failure.release.cause, failure.cleanup);
    assert.equal(failure.release.status, "unknown"); assert.deepEqual(failure.release.locks, [{ resource: "recovery", status: "unknown" }]);
    assert.equal(failure.release.writer, digest(JSON.parse(fs.readFileSync(recovery, "utf8")).id));
    assert.equal(fs.readFileSync(lock, "utf8"), foreign);
  } finally {
    fs.chmodSync(book.directory, 0o700); session.close();
    if (fs.existsSync(recovery)) remove(recovery, fs.readFileSync(recovery, "utf8")); remove(lock, foreign);
  }
});

test("release evidence: no current lock preserves the plain refusal", (t) => {
  const book = partition(t, "intake", {}); const lock = book.file + ".lock"; const recovery = lock + ".recovery";
  const bytes = JSON.stringify({ id: "foreign", pid: process.pid });
  fs.writeFileSync(lock, bytes, { flag: "wx", mode: 0o600 }); fs.writeFileSync(recovery, bytes, { flag: "wx", mode: 0o600 });
  book.witness.retired = () => false;
  try { assert.throws(() => journal(book.directory, "intake", book.witness), (error) => error.code === "EEXIST" && error.release === undefined); }
  finally { remove(lock, bytes); remove(recovery, bytes); }
});

test("release evidence: authenticated command without a terminal cannot supply a refusal", async (t) => {
  await withHandoff(t, async ({ s, states, resume }) => {
    const expected = binding(s, states); const events = watch(s);
    const failure = controllerCommandFailure({ exit: 1, stdout: [], stderr: ["BOOT_DENIED"] }, expected);
    await assert.rejects(resume(async () => { throw failure; }), (error) => error === failure && error.commandFailure === undefined);
    assert.equal(events.filter((row) => row === "activate").length, 0);
    assert.throws(() => controllerCommandFailure({ exit: 0, stdout: [], stderr: ["BOOT_DENIED"] }, expected), /BINDING/);
  }, { closed: true });
});
