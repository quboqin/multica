import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { withHandoff } from "./handoff-fixture.mjs";
import { partition } from "./succession-fixture.mjs";
import { entrypoint } from "./fixture.mjs";
import { journal } from "./journal.mjs";
import { locked } from "./store.mjs";
import { control } from "./runtime.mjs";
import { controllerReply, controllerCommandFailure } from "./evidence.mjs";
import { commandResult } from "../mac-validation-bootstrap.mjs";
import { closedFailure, readClosed } from "./checks.mjs";
import { digest } from "./policy.mjs";

const caught = (p) => p.then((value) => ({ value }), (error) => ({ error }));
const binding = (s, states) => ({ deployment: s.f.config.deployment, ownerId: states.get("gate").owner,
  taskId: s.taskId, checkId: s.checkId, candidateKey: s.key, nonce: digest("close origin") });
function remove(path) { const bytes = fs.readFileSync(path, "utf8"); assert.equal(fs.readFileSync(path, "utf8"), bytes); fs.unlinkSync(path); assert.equal(fs.existsSync(path), false); }

for (const mode of ["frozen", "audit-unverified"]) test(`close origin: authenticated original ${mode} retains withdrawal receipts`, async (t) => {
  await withHandoff(t, async ({ s, c, states, resume }) => {
    const events = []; let original; let receipt; let frame;
    s.supervision.activate = () => { events.push("activate"); return true; };
    s.supervision.abort = (role) => { events.push(role); if (role === "intake") throw new Error("ACK_LOST"); return role !== "reporter"; };
    const ended = c.witness.recovery.ended;
    const endpoint = { ...c, witness: { ...c.witness, recovery: { ...c.witness.recovery,
      ended: (...args) => { receipt = args.at(-1); original = receipt.error; return ended(...args); },
    } } };
    let services = s.f;
    if (mode === "frozen") {
      const first = Object.freeze(new Error("FIRST_WITNESS_REFUSAL"));
      endpoint.witness.head = () => { throw first; };
    } else {
      const authority = s.f.authority; let old;
      await assert.rejects(readClosed({ ...s.f, sequence: () => s.view().sequence, authority: async (request) => {
        const { record } = await authority(request); record.target = "wrong";
        return { record, signature: s.f.seal("witness", "checkpoint", record) };
      } }, structuredClone(s.history()[0])), (error) => { old = error; return true; });
      services = { ...s.f, authority: async () => { throw old; } };
    }
    const result = await caught(resume(async () => {
      const stdout = []; const stderr = [];
      const expected = binding(s, states);
      const exit = await commandResult(() => controllerReply(expected,
        () => control("resume", [s.taskId, s.checkId], endpoint, services, s.f.manager)),
      (line) => stdout.push(line), (line) => stderr.push(line));
      frame = { exit, stdout, stderr }; throw controllerCommandFailure(frame, expected);
    }));
    t.diagnostic(JSON.stringify({ mode, command: frame, original: original?.message, result: result.error?.message,
      terminal: receipt?.status, release: receipt?.release.status, withdrawals: events.filter((row) => row !== "activate").length }));
    assert.deepEqual(frame, { exit: 1, stdout: [], stderr: ["BOOT_DENIED"] });
    assert.equal(receipt.status, "rejected"); assert.equal(receipt.release.status, "confirmed");
    assert.equal(result.error.original, original); assert.equal(result.error.cause, original);
    assert.equal(result.error.message, mode === "frozen" ? "FIRST_WITNESS_REFUSAL" : "AUDIT_UNVERIFIED");
    assert.equal(result.error.commandFailure.message, "BOOT_DENIED");
    assert.equal(result.error.termination.release.status, "confirmed");
    assert.equal(events.includes("activate"), false); assert.equal(events.length, 6);
    const rows = result.error.rollback.withdrawals;
    assert.equal(rows.length, 6); assert.equal(rows.find((row) => row.role === "intake").status, "unknown");
    assert.equal(rows.find((row) => row.role === "reporter").status, "refused");
    assert.equal(rows.filter((row) => row.status === "confirmed").length, 4);
    assert.equal(Object.hasOwn(original, "commandFailure"), false); assert.equal(Object.hasOwn(original, "rollback"), false);
    assert.equal(result.error.audit, undefined); assert.equal(result.error.readback, undefined); assert.equal(result.error.source, undefined);
    if (mode === "audit-unverified") assert.equal(closedFailure(original).source, "audit_unverified");
    s.unchanged();
  }, { closed: true });
});

