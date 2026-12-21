import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digest, commands, limits, policy, utc } from "./policy.mjs";
import { fixture, memoryWitness } from "./fixture.mjs";
import { isolation, inventoryDigest, resultOf } from "./manager.mjs";
import { nativeDriver, nativeTerminal, nativeReclamation } from "./native.mjs";
import { openManager } from "./service.mjs";

async function evidence() {
  const f = fixture(["scripts/install.sh"]);
  const job = await f.submit();
  await f.step();
  const { lease: token, plan } = job.history.install[0];
  const binding = digest(token);
  const supervisor = digest("native supervisor");
  const observer = digest("native observer");
  const identity_digest = digest("exclusive uid");
  const site_digest = digest("reviewed site");
  const resources = { kind: "native-v1", permit: digest("permit"), workspace: digest("workspace"), service: digest("service") };
  const proof = { kind: "native-v1", image_digest: token.image_digest, host_arch: "arm64", os: "darwin", arch: "arm64",
    os_version: "27.3.0", go_version: "1.27.4", bash_version: "3.2.57", bsd_tools: true, binding, policy_digest: policy,
    identity_digest, site_digest, supervisor, observer, offline: true, private_user: true, no_credentials: true,
    fresh: true, read_only: true, no_delegation: true, exclusive_identity: true, clean_sentinel: true };
  const read = (role) => ({ role, binding, identity_digest, site_digest, at: f.now(), tasks: 0, unknown: 0,
    baseline_unchanged: true, inventory_digest: digest("same kernel inventory"), evidence_digest: digest(role) });
  const inventory = { kind: "native-v1", binding, task_id: token.task_id, generation: token.generation, tested_sha: token.tested_sha,
    policy_digest: policy, identity_digest, site_digest, supervisor, observer, revoked_at: f.now(), verified_at: f.now(),
    resources, removed: resources, driver: [], independent: [], fenced: true, disarmed: true, permit_removed: true,
    writes_removed: true, service_removed: true, next_clean: true, primary: read(supervisor), secondary: read(observer) };
  const receipt = { schema: 1, ...Object.fromEntries(["task_id", "generation", "tested_sha", "input_digest", "lease_digest", "image_digest"].map((key) => [key, token[key]])),
    os: "darwin", arch: "arm64", os_version: proof.os_version, bash_version: proof.bash_version, go_version: "1.27.4",
    ...commands.install, started_at: token.issued_at, finished_at: utc(f.now()), collected_at: utc(f.now()), duration_ms: 0,
    exit_code: 0, signal: null, timed_out: false, reason: "PASS", evidence_digest: digest("protected probe") };
  const reply = { binding, state: "finished", first_reason: "PASS", revoked_at: f.now(), isolation: proof, inventory,
    cleanup: { kind: "native-v1", stopped: true, permit_removed: true, writes_removed: true, service_removed: true,
      no_residue: true, verified_at: utc(f.now()), inventory_digest: inventoryDigest(binding, inventory) }, receipt,
    started_at: receipt.started_at, finished_at: receipt.finished_at, observation: { execution: "started", exit_code: 0, signal: null } };
  return { f, token, plan, binding, proof, inventory, resources, reply };
}

test("native: complete native receipts use task reclamation without VM flags", async () => {
  const e = await evidence();
  isolation(e.proof, e.token.image_digest, e.token);
  assert.equal(resultOf(e.plan, e.token, e.reply, e.f.now()).reason, "PASS");
  assert.equal(resultOf(e.plan, e.token, { ...e.reply, state: "destroyed" }, e.f.now()).reason, "MISSING");
  assert.throws(() => isolation(e.proof, e.token.image_digest), /ISOLATION/);
});

test("native: same lease, identity, policy and both endpoint identities are mandatory", async () => {
  const e = await evidence();
  for (const change of [{ task_id: digest("other") }, { generation: e.token.generation + 1 },
    { tested_sha: "f".repeat(40) }, { policy_digest: digest("wrong") }, { identity_digest: digest("wrong") },
    { binding: digest("wrong") }, { site_digest: digest("wrong") }, { observer: e.proof.supervisor }]) {
    const reply = structuredClone(e.reply);
    Object.assign(reply.inventory, change);
    assert.throws(() => nativeTerminal(e.token, reply, e.f.now()));
  }
  for (const field of ["offline", "fresh", "read_only", "no_delegation", "exclusive_identity", "clean_sentinel"]) {
    assert.throws(() => isolation({ ...e.proof, [field]: false }, e.token.image_digest, e.token));
  }
});

test("native: unknown processes, drift, one reader and old or late readbacks cannot prove cleanup", async () => {
  const e = await evidence();
  for (const change of [{ tasks: 1 }, { unknown: 1 }, { baseline_unchanged: false }, { at: e.f.now() - 1 },
    { inventory_digest: digest("different") }, { evidence_digest: e.inventory.primary.evidence_digest },
    { role: e.inventory.supervisor }]) {
    const proof = structuredClone(e.inventory);
    Object.assign(proof.secondary, change);
    assert.throws(() => inventoryDigest(e.binding, proof));
  }
  for (const field of ["permit_removed", "writes_removed", "service_removed", "next_clean", "disarmed", "fenced"]) {
    assert.throws(() => inventoryDigest(e.binding, { ...e.inventory, [field]: false }));
  }
  assert.throws(() => inventoryDigest(e.binding, { ...e.inventory, verified_at: e.f.now() + limits.destroy + 1 }));
});

