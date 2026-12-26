import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { approveDeployment } from "../mac-validation-bootstrap.mjs";
import { audit, drain, stage, statistics } from "./controller.mjs";
import { validate } from "./store.mjs";
import { verifyPush } from "./checks.mjs";
import { digest, limits, policy, utc } from "./policy.mjs";
import { base, fixture, head, next } from "./fixture.mjs";

test("deployment signature pins code, role, uid, grants, tools and challenge before capability issuance", () => {
  const issuer = generateKeyPairSync("ed25519");
  const roles = Object.fromEntries(["controller", "reporter", "manager", "intake", "verifier", "mirror", "guest"]
    .map((role, i) => [role, { uid: role === "guest" ? 0 : i + 1, permissions: [] }]));
  roles.controller.permissions = ["read", "ledger", "dispatch", "request-report"];
  const modules = Object.fromEntries(["checks", "controller", "evidence", "guest", "intake", "journal", "manager", "native", "native-connect", "native-custodian",
    "objects", "policy", "provider", "adoption", "release", "release-bridge", "service", "store", "trust", "runtime"].map((name) => [name + ".mjs", digest(name)]));
  const public_keys = Object.fromEntries(["control", "channel", "witness"].map((role) =>
    [role, generateKeyPairSync("ed25519").publicKey.export({ format: "pem", type: "spki" })]));
  const actual = { role: "controller", uid: 1, host: "test", modules, bootstrap: digest("boot"),
    git: digest("git"), node: digest("node"), adapter: digest("adapter") };
  const nonce = digest("nonce");
  const now = Date.now();
  const record = { nonce, role: actual.role, active: true, valid_until: utc(now + 5000),
    manifest: { ...actual, ...fixture().config, schema: 2, version: "review", repo_id: 1349369744, roles, public_keys } };
  function seal(record) {
    return { record, signature: sign(null, Buffer.from("deployment\n" + JSON.stringify(record)), issuer.privateKey).toString("hex") };
  }
  const verify = (data = seal(record), observed = actual) => approveDeployment(data, issuer.publicKey, observed, nonce, now);
  assert.equal(verify().manifest.policy_digest, policy);
  const pr42={repo_id:1349369744,pr:42,source_repo_id:1349369744,source_ref:"refs/heads/agent/kiki/4e0050b72484",
    ref:"refs/heads/qqb_main",head_sha:head,base_sha:base};
  const pinned={...record,manifest:{...record.manifest,pr42}};
  assert.deepEqual(verify(seal(pinned)).manifest.pr42,pr42);
  for(const patch of [{pr:43},{source_repo_id:1},{source_ref:"refs/heads/arbitrary"},{head_sha:"short"},{base_sha:head}]){
    assert.throws(()=>verify(seal({...pinned,manifest:{...pinned.manifest,pr42:{...pr42,...patch}}})),/BOOT/);
  }
  for (const change of [{ uid: 2 }, { role: "reporter" }, { adapter: digest("other") },
    ...["guest", "controller", "policy", "manager", "runtime", "provider", "evidence"].map((name) => ({
      modules: { ...modules, [name + ".mjs"]: digest("swapped") },
    }))]) assert.throws(() => verify(undefined, { ...actual, ...change }), /BOOT/);
  for (const patch of [{ active: false }, { nonce: digest("old") }, { valid_until: utc(now) }]) {
    assert.throws(() => verify(seal({ ...record, ...patch })), /BOOT/);
  }
  const selfSigned = sign(null, Buffer.from("deployment\n" + JSON.stringify(record)),
    generateKeyPairSync("ed25519").privateKey).toString("hex");
  assert.throws(() => verify({ record, signature: selfSigned }), /BOOT/);
  const wrong = seal(structuredClone(record));
  wrong.record.manifest.installation_id++;
  assert.throws(() => verify(wrong), /BOOT/);
  const extra = structuredClone(record);
  extra.manifest.roles.controller.permissions.push("checks-write");
  assert.throws(() => verify(seal(extra)), /BOOT/);
  const invocation = { action: "resume", ownerId: digest("owner"), taskId: digest("task"), checkId: 7, candidateKey: digest("candidate") };
  const operation = { action: "resume", args: [invocation.taskId, String(invocation.checkId)] };
  const resumeGrant = (value, op = operation) => approveDeployment(seal(value), issuer.publicKey, actual, nonce, now, op);
  const authorized = { ...record, invocation };
  assert.deepEqual(resumeGrant(authorized).invocation, { ...invocation, deployment: digest(record.manifest), nonce });
  assert.throws(() => resumeGrant(record), /BOOT/);
  assert.throws(() => resumeGrant(authorized, { action: "resume", args: [digest("other"), "7"] }), /BOOT/);
  assert.throws(() => resumeGrant(authorized, { action: "resume", args: [invocation.taskId, "8"] }), /BOOT/);
  assert.throws(() => resumeGrant(authorized, { action: "tick", args: [] }), /BOOT/);
  const tampered = seal(authorized);
  tampered.record = { ...authorized, invocation: { ...invocation, ownerId: digest("other") } };
  assert.throws(() => approveDeployment(tampered, issuer.publicKey, actual, nonce, now, operation), /BOOT/);
  assert.throws(() => approveDeployment(seal(authorized), issuer.publicKey, actual, digest("replay"), now, operation), /BOOT/);

});