test("close origin: actual intake and reporter entrypoints retain business then close failure", () => {
  const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath, ["--experimental-test-module-mocks", "--test", "--test-reporter=tap",
    fileURLToPath(new URL("./close-entry.integration.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 20_000 });
  assert.equal(child.status, 0, child.stdout + child.stderr);
  assert.match(child.stdout, /# tests 4\n# suites 0\n# pass 4\n# fail 0/);
});

for (const business of [true, false]) test(`close origin: ordinary controller lock, business refusal=${business}`, async (t) => {
  const s = await entrypoint(t); const first = new Error("FIRST_CONTROLLER_REFUSAL");
  const lock = join(s.c.directory, "controller.json.lock");
  try {
    await assert.rejects(locked(s.c.directory, s.f.config, () => {
      fs.chmodSync(s.c.directory, 0o500); if (business) throw first; return {};
    }, undefined, s.c.witness, s.f.keys), (error) => {
      assert.equal(error.message, "JOURNAL_RELEASE_UNKNOWN"); assert.equal(error.cause, business ? first : undefined);
      assert.equal(error.cleanup.code, "EACCES"); assert.equal(error.release.cause, error.cleanup);
      assert.equal(error.release.writer, digest(JSON.parse(fs.readFileSync(lock, "utf8")).id));
      assert.deepEqual(error.release.locks, [{ resource: "main", status: "unknown" }]); return true;
    });
  } finally { fs.chmodSync(s.c.directory, 0o700); if (fs.existsSync(lock)) remove(lock); }
});

for (const fault of ["partial-write", "sync", "sync-cleanup"]) for (const observed of [false, true])
test(`close origin: exclusive main initialization ${fault}, observed=${observed}`, (t) => {
  const book = partition(t, "intake", {}); const lock = book.file + ".lock";
  const first = Object.assign(new Error("FIRST_LOCK_IO"), { code: "EIO" });
  const write = fs.writeFileSync; const sync = fs.fsyncSync; let fd; let armed = true;
  const seen = []; const failures = [];
  t.mock.method(fs, "writeFileSync", (path, ...args) => {
    if (armed && typeof path === "number") {
      fd = path;
      if (fault === "partial-write") { write(path, "{"); throw first; }
    }
    return write(path, ...args);
  });
  t.mock.method(fs, "fsyncSync", (file) => {
    if (armed && fault.startsWith("sync") && file === fd) {
      armed = false; if (fault === "sync-cleanup") fs.chmodSync(book.directory, 0o500); throw first;
    }
    return sync(file);
  });
  syncBuiltinESMExports();
  const lifecycle = observed ? { acquired: (writer, resource) => seen.push({ writer, resource, status: "unknown" }),
    released: (writer, resource) => seen.push({ writer, resource, status: "confirmed" }), failed: (cause) => failures.push(cause) } : undefined;
  try {
    assert.throws(() => journal(book.directory, "intake", book.witness, undefined, lifecycle), (error) => {
      t.diagnostic(JSON.stringify({ fault, observed, result: error.message, exists: fs.existsSync(lock), release: error.release?.status }));
      if (observed) {
        assert.equal(error, first); assert.equal(seen.length, fault === "sync" ? 2 : 1);
      } else {
        assert.equal(error.cause, first); assert.equal(error.release.status, fault === "sync" ? "confirmed" : "unknown");
        assert.match(error.release.writer, /^[0-9a-f]{64}$/);
        assert.deepEqual(error.release.locks, [{ resource: "main", status: fault === "sync" ? "confirmed" : "unknown" }]);
      }
      assert.equal(fs.existsSync(lock), fault !== "sync");
      if (fault === "sync-cleanup") {
        const cleanup = observed ? failures[0] : error.cleanup;
        assert.equal(cleanup.code, "EACCES");
        const writer = observed ? seen[0].writer : error.release.writer;
        assert.equal(writer, digest(JSON.parse(fs.readFileSync(lock, "utf8")).id));
      }
      return true;
    });
  } finally {
    armed = false; t.mock.restoreAll(); syncBuiltinESMExports();
    fs.chmodSync(book.directory, 0o700); if (fs.existsSync(lock)) remove(lock);
  }
});

test("close origin: failed exclusive creation keeps a foreign lock and raw refusal", (t) => {
  const book = partition(t, "intake", {}); const lock = book.file + ".lock";
  const bytes = JSON.stringify({ id: "foreign", pid: process.pid }); fs.writeFileSync(lock, bytes, { flag: "wx", mode: 0o600 });
  try {
    assert.throws(() => journal(book.directory, "intake", book.witness), (error) => error.code === "EEXIST" && error.release === undefined);
    assert.equal(fs.readFileSync(lock, "utf8"), bytes);
  } finally { remove(lock); }
});
