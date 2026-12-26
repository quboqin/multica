import { generateKeyPairSync, sign } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { objects } from "./objects.mjs";
import { branch, digest, policy, repo, repoId, utc } from "./policy.mjs";
import { adoptionAuthority, publishAdoption, publishWithdrawal } from "./adoption.mjs";

export function fixture(t, initialNow = Date.UTC(2026, 11, 26, 10)) {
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
  const runs = []; let count = 1000, now = initialNow, revoked = false, changed = false, captures = 0;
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
    observation: async request => ({ subject: request.evaluation_subject ?? request.tested_sha, event: request.event }),
    mergeGate: async (_target, reports) => ({ actions: ["ci-gate", "mobile"].map((name,i) => ({name,id:800+i})), reports_digest: digest(reports) }),
    verifyMerge: async () => {
      if (!state.merge_decision) throw new Error("ADOPTION_MERGE_DECISION");
    },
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