test("native: VM cleanup and native cleanup cannot substitute for each other", async () => {
  const e = await evidence();
  for (const change of [{ isolation: e.f.isolation }, { inventory: { never_claimed: true } },
    { cleanup: { ...e.reply.cleanup, kind: undefined } }, { inventory: { ...e.inventory, powered_off: true } }]) {
    assert.throws(() => resultOf(e.plan, e.token, { ...e.reply, ...change }, e.f.now()));
  }
  assert.throws(() => isolation({ ...e.f.isolation, kind: "native-v1" }, e.token.image_digest, e.token));
});

test("native: installed driver requires independently authenticated readback", async () => {
  const e = await evidence();
  const primary = { identity: e.proof.supervisor, available() {}, inventory() {}, start() {}, observe() {},
    prepare: async () => ({ binding: e.binding, resources: e.resources, isolation: e.proof }),
    destroy: async () => ({ binding: e.binding, native: e.inventory }) };
  const secondary = { identity: e.proof.observer, list: async () => ["residue"], read: async () => e.inventory.secondary };
  const driver = nativeDriver(primary, secondary);
  await driver.clone(e.binding, e.token.image_digest);
  await assert.rejects(driver.clone(digest("wrong"), e.token.image_digest));
  await assert.rejects(driver.fenceAndDestroy(e.binding, e.resources), /CLEANUP/);
  secondary.list = async () => [];
  await driver.fenceAndDestroy(e.binding, e.resources);
  assert.throws(() => nativeDriver(primary, primary));
});

test("native: real record shapes require independent bytes and actual service retirement", async () => {
  const e = await evidence();
  const sorted = (value) => Buffer.from(JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))));
  const read = { clear: true, inventory_digest: digest("baseline") };
  const secondary = { ...read, binding: e.binding, at: e.f.now(), role: "observer" };
  const primary = { schema: 1, kind: "native-processes", binding: e.binding, generation: e.token.generation,
    tested_sha: e.token.tested_sha, policy_digest: policy, identity_digest: e.proof.identity_digest,
    primary: read, supervisor_digest: digest(sorted(read)), observer_digest: digest(sorted(secondary)),
    started_at: e.f.now(), verified_at: e.f.now(), stop: { binding: e.binding, at: e.f.now(), cause: "WITHDRAWN", monotonic_at: 123 },
    exit_code: 0, signal: null, processes_clear: true, writes_removed: true, permit_removed: true };
  const retirement = { binding: e.binding, supervisor: e.proof.supervisor, observer: e.proof.observer,
    verified_at: e.f.now(), service_removed: true, next_clean: true, driver: [], independent: [] };
  const convert = (p = primary, s = secondary, r = retirement) => nativeReclamation(e.token, e.proof, e.resources,
    Buffer.from(JSON.stringify(p)), Buffer.from(JSON.stringify(s)), r, e.f.now());
  assert.equal(convert().kind, "native-v1");
  assert.throws(() => convert(primary, { ...secondary, inventory_digest: digest("drift") }));
  assert.throws(() => convert(primary, secondary, { ...retirement, service_removed: false }));
  assert.throws(() => convert({ ...primary, permit_removed: false }));
  assert.throws(() => convert({ ...primary, generation: primary.generation + 1 }));
});

test("native: manager prepare, execute, poll, cleanup and duplicate refusal use existing lifecycle", async (t) => {
  const e = await evidence();
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "native-"));
  const stops = new Map();
  let starts = 0;
  const driver = {
    available: async () => true, inventory: async () => [], auditInventory: async () => [], revoked: () => false,
    arm: async () => true, fault: (key) => stops.get(key), disarm: async () => true, emergencyStop() {},
    clone: async (binding) => ({ binding, resources: e.resources, isolation: e.proof }),
    start: async (binding) => { starts++; return { binding, observation: { execution: "started", exit_code: null, signal: null } }; },
    observe: async (binding) => ({ binding, state: "finished", started_at: e.token.issued_at, finished_at: utc(e.f.now()),
      collected_at: utc(e.f.now()), observation: { execution: "started", exit_code: 0, signal: null },
      timed_out: false, cases: commands.install.cases, evidence_digest: digest("probe") }),
    async fenceAndDestroy(binding, resources) {
      stops.set(binding, { binding, at: e.f.now(), cause: "WITHDRAWN" });
      return { binding, removed: resources, fenced: true, native: e.inventory };
    },
  };
  const engine = await openManager({ directory: dir, witness: memoryWitness(), driver, now: e.f.now, initialize: true, guard() {} });
  t.after(() => { engine.close(); rmSync(dir, { force: true, recursive: true }); });
  const call = (operation) => engine.handle({ token: e.token, binding: e.binding, nonce: digest(Math.random()), operation,
    source: operation === "execute" ? { batch: Buffer.from("test") } : undefined });
  assert.equal((await call("prepare")).state, "ready");
  assert.equal((await call("execute")).state, "running");
  const reply = await call("poll");
  assert.equal(resultOf(e.plan, e.token, reply, e.f.now()).reason, "PASS");
  assert.equal(reply.cleanup.kind, "native-v1");
  assert.equal(reply.cleanup.powered_off, undefined);
  await assert.rejects(call("execute"));
  assert.equal(starts, 1);
});