test("signed staging survives a missing sequence, binds headers, drains in order and rejects rollback", async () => {
  const f = fixture([]);
  f.tip = next;
  const items = [f.envelope("push"), f.envelope("push", { before: head, after: next })].map((envelope, i) => {
    f.sources.channel.capture(envelope, digest(envelope), f.config.deployment);
    return f.sources.channel.delivery(i + 1);
  });
  await stage(f.state, () => {}, f, items[1]);
  assert.equal((await f.step())[0].code, "DELIVERY_GAP");
  f.delivery = async () => items[1];
  await assert.rejects(drain(f.state, () => {}, f, 2), /GAP/);
  f.delivery = async () => ({ ...items[0], envelope: { ...items[0].envelope, event: "control" } });
  await assert.rejects(drain(f.state, () => {}, f, 2), /DELIVERY/);
  f.delivery = async (n) => items[n - 1];
  await drain(f.state, () => {}, f, 2);
  await stage(f.state, () => {}, f, items[0]);
  validate(f.state, f.config, f.keys);
  const damaged = structuredClone(f.state);
  damaged.deliveries[items[1].record.delivery].proof.record.sequence = 1;
  assert.throws(() => validate(damaged, f.config, f.keys), /SIGNATURE/);
  assert.equal(f.state.cursor, next);
  assert.equal(Object.keys(f.state.jobs).length, 2);
  await assert.rejects(drain(f.state, () => {}, f, 1), /ROLLBACK/);
});

test("delayed close and retarget are conditional on the current PR and source", async () => {
  const f = fixture();
  const close = f.envelope("pull_request", { action: "closed" });
  const other = structuredClone(f.pull);
  other.base.ref = "dev";
  const edited = f.envelope("pull_request", { action: "edited", pull_request: other });
  f.pull.head.sha = next;
  f.git.commit = () => ({ parents: [base, next], tree: "4".repeat(40) });
  const key = await f.receive(f.envelope("pull_request", { action: "reopened" }));
  await f.receive(close);
  await f.receive(edited);
  assert.ok(!f.state.jobs[key].stale);
  await f.step();
  assert.equal(f.calls.at(-1), "execute");
});

test("two PRs with one head freeze signoff without cancelling the other lease", async () => {
  const f = fixture();
  const first = await f.submit();
  await f.step();
  f.pull.number = 2;
  const key = await f.receive(f.envelope("pull_request", { number: 2 }));
  assert.equal(f.state.jobs[key].conflict, first.key);
  assert.equal(first.conflict, key);
  await f.step();
  assert.ok(!f.calls.includes("destroy"));
  assert.ok(f.runs.every((run) => run.status === "in_progress"));
  await assert.rejects(audit(first, f));
  await assert.rejects(audit(f.state.jobs[key], f));
});

