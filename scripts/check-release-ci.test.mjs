import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkReleaseCI, requireSuccessfulRun } from "./check-release-ci.mjs";
import { summary } from "./mac-validation/checks.mjs";
import { branch, decide, digest, repoId } from "./mac-validation/policy.mjs";
import { releaseAppId } from "./mac-validation/release.mjs";

const run = {
  head_sha: "abc", head_branch: "qqb_main", event: "push", run_number: 1,
  repository: { full_name: "quboqin/multica" }, path: ".github/workflows/ci.yml",
  status: "completed", conclusion: "success", html_url: "https://github.com/run/1",
};
test("release requires the exact commit, source branch and workflow", () => {
  assert.equal(requireSuccessfulRun([run], "abc", "ci.yml"), run.html_url);
  for (const patch of [
    { head_sha: "other" }, { head_branch: "main" }, { event: "pull_request" },
    { repository: { full_name: "other/multica" } }, { path: ".github/workflows/other.yml" },
    { status: "in_progress" }, { conclusion: "cancelled" }, { conclusion: "skipped" },
  ]) assert.throws(() => requireSuccessfulRun([{ ...run, ...patch }], "abc", "ci.yml"));
  assert.throws(() => requireSuccessfulRun([], "abc", "ci.yml"));
});
test("a previous success cannot hide a newer failed or pending run", () => {
  for (const patch of [{ conclusion: "failure" }, { status: "queued", conclusion: null }]) {
    assert.throws(() => requireSuccessfulRun([run, { ...run, run_number: 2, ...patch }], "abc", "ci.yml"));
  }
});

test("release CLI path reads the exact local push tree and fails before release on a missing Mac receipt", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "release-git-"));
  const previous = process.cwd(), fetcher = globalThis.fetch;
  const oldRepository = process.env.GITHUB_REPOSITORY, oldToken = process.env.GH_TOKEN;
  t.after(() => {
    process.chdir(previous); globalThis.fetch = fetcher;
    if(oldRepository===undefined)delete process.env.GITHUB_REPOSITORY;else process.env.GITHUB_REPOSITORY=oldRepository;
    if(oldToken===undefined)delete process.env.GH_TOKEN;else process.env.GH_TOKEN=oldToken;
    rmSync(directory,{recursive:true,force:true});
  });
  const git = (...args) => execFileSync("git", ["-c","core.hooksPath=/dev/null",...args], {cwd:directory,encoding:"utf8"}).trim();
  git("init","-q");git("config","user.name","Synthetic test");git("config","user.email","test@example.invalid");
  writeFileSync(join(directory,"README.md"),"before");git("add",".");git("commit","-qm","before");const before=git("rev-parse","HEAD");
  writeFileSync(join(directory,"README.md"),"after");git("add",".");git("commit","-qm","after");const head=git("rev-parse","HEAD"),tree=git("rev-parse","HEAD^{tree}");
  const decision=decide("push",["README.md"]);
  const checks=decision.decisions.map((scope,i)=>{
    const plan={...scope,schema:1,deployment:digest("deployment"),task_id:digest(i),generation:1,repo_id:repoId,event:"push",ref:branch,before,after:head,tested_sha:head,tree,policy_digest:decision.policy_digest,paths_digest:decision.paths_digest,decision_digest:digest([head,i])};
    return {id:30+i,app:{id:releaseAppId},name:`mac-push-${scope.scope}-v1`,head_sha:head,external_id:plan.task_id,status:"completed",conclusion:"skipped",started_at:new Date(Date.now()-2000).toISOString(),completed_at:new Date(Date.now()-1000).toISOString(),output:{summary:JSON.stringify(summary(plan,{reason:"UNMATCHED",execution:"not_started"}))}};
  });
  let missing=false;const requests=[];
  globalThis.fetch=async(url,options)=>{
    requests.push(String(url));assert.equal(options.method??"GET","GET");
    if(String(url).includes("/check-runs?"))return {ok:true,json:async()=>({total_count:missing?1:2,check_runs:missing?checks.slice(1):checks})};
    const workflow=String(url).includes("mobile-verify.yml")?"mobile-verify.yml":"ci.yml";
    return {ok:true,json:async()=>({workflow_runs:[{...run,head_sha:head,path:`.github/workflows/${workflow}`}]})};
  };
  process.chdir(directory);process.env.GITHUB_REPOSITORY="quboqin/multica";process.env.GH_TOKEN="synthetic-read-token";
  await assert.rejects(checkReleaseCI(),/RELEASE_AUTHORITY_UNAVAILABLE/);
  missing=true;await assert.rejects(checkReleaseCI(),/MISSING_MAC_CHECK/);
  assert.ok(requests.some(url=>url.includes("filter=all")));
});

test("only release verification gets the minimum read permissions",()=>{
  const workflow=readFileSync(new URL("../.github/workflows/release.yml",import.meta.url),"utf8");
  // Inspect the whole job up to its outputs, not publisher permissions.
  assert.match(workflow,/ {2}verify:[\s\S]*? {4}permissions:\n {6}contents: read\n {6}actions: read\n {6}checks: read\n {4}outputs:/);
  assert.match(workflow,/permissions:\n {2}contents: write\n {2}packages: write\n {2}actions: read/);
});
