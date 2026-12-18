import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { commandResult } from "../mac-validation-bootstrap.mjs";
import { controllerReply, controllerRefusal } from "./evidence.mjs";
import { withHandoff } from "./handoff-fixture.mjs";
import { digest } from "./policy.mjs";

const manifest = { roles: Object.fromEntries(["controller", "reporter", "intake", "manager", "verifier", "guest", "mirror"]
  .map((role, i) => [role, { uid: 61298 + i }])) };

for (const fault of ["controller", "readback", "gate", "none", "audit"]) test(`bootstrap entry: actual controller refusal, ${fault}`, async (t) => {
  await withHandoff(t, async ({ s, states, resume }) => {
    s.supervision.abort = (role, owner) => {
      if (role === "reporter") return false;
      states.set(role, { action: "abort", owner });
      return true;
    };
    let raw;
    let expected;
    let adapterFailure;
    await assert.rejects(resume(async () => {
      try {
        const nonce = randomBytes(32).toString("hex");
        const ownerId = states.get("gate").owner;
        const child = spawnSync(process.execPath, ["--experimental-test-module-mocks",
          fileURLToPath(new URL("./controller-process.integration.mjs", import.meta.url)), fault, nonce, "entry", ownerId],
        { encoding: "utf8", env: { PATH: process.env.PATH, LANG: "C", TZ: "UTC" }, stdio: ["ignore", "pipe", "pipe"], timeout: 15000 });
        assert.equal(child.status, 1);
        assert.equal(child.signal, null);
        assert.notEqual(child.pid, process.pid);
        const lines = child.stdout.split("\n").filter((line) => line.startsWith("{"));
        assert.equal(lines.length, 1);
        raw = JSON.parse(lines[0]);
        expected = { deployment: s.f.config.deployment, nonce, ownerId, taskId: s.taskId, checkId: s.checkId, candidateKey: s.key };
        // This fixture knows the child it launched. Real UID/connection
        // authentication must precede decoding in the installed adapter.
        const refusal = controllerRefusal(raw, expected);
        return Promise.reject(refusal);
      } catch (error) { adapterFailure = error; throw error; }
    }), (error) => {
      if (adapterFailure) throw adapterFailure;
      assert.equal(error.message, "AUDIT_INVALID");
      assert.equal(error.source, "controller");
      assert.equal(error.stage, fault === "audit" ? "audit" : "report");
      assert.equal(error.cause.message, "CHECKPOINT_BINDING");
      assert.equal(error.readback.status, "matched");
      assert.equal(error.registration.status, ["none", "audit"].includes(fault) ? "confirmed" : "unknown");
      if (fault === "audit") assert.equal(error.freeze, undefined);
      else assert.equal(error.freeze.status, fault === "gate" ? "unknown" : "confirmed");
      assert.equal(error.rollback.ownerId, expected.ownerId);
      assert.equal(error.rollback.withdrawals.length, 6);
      assert.equal(error.rollback.withdrawals.find((row) => row.role === "reporter").status, "refused");
      return true;
    });
    for (const key of ["deployment", "nonce", "ownerId", "taskId", "checkId", "candidateKey"]) {
      assert.throws(() => controllerRefusal(raw, { ...expected, [key]: key === "checkId" ? expected.checkId + 1 : digest(key) }), /BINDING/);
    }
    assert.ok([...states.values()].every((row) => row.action !== "activate"));
    await assert.rejects(resume(() => assert.fail("cached success")), /RETIRED/);
    s.unchanged();
  }, { deployment: digest(manifest) });
});

test("bootstrap entry: public diagnostics cannot become a current controller refusal", async () => {
  const binding = { deployment: digest("deployment"), nonce: digest("nonce"), ownerId: digest("owner"),
    taskId: digest("task"), checkId: 7, candidateKey: digest("candidate") };
  const spoof = Object.assign(new Error("AUDIT_INVALID"), { source: "controller", stage: "report",
    cause: new Error("PRIVATE_DETAIL"), readback: { ...binding, status: "matched" },
    audit: { candidateKey: binding.candidateKey }, freeze: { status: "confirmed" }, registration: { status: "confirmed" } });
  const stdout = [];
  const stderr = [];
  const rc = await commandResult(() => controllerReply(binding, async () => { throw spoof; }),
    (line) => stdout.push(line), (line) => stderr.push(line));
  assert.equal(rc, 1);
  assert.deepEqual(stdout, []);
  assert.deepEqual(stderr, ["BOOT_DENIED"]);
});

test("bootstrap entry: generic bootstrap failure and normal result keep exit semantics", async () => {
  const stdout = [];
  const stderr = [];
  assert.equal(await commandResult(async () => { throw new Error("PRIVATE_DETAIL"); },
    (line) => stdout.push(line), (line) => stderr.push(line)), 1);
  assert.deepEqual(stdout, []);
  assert.deepEqual(stderr, ["BOOT_DENIED"]);
  assert.equal(await commandResult(async () => ({ reconciled: true }), (line) => stdout.push(line), assert.fail), 0);
  assert.equal(await commandResult(async () => ({ alerts: [{ code: "REPORT_CONFLICT" }] }),
    (line) => stdout.push(line), assert.fail), 1);
});

test("bootstrap entry: uninstalled command refuses before deployment admission", () => {
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("../mac-validation-bootstrap.mjs", import.meta.url)),
    "controller", "resume", digest("task"), "7"],
  { encoding: "utf8", env: { PATH: process.env.PATH, LANG: "C", TZ: "UTC" }, timeout: 5000 });
  assert.equal(child.status, 1);
  assert.equal(child.signal, null);
  assert.equal(child.stdout, "");
  assert.equal(child.stderr.trim(), "BOOT_DENIED");
});

test("bootstrap entry: a signed target not matching the actual reader has no refusal projection", () => {
  const child = spawnSync(process.execPath, ["--experimental-test-module-mocks",
    fileURLToPath(new URL("./controller-process.integration.mjs", import.meta.url)),
    "binding", digest("nonce"), "entry", digest("owner")],
  { encoding: "utf8", env: { PATH: process.env.PATH, LANG: "C", TZ: "UTC" }, timeout: 15000 });
  assert.equal(child.status, 1);
  assert.equal(child.signal, null);
  assert.equal(child.stdout.split("\n").filter((line) => line.startsWith("{")).length, 0);
  assert.ok(child.stderr.includes("BOOT_DENIED"));
});