test("review drift, forged grant, revocation, slot and ledger tampering block recovery", async () => {
  const f = fixture(["scripts/install.test.sh"]);
  const job = await f.submit();
  job.review = false;
  await f.step();
  assert.equal(f.runs.length, 0);
  job.review = true;
  await f.control("approve", job.key);
  await f.step();
  validate(f.state, f.config, f.keys);
  for (const change of [
    (s, j) => { delete s.deliveries[j.delivery].sequence; },
    (s, j) => { j.history.processtree[0].check_run_id = j.history.install[0].check_run_id; },
    (s) => { s.cursor = head; }, (s) => { s.slot = null; },
    (s, j) => { j.grant.authorization.signature = "0".repeat(128); },
    (s, j) => { delete j.grant; },
    (s, j) => { j.history.install[0].lease.generation++; },
    (s, j) => { j.history.install[0].plan.command_id = "other"; },
  ]) {
    const copy = structuredClone(f.state);
    change(copy, copy.jobs[job.key]);
    assert.throws(() => validate(copy, f.config, f.keys));
  }
  await f.control("revoke", job.key);
  await f.step();
  assert.equal(f.calls.at(-1), "destroy");
  await assert.rejects(audit(job, f));
});

test("heartbeat excludes all slow GitHub requests and records time spent waiting behind a busy slot", async () => {
  const f = fixture();
  await f.submit();
  await f.step();
  f.onManager = (op, r) => { if (op === "poll") r.state = "running"; };
  const count = f.requests.length;
  for (let i = 0; i < 16; i++) await f.step(60_000);
  assert.equal(f.requests.length, count);
  assert.equal(f.calls.at(-1), "poll");
  f.onManager = undefined;
  await f.step();
  assert.deepEqual(statistics(f.state).map((item) => item.reason), ["PASS", "QUEUE_EXPIRED"]);
  assert.equal(statistics(f.state)[1].exit_code, null);
});

test("execution state survives revocation, dropped acknowledgments and cleanup faults", async () => {
  for (const [mode, first, execution, code] of [
    ["before", "CANCELLED", "not_started", null],
    ["cancel", "CANCELLED", "started", null],
    ["lost", "MISSING", "unknown", null],
    ["failed", "TEST", "started", 7],
    ["timeout", "TIMEOUT", "started", null],
  ]) {
    const f = fixture(["scripts/install.sh"]);
    const job = await f.submit();
    const task = job.history.install[0].plan.task_id;
    if (mode === "before") await f.control("cancel", task);
    f.onManager = (operation, reply) => {
      if (operation === "execute" && mode === "lost") throw new Error("lost");
      if (operation === "destroy" && ["cancel", "failed"].includes(mode)) throw new Error("unreachable");
      if (operation === "poll" && mode === "failed") {
        reply.receipt.exit_code = 7;
        reply.cleanup.no_residue = false;
      }
    };
    await f.step();
    if (mode === "cancel") await f.control("cancel", task);
    await f.step(mode === "timeout" ? limits.run : 1000);
    await f.step(limits.destroy);
    const [result] = statistics(f.state);
    assert.equal(result.execution, execution, mode);
    assert.equal(result.exit_code, code, mode);
    assert.equal(result.first_reason, first, mode);
    assert.equal(result.reason, ["cancel", "failed"].includes(mode) ? "CLEANUP" : first);
    await assert.rejects(audit(job, f));
  }
});

