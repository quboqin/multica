import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { objects } from "./objects.mjs";
import { branch, digest, policy, repo, repoId, utc } from "./policy.mjs";
import { adoptionAuthority, approvedPlan, equalInput, publishAdoption, publishWithdrawal, readAdoptions, targetObject } from "./adoption.mjs";
import { ciChallenge, consumeCI } from "../adoption-ci.mjs";
import { requirePushChecks, verifyCurrentPush } from "./release.mjs";
import { enqueue } from "./controller.mjs";

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), "adoption-")); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" };
  const raw = (args, input) => execFileSync("git", args, { cwd: directory, env, input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
  raw(["init", "--bare"]);
  const blob = text => raw(["hash-object", "-w", "--stdin"], text);
  const tree = rows => raw(["mktree"], rows.join("\n") + "\n");
  const readme = blob("fixed input\n"); const baseTree = tree([`100644 blob ${readme}\tREADME.md`]);
  const workflow = blob("name: synthetic\njobs: {}\n");
  const inner = tree([`100644 blob ${workflow}\tci.yml`]);
  const githubTree = tree([`040000 tree ${inner}\tworkflows`]);
  const sourceTree = tree([`040000 tree ${githubTree}\t.github`, `100644 blob ${readme}\tREADME.md`]);
  const commit = (message, tr, parents) => raw(["-c", "commit.gpgsign=false", "commit-tree", tr, ...parents.flatMap(p => ["-p", p]), "-m", message]);
  const base = commit("base", baseTree, []), c = commit("C", sourceTree, [base]);
  const n1 = commit("N1", sourceTree, [c]), n2 = commit("N2", sourceTree, [n1]), f = commit("F", sourceTree, [n2]);
  const trials = Object.fromEntries([c, n1, n2, f].map(h => [h, commit("trial " + h, sourceTree, [base, h])]));
  const p = commit("actual merge", sourceTree, [base, f]);
  const git = objects(directory); let current = c, tip = base, closed = false;
  function stage(h, merged = false) {
    current = h; closed = merged; tip = merged ? p : base;
    raw(["update-ref", "refs/heads/qqb_main", tip]);
    raw(["update-ref", "refs/heads/agent/kiki/4e0050b72484", current]);
    raw(["update-ref", "refs/pull/42/head", current]);
    raw(["update-ref", "refs/pull/42/merge", trials[current]]);
  }
  stage(c);
  const runs = []; let count = 1000, now = Date.UTC(2026, 11, 26, 10), revoked = false, changed = false, captures = 0;
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const plan = { schema: 1, repo_id: repoId, pr: 42, source_ref: "refs/heads/agent/kiki/4e0050b72484",
    base_sha: base, executed_sha: c, nodes: [n1, n2, f], tree: sourceTree, input_digest: git.source(sourceTree).input_digest,
    environment_digest: digest("native measured tools/templates/environment"), deployment: digest("deployment"),
    approved_at: utc(now - 1000), expires_at: utc(now + 600000) };
  const envelope = record => ({ record, signature: sign(null, Buffer.from("adoption-plan\n" + JSON.stringify(record)), privateKey).toString("hex") });
  const source = { job_key: digest("original C job"), executed_sha: c, input_digest: plan.input_digest,
    environment_digest: plan.environment_digest, deployment: plan.deployment, policy_digest: policy,
    scopes: ["install", "processtree"].map((scope, i) => ({ scope, check_id: 700 + i, generation: 1,
      summary_digest: digest("schema2 original " + scope), task_id: digest(scope), receipt_digest: digest("exec " + scope),
      cleanup_digest: digest("cleanup " + scope), evidence_digest: digest("evidence " + scope) })) };
  const state = {}, frontier = digest("authority frontier");
  const api = {
    async get(path) {
      if (path === "") return { id: repoId, full_name: repo, default_branch: "qqb_main" };
      if (path === "/pulls/42") return { number: 42, state: closed ? "closed" : "open", merged: closed,
        mergeable: true, merge_commit_sha: closed ? p : trials[current], changed_files: 1,
        base: { repo: { id: repoId, full_name: repo }, ref: "qqb_main", sha: base },
        head: { repo: { id: repoId, full_name: repo }, ref: plan.source_ref.slice(11), sha: current } };
      if (path.startsWith("/pulls/42/files")) return [{ filename: ".github/workflows/ci.yml", status: "added" }];
      if (path === "/git/ref/heads/qqb_main") return { ref: branch, object: { type: "commit", sha: tip } };
      if (path === "/git/ref/" + plan.source_ref.slice(5)) return { ref: plan.source_ref, object: { type: "commit", sha: current } };
      if (path.startsWith("/commits/")) {
        const h = path.split("/")[2], selected = runs.filter(r => r.head_sha === h); return { total_count: selected.length, check_runs: selected };
      }
      if (path.startsWith("/check-runs/")) return runs.find(r => r.id === Number(path.split("/").at(-1)));
      throw new Error("unexpected " + path);
    },
    async write(path, method, payload) {
      if (method === "POST") { const r = { ...payload, id: ++count, app: { id: 4739483 }, conclusion: payload.conclusion ?? null }; runs.push(r); return r; }
      const r = await api.get(path); Object.assign(r, payload); return r;
    },
  };
  let engine;
  const io = { state, plan: envelope(plan), key: publicKey, now: () => now, github: api, git,
    config: { app_id: 4739483, installation_id: 157022661, deployment: plan.deployment,
      image_digest: digest("image"), policy_digest: policy },
    guard() {}, save() {}, sequence: () => 1, frontier: () => frontier,
    revoked: () => revoked, capture: async () => { captures++; return structuredClone(source); },
    readSource: async () => ({ measurements: changed ? "changed" : "original", scopes: source.scopes }),
    approval: (subject, event) => ({ subject_sha: subject, event, pr_head: current,
      merge_sha: closed ? p : trials[current], before: closed ? base : null, after: closed ? p : null,
      independent_digest: digest("independent observation"), expires_at: plan.expires_at }),
    push: () => ({ event: "push", before: base, after: p, ref: branch, forced: false, deleted: false }),
    route: (subject, event) => event === "push" && closed && subject === p,
    activation: target => target.pr_head === f ? digest("independent real rule/probe/branch-scope evidence") : null,
    runs: async h => runs.filter(r => r.head_sha === h),
    lookup: async row => runs.find(r => r.external_id === row.proof.target_digest) ?? null,
    report: id => publishAdoption({ github: api, now: () => now, guard() {}, lookup: io.lookup },
      (method, args) => engine("reporter", method, args), id),
    withdraw: id => publishWithdrawal({ github: api, guard() {}, runs: io.runs },
      (method, args) => engine("reporter", method, args), id),
    ci: async (_subject, _event, run_id) => ({ run_id, attempt: 1, stage: "changes", nonce: digest("unique CI nonce"), artifact_id: 110,
      workflow_digest: digest("workflow bytes") }),
  };
  engine = adoptionAuthority(io);
  return { directory, io, engine, plan, api, git, raw, commit, tree, blob, sourceTree, c, n1, n2, f, p, base, trials, state, runs, stage,
    envelope, now: () => now, advance: ms => { now += ms; }, revoke: () => { revoked = true; },
    changeOriginal: () => { changed = true; }, captures: () => captures };
}

test("real Git C/N1/N2/F/merge objects; one sealed execution, explicit per-target evidence adoption and release reads", async t => {
  const s = fixture(t); await s.engine("verifier", "seal", {});
  for (const [head, count] of [[s.n1, 1], [s.n2, 1], [s.f, 2]]) {
    s.stage(head); await s.engine("verifier", "publish", { subject: head, event: "pr" });
    assert.equal(s.runs.filter(r => r.head_sha === head).length, count);
  }
  assert.equal(s.runs.find(r => r.head_sha === s.n1).name, "mac-pr-processtree-v1");
  assert.equal(s.runs.find(r => r.head_sha === s.n2).name, "mac-pr-install-v1");
  await assert.rejects(s.engine("verifier", "verify", { subject: s.n1, event: "pr" }));
  const f = await s.engine("verifier", "verify", { subject: s.f, event: "pr" }); assert.equal(f.reports.length, 2);
  assert.equal((await s.engine("controller", "verify", { subject: s.f, event: "pr" })).reports.length, 2);
  await assert.rejects(s.engine("controller", "publish", { subject: s.f, event: "pr" }));
  s.stage(s.f, true); await s.engine("verifier", "publish", { subject: s.p, event: "push" });
  const reads = () => requirePushChecks(s.runs.filter(r => r.head_sha === s.p),
    { head: s.p, tree: s.sourceTree, files: (b, h) => s.git.diff(b, h), now: s.now() });
  const services = { config: { adoption: s.io.plan }, authority: r => s.engine("verifier", r.method, r.args) };
  const reports = await verifyCurrentPush(services, s.p, reads); assert.equal(reports.length, 2);
  for (const run of s.runs) {
    const p = JSON.parse(run.output.summary); assert.equal(p.executed_sha, s.c);
    assert.equal(p.subject_sha, run.head_sha); assert.equal(p.executed_on_subject, false);
    assert.equal(p.kind, "adopted-execution-v1");
  }
  assert.equal(s.captures(), 1); // no target has an execute/prepare/lease callback
});

for (const fault of ["unknown_sha", "different_tree", "wrong_parent", "squash", "base_change", "forced_push", "closed_unmerged", "revoked", "expired", "changed_original", "wrong_environment"]) {
  test("adoption refuses " + fault + " without a second execution", async t => {
    const s = fixture(t); await s.engine("verifier", "seal", {}); s.stage(s.f);
    let subject = s.f, event = "pr";
    if (fault === "unknown_sha") subject = s.commit("not approved", s.sourceTree, [s.n2]);
    if (fault === "different_tree") s.io.git = { ...s.git, source: () => ({ input_digest: digest("other"), files: [], batch: Buffer.from("other") }) };
    if (fault === "wrong_parent") s.io.git = { ...s.git, commit: h => h === s.n2 ? { tree: s.sourceTree, parents: [s.c] } : s.git.commit(h) };
    if (fault === "squash") { s.stage(s.f, true); subject = s.p; event = "push"; s.io.git = { ...s.git, commit: h => h === s.p ? { tree: s.sourceTree, parents: [s.base] } : s.git.commit(h) }; }
    if (fault === "base_change") s.raw(["update-ref", "refs/heads/qqb_main", s.c]);
    if (fault === "forced_push") { s.stage(s.f, true); subject = s.p; event = "push"; const before = s.io.push; s.io.push = () => ({ ...before(), forced: true }); }
    if (fault === "closed_unmerged") { s.stage(s.f, true); const get = s.api.get; s.api.get = async p => p === "/pulls/42" ? { ...await get(p), merged: false } : get(p); subject = s.p; event = "push"; }
    if (fault === "revoked") s.revoke();
    if (fault === "expired") s.advance(600001);
    if (fault === "changed_original") s.changeOriginal();
    if (fault === "wrong_environment") s.state.source.environment_digest = digest("unknown tool or environment");
    // A fresh protected adapter observes the altered port in these negative controls.
    const engine = adoptionAuthority(s.io);
    await assert.rejects(engine("verifier", "publish", { subject, event }));
    assert.equal(s.runs.length, 0); assert.equal(s.captures(), 1);
  });
}

test("plan approval rejects forged bytes and an unapproved commit even with the same tree", t => {
  const s = fixture(t); const signed = s.envelope(s.plan);
  assert.equal(approvedPlan(signed, s.io.key, s.now()).executed_sha, s.c);
  assert.throws(() => approvedPlan({ ...signed, record: { ...s.plan, executed_sha: s.f } }, s.io.key, s.now()));
  const wrong = { ...s.plan, nodes: [s.n1, s.n2, s.commit("same tree different parent", s.sourceTree, [s.c])] };
  assert.throws(() => equalInput(s.git, wrong, wrong.nodes[2]), /ADOPTION_PARENT/);
});

test("real Git rejects changed blob bytes, file mode, and reversed merge parents", async t => {
  const s = fixture(t);
  const gh = s.raw(["rev-parse", s.sourceTree + ":.github"]);
  for (const [mode, blob] of [["100755", s.git.manifest(s.sourceTree).find(f => f.path === "README.md").hash],
    ["100644", s.blob("changed bytes\n")]]) {
    const tree = s.tree([`040000 tree ${gh}\t.github`, `${mode} blob ${blob}\tREADME.md`]);
    const bad = s.commit("changed target", tree, [s.n2]);
    assert.throws(() => equalInput(s.git, { ...s.plan, nodes: [s.n1, s.n2, bad] }, bad), /ADOPTION_TREE/);
  }
  const reversed = s.commit("reversed merge parents", s.sourceTree, [s.f, s.base]);
  s.stage(s.f, true); const get = s.api.get;
  s.api.get = async p => p === "/pulls/42" ? { ...await get(p), merge_commit_sha: reversed } :
    p === "/git/ref/heads/qqb_main" ? { ref: branch, object: { type: "commit", sha: reversed } } : get(p);
  s.io.push = () => ({ event: "push", before: s.base, after: reversed, ref: branch, forced: false, deleted: false });
  await assert.rejects(targetObject(s.io, s.plan, reversed, "push"), /ADOPTION_PUSH_OBJECT/);
});

test("actual Actions prepare/consume entry selects the approved evaluation subject, consumes once, and keeps ordinary PRs legacy", async t => {
  const s = fixture(t); await s.engine("verifier", "seal", {}); s.stage(s.f);
  await s.engine("verifier", "publish", { subject: s.f, event: "pr" });
  t.mock.method(Date, "now", s.now);
  t.mock.method(globalThis, "fetch", async url => {
    const path = String(url).split("/repos/" + repo)[1];
    const value = path === "/actions/runs/123" ? { id: 123, run_attempt: 1, status: "in_progress" } : await s.api.get(path);
    return { ok: true, json: async () => value };
  });
  const event = join(s.directory, "event.json"), output = join(s.directory, "outputs");
  writeFileSync(event, JSON.stringify({ number: 42, pull_request: { head: { sha: s.f } } })); writeFileSync(output, "");
  const env = { GITHUB_REPOSITORY: repo, GITHUB_SHA: s.trials[s.f], GITHUB_EVENT_NAME: "pull_request",
    GITHUB_EVENT_PATH: event, GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1", GITHUB_OUTPUT: output,
    GH_TOKEN: "synthetic-read-only", RUNNER_TEMP: s.directory, GITHUB_JOB: "changes" };
  assert.deepEqual(await ciChallenge("prepare", env), { prepared: true });
  const challenge = JSON.parse(readFileSync(join(s.directory, "mac-ci-challenge.json")));
  assert.equal(challenge.subject, s.f); assert.equal(challenge.runtime_sha, s.trials[s.f]);
  s.io.ci = async () => ({ run_id: 123, attempt: 1, stage: "changes", nonce: challenge.nonce, artifact_id: 999,
    workflow_digest: challenge.workflow_digest });
  await s.engine("verifier", "ci", { subject: s.f, event: "pr", run_id: 123 });
  assert.equal((await ciChallenge("consume", env)).mode, "independent");
  await assert.rejects(ciChallenge("consume", env), /ADOPTION_CI_STATE/);
  env.GITHUB_JOB = "ci-gate";
  await ciChallenge("prepare", env);
  const gate = JSON.parse(readFileSync(join(s.directory, "mac-ci-challenge.json")));
  assert.notEqual(gate.nonce, challenge.nonce);
  s.io.ci = async () => ({ run_id: 123, attempt: 1, stage: "ci-gate", nonce: gate.nonce,
    artifact_id: 1000, workflow_digest: gate.workflow_digest });
  await s.engine("verifier", "ci", { subject: s.f, event: "pr", run_id: 123 });
  assert.equal((await ciChallenge("consume", env)).mode, "independent");
  writeFileSync(event, JSON.stringify({ number: 99 }));
  assert.deepEqual(await ciChallenge("prepare", env), { mode: "legacy" });
  s.revoke(); await assert.rejects(s.engine("verifier", "ci", { subject: s.f, event: "pr", run_id: 123 }));
});

for (const failure of ["save_decision", "post_unknown", "patch_unknown", "revoke_before_completion", "approval_changed"]) {
  test("publication preserves original ID and blocks " + failure, async t => {
    const s = fixture(t); await s.engine("verifier", "seal", {}); s.stage(s.f);
    const writer = s.api.write;
    if (failure === "save_decision") s.io.save = () => { if (Object.values(s.state.rows ?? {}).some(r => r.decision)) throw new Error("fsync"); };
    if (failure === "post_unknown") s.api.write = async (_p, m) => { if (m === "POST") throw new Error("lost create"); };
    if (failure === "patch_unknown") s.api.write = async (p, m, data) => { if (m === "PATCH") throw new Error("lost completion"); return writer(p, m, data); };
    if (failure === "revoke_before_completion") { const report = s.io.report; s.io.report = id => { s.revoke(); return report(id); }; }
    if (failure === "approval_changed") {
      const approval = s.io.approval; const report = s.io.report;
      s.io.report = id => { s.io.approval = (...args) => ({ ...approval(...args), independent_digest: digest("new approval") }); return report(id); };
    }
    const engine = adoptionAuthority(s.io);
    // Reporter must use this exact holder instance and its store.
    s.io.report = ((report) => id => ["revoke_before_completion", "approval_changed"].includes(failure) ? report(id) : publishAdoption(
      { github: s.api, now: s.now, guard() {}, lookup: s.io.lookup }, (m, a) => engine("reporter", m, a), id))(s.io.report);
    await assert.rejects(engine("verifier", "publish", { subject: s.f, event: "pr" }));
    assert.equal(s.runs.filter(r => r.conclusion === "success").length, 0);
    await assert.rejects(engine("verifier", "publish", { subject: s.f, event: "pr" }));
    assert.ok(s.runs.length <= 1); assert.equal(s.captures(), 1);
  });
}

test("CI uses a fresh App nonce bound to actual run/attempt and refuses replay, expiry, wrong source or changed evidence", async t => {
  const s = fixture(t); await s.engine("verifier", "seal", {}); s.stage(s.f);
  await s.engine("verifier", "publish", { subject: s.f, event: "pr" });
  await s.engine("verifier", "ci", { subject: s.f, event: "pr", run_id: 123 });
  const reports = readAdoptions(s.runs, s.f, "pr", s.now());
  const expected = { subject: s.f, event: "pr", run_id: 123, attempt: 1, stage: "changes", nonce: digest("unique CI nonce"), workflow_digest: digest("workflow bytes") };
  assert.equal(consumeCI(s.runs, expected, reports, s.now()).mode, "independent");
  for (const patch of [{ nonce: digest("replay") }, { run_id: 999 }, { attempt: 2 }, { subject: s.n2 }]) {
    assert.throws(() => consumeCI(s.runs, { ...expected, ...patch }, reports, s.now()));
  }
  const bad = structuredClone(s.runs); bad.at(-1).app.id = 15368;
  assert.throws(() => consumeCI(bad, expected, reports, s.now()));
  assert.throws(() => consumeCI(s.runs, expected, reports, s.now() + 30001));
  s.revoke(); await assert.rejects(s.engine("verifier", "verify", { subject: s.f, event: "pr" }));
  assert.equal(s.captures(), 1);
});

test("controller treats target events as verification only and never creates an execution attempt", async () => {
  const state = { jobs: {}, cursor: "a".repeat(40) }; let called = 0;
  const services = { config: { adoption: { record: { executed_sha: "c".repeat(40) } } }, now: () => 1,
    authority: async r => { called++; assert.equal(r.method, "verify"); return { reports: [{}, {}] }; } };
  await enqueue(state, { event: "pr", pr: 42, tested_sha: "d".repeat(40) }, services, "delivery");
  assert.deepEqual(state.jobs, {}); assert.equal(called, 1);
  services.authority = async () => { throw new Error("missing target approval"); };
  await assert.rejects(enqueue(state, { event: "push", tested_sha: "e".repeat(40) }, services, "other"));
  assert.deepEqual(state.jobs, {});
});

test("source revocation invalidates all stored target Checks via new failure IDs and survives expiry", async t => {
  const s = fixture(t); await s.engine("verifier", "seal", {}); s.stage(s.f);
  await s.engine("verifier", "publish", { subject: s.f, event: "pr" });
  const ids = s.runs.map(r => r.id); s.revoke(); s.advance(600001);
  assert.deepEqual(await s.engine("controller", "withdraw", {}), { withdrawn: true });
  assert.equal(s.state.revoked, true);
  assert.deepEqual(s.runs.slice(0, 2).map(r => r.id), ids);
  assert.equal(s.runs.slice(2).length, 2); assert.ok(s.runs.slice(2).every(r => r.conclusion === "failure"));
  await s.engine("controller", "withdraw", {}); assert.equal(s.runs.length, 4);
  assert.throws(() => readAdoptions(s.runs, s.f, "pr", s.now()));
  await assert.rejects(s.engine("verifier", "publish", { subject: s.f, event: "pr" }));
  assert.equal(s.captures(), 1);
});

test("adopted Check readers reject missing, wrong source, newer pending/failure and public summary substitution", async t => {
  const s = fixture(t); await s.engine("verifier", "seal", {}); s.stage(s.f);
  await s.engine("verifier", "publish", { subject: s.f, event: "pr" });
  assert.throws(() => readAdoptions(s.runs.slice(1), s.f, "pr", s.now()));
  const wrong = structuredClone(s.runs); wrong[0].app.id = 15368;
  assert.throws(() => readAdoptions(wrong, s.f, "pr", s.now()));
  for (const status of ["pending", "failure", "cancelled", "skipped", "neutral"]) {
    const next = structuredClone(s.runs[0]); next.id += 100;
    const record = JSON.parse(next.output.summary); record.generation = 2; record.check_run_id = next.id;
    next.output.summary = JSON.stringify(record); next.status = status === "pending" ? "queued" : "completed";
    next.conclusion = status === "pending" ? null : status;
    assert.throws(() => readAdoptions([...s.runs, next], s.f, "pr", s.now()));
  }
  const original = s.runs[0].output.summary;
  const substituted = JSON.parse(original); substituted.executed_sha = s.f; substituted.executed_on_subject = true;
  s.runs[0].output.summary = JSON.stringify(substituted);
  await assert.rejects(s.engine("verifier", "verify", { subject: s.f, event: "pr" }), /ADOPTION_UNCOMMITTED/);
  s.runs[0].output.summary = original;
  assert.equal((await s.engine("verifier", "verify", { subject: s.f, event: "pr" })).reports.length, 2);
});
