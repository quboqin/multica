// Child harness keeps experimental module mocking out of the default test runner.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { directory } from "./fixture.mjs";
import { scenario } from "./succession-fixture.mjs";
import { digest } from "./policy.mjs";
import { provision } from "./provider.mjs";

const manifest = { roles: Object.fromEntries(["controller", "reporter", "intake", "manager", "verifier", "guest", "mirror"]
  .map((role, index) => [role, { uid: 61298 + index }])) };
const grant = () => ({ manifest, deployment: digest(manifest), expiry: Date.now() + 60_000 });
const connection = (role, extra = {}) => ({ role, deployment: digest(manifest), uid: manifest.roles[role].uid, ...extra });

test("role: protected provision and run resume only the original Check", async (t) => {
  const s = await scenario(t, digest(manifest));
  s.hold();
  await s.resume(async (c) => {
    t.mock.method(Date, "now", s.f.now);
    t.mock.module("./objects.mjs", { namedExports: { objects: () => s.f.git, synchronize: () => assert.fail("mirror write") } });
    t.mock.method(globalThis, "fetch", async (url, options) => {
      assert.equal(options.method, "GET");
      const path = url.slice(url.indexOf("/repos/quboqin/multica") + "/repos/quboqin/multica".length);
      return { ok: true, json: () => s.f.github.get(path) };
    });
    const endpoint = connection("controller", { ...c, mirror: directory(t), reader: "synthetic-reader",
      socket: join(directory(t), "socket"), managerKey: randomBytes(32), valid: () => true,
      gate: { ...c.gate, registerRetry: () => assert.fail("excess grant") },
      reporter: () => assert.fail("write"), authority: s.f.authority, archive: s.archive });
    const capabilities = await provision("controller", grant(), async () => endpoint);
    assert.equal(capabilities.archive, undefined);
    assert.equal(capabilities.gate.registerRetry, undefined);
    assert.equal(capabilities.witness.maintenance, undefined);
    const { run: installed } = await import("./runtime.mjs?protected-test");
    const result = await installed("controller", "resume", [s.taskId, String(s.checkId)],
      { config: s.f.config, keys: s.f.keys, capabilities });
    assert.deepEqual(result, { reconciled: true, taskId: s.taskId, checkId: s.checkId });
    await assert.rejects(installed("controller", "resume", [s.taskId, String(s.checkId)],
      { config: s.f.config, keys: s.f.keys, capabilities }), /RETIRED/);
  });
  assert.equal(s.books.approvals.read()[s.id].rejected, "REPORT_PENDING");
  s.unchanged();
});