test("three rounds cannot be replaced by sums, duplicated rounds or printed completion", async () => {
  const mutations = [
    (cases) => { cases.rounds[0].drain_iterations--; cases.rounds[2].drain_iterations++; },
    (cases) => { cases.rounds[1] = cases.rounds[0]; },
    (cases) => { cases.rounds[2].descendants_killed = false; },
    (cases) => { delete cases.rounds; cases.drain_iterations = 3000; },
    (cases) => { delete cases.test_brew_install_failure_falls_back_to_release_binary; cases.end_marker = 1; },
  ];
  for (const [i, mutate] of mutations.entries()) {
    const f = fixture([i === 4 ? "scripts/install.sh" : "server/internal/daemon/processtree/a.go"]);
    const job = await f.submit();
    f.onManager = (op, r) => { if (op === "poll") mutate(r.receipt.cases); };
    for (let i = 0; i < 3; i++) await f.step();
    assert.ok(statistics(f.state).some((r) => r.reason === "TEST"));
    await assert.rejects(audit(job, f));
  }
});

test("prior check IDs and task associations must match before requesting a retry", async () => {
  for (const change of [{ id: 901 }, { external_id: digest("different") }]) {
    const f = fixture(["scripts/install.sh"]);
    const job = await f.submit();
    f.onManager = (op, reply) => { if (op === "poll") reply.receipt.exit_code = 1; };
    await f.step();
    await f.step();
    const first = job.history.install[0];
    await f.control("retry", first.plan.task_id);
    Object.assign(f.runs[0], change);
    await f.step();
    assert.equal(f.runs.length, 2);
    assert.equal(f.calls.filter((op) => op === "execute").length, 1);
  }
});

test("release rejects valid-looking substituted digests, replay, unreported generation, revocation and drift", async () => {
  const f = fixture();
  const job = await f.submit("push");
  await f.step();
  await f.step();
  await f.step();
  await verifyPush(f, head);
  const saved = f.runs[0].output.summary;
  for (const key of ["cleanup_digest", "receipt_digest", "evidence_digest"]) {
    f.runs[0].output.summary = JSON.stringify({ ...JSON.parse(saved), [key]: digest("replacement") });
    await assert.rejects(verifyPush(f, head), /READBACK/);
  }
  f.runs[0].output.summary = saved;
  const authority = f.authority;
  const stale = await authority({ nonce: digest("old"), purpose: "release", target: head });
  f.authority = () => stale;
  await assert.rejects(verifyPush(f, head), /CHECKPOINT/);
  f.authority = authority;
  for (const change of [{ revoked: true }, { complete: false }, { deployment: digest("changed") }]) {
    f.onSnapshot = (record) => Object.assign(record, change);
    await assert.rejects(verifyPush(f, head), /CHECKPOINT/);
  }
  for (const change of [{ generation: 2, check_run_id: null }, { check_run_id: 831 },
    { task_id: digest("another") }, { execution: "unknown" }, { cleanup_digest: digest("other") },
    { receipt_digest: digest("other") }, { evidence_digest: digest("other") }]) {
    f.onSnapshot = (r) => Object.assign(r.latest.install, change);
    await assert.rejects(verifyPush(f, head), /AUTHORITY/);
  }
  f.onSnapshot = (record) => { record.delivery.proof.record.event = "pull_request"; };
  await assert.rejects(verifyPush(f, head), /SIGNATURE/);
  let seq = 1;
  f.onSnapshot = (record) => { record.sequence = seq++; };
  await assert.rejects(verifyPush(f, head), /DRIFT/);
  f.onSnapshot = undefined;
  await f.control("revoke", job.key);
  await assert.rejects(verifyPush(f, head));
});

test("a local PR audit cannot substitute a cached green result for missing independent signoff", async () => {
  const f = fixture();
  const job = await f.submit();
  for (let i = 0; i < 3; i++) await f.step();
  assert.equal((await audit(job, f)).length, 2);
  f.onSnapshot = (record) => { record.latest.install.check_run_id = null; };
  await assert.rejects(audit(job, f), /AUTHORITY/);
  f.onSnapshot = (record) => { record.revoked = true; };
  await assert.rejects(audit(job, f), /CHECKPOINT/);
});
