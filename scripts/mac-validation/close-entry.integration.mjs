// Real role entry and journals; only Git objects and GitHub GET use test transports.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { directory, fixture } from "./fixture.mjs";
import { witnessStore } from "./evidence.mjs";
import { writerSession, journal } from "./journal.mjs";
import { branch, digest } from "./policy.mjs";

for (const role of ["intake", "reporter"]) for (const business of [true, false])
test(`actual role close: ${role}, business refusal=${business}`, async (t) => {
  const f = fixture(); const root = directory(t); const lock = join(root, role + ".json.lock");
  const witness = witnessStore(directory(t), f.config.deployment, role);
  if (business) journal(root, role, witness, role === "intake" ? { headers: [], rejected: {} } : {}).close();
  const session = writerSession(f.config.deployment, () => {});
  const first = new Error("FIRST_" + role.toUpperCase() + "_REFUSAL");
  t.mock.module("./objects.mjs", { namedExports: { objects: () => ({ checkMirror: () => {} }), synchronize: () => assert.fail("sync") } });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.method, "GET"); assert.ok(url.includes("/git/ref/"));
    return { ok: true, json: () => ({ ref: branch, object: { type: "commit", sha: "1".repeat(40) } }) };
  });
  const capabilities = { directory: root, witness: session.watch(role, witness), valid: () => true };
  if (role === "intake") Object.assign(capabilities, { webhook: f.keys.webhook, capture: () => assert.fail("capture"),
    header: () => assert.fail("header"), read: () => { fs.chmodSync(root, 0o500); throw first; } });
  else Object.assign(capabilities, { mirror: directory(t), reader: "synthetic-reader", writer: "synthetic-writer",
    authority: () => assert.fail("authority"), gate: { candidate: () => { fs.chmodSync(root, 0o500); throw first; } } });
  if (!business) {
    // Keep the real role entry open through its business operation, then fail only unlink.
    const unlink = fs.unlinkSync;
    t.mock.method(fs, "unlinkSync", (path) => {
      if (path === lock) throw Object.assign(new Error("CLOSE_ONLY"), { code: "EACCES" });
      return unlink(path);
    });
    syncBuiltinESMExports();
  }
  try {
    const { run } = await import("./runtime.mjs?close-origin");
    await assert.rejects(run(role, business ? (role === "intake" ? "accept" : "report") : "init", [digest("task")],
      { config: f.config, keys: f.keys, capabilities }), (error) => {
      assert.equal(error.message, "JOURNAL_RELEASE_UNKNOWN"); assert.equal(error.cause, business ? first : undefined);
      assert.equal(error.cleanup.code, "EACCES"); assert.equal(error.release.cause, error.cleanup);
      assert.equal(error.release.writer, digest(JSON.parse(fs.readFileSync(lock, "utf8")).id));
      assert.deepEqual(error.release.locks, [{ resource: "main", status: "unknown" }]); return true;
    });
  } finally {
    fs.chmodSync(root, 0o700); t.mock.restoreAll();
    syncBuiltinESMExports();
    if (fs.existsSync(lock)) fs.unlinkSync(lock); session.close();
  }
});
