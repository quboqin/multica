// Separate controller process. Local supervisor admission and identity are
// fixture ports; provision/run, reader, files and witness operations are real.
import test from "node:test";
import assert from "node:assert/strict";
import { writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { directory } from "./fixture.mjs";
import { scenario, loseReadback } from "./succession-fixture.mjs";
import { digest } from "./policy.mjs";
import { provision } from "./provider.mjs";
import { controllerReply } from "./evidence.mjs";
import { commandResult } from "../mac-validation-bootstrap.mjs";

const [fault, nonce, mode, ownerId] = process.argv.slice(2);
const manifest = { roles: Object.fromEntries(["controller", "reporter", "intake", "manager", "verifier", "guest", "mirror"]
  .map((role, i) => [role, { uid: 61298 + i }])) };

test("independent controller provision/run", async (t) => {
  const s = await scenario(t, digest(manifest));
  s.hold();
  if (fault === "audit") await s.resume();
  const authority = s.f.authority;
  s.f.authority = async (request) => {
    const { record } = await authority(request);
    if (request.purpose === "report" || fault === "audit" && request.purpose === "audit") record.target = "wrong binding";
    return { record, signature: s.f.seal("witness", "checkpoint", record) };
  };
  if (fault === "gate") {
    loseReadback(s.books.gate.witness, (state) => state[s.key]?.conflict);
    const commit = s.c.witness.commit;
    s.c.witness.commit = (...args) => { s.f.gate.status(s.key); return commit(...args); };
  } else if (fault === "readback") {
    loseReadback(s.c.witness, (state) => state.jobs[s.key]?.conflict);
  } else if (fault === "controller") {
    const commit = s.c.witness.commit;
    s.c.witness.commit = (...args) => {
      if (JSON.parse(args[3]).state.jobs[s.key].conflict) throw new Error("CONTROL_SAVE_FAILED");
      return commit(...args);
    };
  }
  t.mock.method(Date, "now", s.f.now);
  t.mock.module("./objects.mjs", { namedExports: { objects: () => s.f.git, synchronize() { assert.fail("mirror write"); } } });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.method, "GET");
    const path = url.slice(url.indexOf("/repos/quboqin/multica") + "/repos/quboqin/multica".length);
    return { ok: true, json: () => s.f.github.get(path) };
  });
  const witness = { ...s.c.witness, role: "controller", deployment: s.f.config.deployment,
    head: (...args) => s.c.witness.head(...args), commit: (...args) => s.c.witness.commit(...args),
    ordinary: (fn) => fn, failed() {},
    recovery: { begin: () => ({ permit: digest("fixture admission") }), ended() {}, guard() {}, matches: () => true, verify() {} } };
  const endpoint = { ...s.c, witness, ...s.f.sources.channel, gate: s.f.gate,
    settle: s.c.settle ?? s.f.sources.approvals.settle, role: "controller", uid: 61298, deployment: s.f.config.deployment,
    mirror: directory(t), reader: "synthetic-reader", socket: join(directory(t), "socket"), managerKey: randomBytes(32),
    reporter: () => assert.fail("report write"), authority: s.f.authority, valid: () => true };
  const grant = { manifest, deployment: s.f.config.deployment, expiry: s.f.now() + 60_000 };
  const capabilities = await provision("controller", grant, async () => endpoint);
  const { run } = await import("./runtime.mjs?independent-controller");
  if (mode === "entry") {
    // Admission/identity remain fixture ports. The deployed adapter and final
    // CLI handler project the real provision/run refusal without a test pipe.
    const binding = { deployment: grant.deployment, nonce, ownerId, taskId: s.taskId, checkId: s.checkId, candidateKey: fault === "binding" ? digest("other") : s.key };
    process.exitCode = await commandResult(() => controllerReply(binding,
      () => run("controller", "resume", [s.taskId, String(s.checkId)], { config: s.f.config, keys: s.f.keys, capabilities })),
    (line) => writeSync(1, line + "\n"), (line) => writeSync(2, line + "\n"));
    s.unchanged();
    return;
  }
  let rejected;
  try { await run("controller", "resume", [s.taskId, String(s.checkId)], { config: s.f.config, keys: s.f.keys, capabilities }); }
  catch (error) { rejected = error; }
  assert.ok(rejected instanceof Error);
  // The test transport sends bounded codes only. No stack, token or key.
  const state = (value) => value && { status: value.status, cause: value.cause && { message: value.cause.message } };
  writeSync(3, JSON.stringify({ nonce, pid: process.pid, deployment: s.f.config.deployment, taskId: s.taskId,
    checkId: s.checkId, candidateKey: s.key, message: rejected.message, source: rejected.source, stage: rejected.stage,
    cause: rejected.cause && { message: rejected.cause.message }, readback: rejected.readback,
    freeze: state(rejected.freeze), registration: state(rejected.registration) }));
  s.unchanged();
});
