import assert from "node:assert/strict";
import test from "node:test";
import { summary, github, listRuns } from "./checks.mjs";
import { branch, decide, digest, policy, repoId } from "./policy.mjs";
import { releaseAppId, requirePushChecks, verifyCurrentPush } from "./release.mjs";
import { fixture as protectedFixture, head as protectedHead, tree as protectedTree } from "./fixture.mjs";

const head = "a".repeat(40), before = "b".repeat(40), tree = "c".repeat(40);
const now = Date.UTC(2026, 11, 22, 12);
function fixture(files = [".github/workflows/ci.yml"]) {
  const decisions = decide("push", files);
  const plans = decisions.decisions.map((decision, i) => ({
    ...decision, schema:1, deployment:digest("deployment"), task_id:digest([i,1]), generation:1,
    repo_id:repoId, event:"push", ref:branch, before, after:head, tested_sha:head, tree,
    policy_digest:policy, paths_digest:decisions.paths_digest, decision_digest:digest([decision,head]),
  }));
  const runs = plans.map((plan, i) => ({
    id:10+i,app:{id:releaseAppId},head_sha:head,name:`mac-push-${plan.scope}-v1`,external_id:plan.task_id,
    status:"completed",conclusion:plan.selected?"success":"skipped",
    started_at:new Date(now-3000).toISOString(),completed_at:new Date(now-1000).toISOString(),
    output:{summary:JSON.stringify(summary(plan,plan.selected?{
      reason:"PASS",execution:"started",cleanup_digest:digest("cleanup"),receipt_digest:digest("receipt"),evidence_digest:digest("evidence"),
    }:{reason:"UNMATCHED",execution:"not_started"}))},
  }));
  const options = {head,tree,now,files:(b,h)=>{assert.equal(b,before);assert.equal(h,head);return files;}};
  return {runs,options};
}
function patchRecord(run, patch) {
  run.output.summary=JSON.stringify({...JSON.parse(run.output.summary),...patch});
}

test("release reads existing App push summaries and recomputes both selected and exempt scope",()=>{
  for(const files of [[".github/workflows/ci.yml"],["README.md"],["scripts/install.sh"],["server/internal/daemon/processtree/deleted.go"]]){
    const f=fixture(files);const result=requirePushChecks(f.runs,f.options);
    assert.equal(result.length,2);
    assert.deepEqual(result.map(r=>r.conclusion),decide("push",files).decisions.map(d=>d.selected?"success":"skipped"));
  }
});

for(const [name,patch] of Object.entries({
  SHA:{head_sha:"d".repeat(40)},source:{app:{id:15368}},installation_not_App:{app:{id:157022661}},
  cancelled:{conclusion:"cancelled"},failed:{conclusion:"failure"},neutral:{conclusion:"neutral"},
  pending:{status:"queued",conclusion:null},skipped_selected:{conclusion:"skipped"},external_id:{external_id:digest("other")},
}))test(`release refuses ${name}`,()=>{
  const f=fixture();Object.assign(f.runs[0],patch);assert.throws(()=>requirePushChecks(f.runs,f.options));
});

for(const [name,patch] of Object.entries({
  PR:{event:"pr"},manual:{event:"manual"},schedule:{event:"schedule"},repository:{repo_id:1},ref:{ref:"refs/heads/main"},
  tree:{tree:"f".repeat(40)},after:{after:before},tested_SHA:{tested_sha:before},policy:{policy_digest:digest("old")},
  missing_evidence:{evidence_digest:null},unclean:{cleaned:false},not_executed:{executed:false},
  fake_exempt:{selected:false,reason:"UNMATCHED"},hits:{hits:0},paths:{paths_digest:digest("other")},
  extra_field:{credential:"not allowed"},first_failure:{first_reason:"CANCELLED"},wrong_generation:{generation:0},
}))test(`release refuses record ${name}`,()=>{
  const f=fixture();patchRecord(f.runs[0],patch);assert.throws(()=>requirePushChecks(f.runs,f.options));
});

test("release refuses missing, duplicate, conflicting, newer failed or pending history",()=>{
  const f=fixture();assert.throws(()=>requirePushChecks(f.runs.slice(1),f.options));
  assert.throws(()=>requirePushChecks([...f.runs,f.runs[0]],f.options));
  for(const state of [{status:"queued",conclusion:null},{status:"completed",conclusion:"failure"}]){
    const newer=structuredClone(f.runs[0]);newer.id=20;Object.assign(newer,state);patchRecord(newer,{generation:2,task_id:digest("new")});newer.external_id=digest("new");
    assert.throws(()=>requirePushChecks([...f.runs,newer],f.options));
  }
  const retry=structuredClone(f.runs[0]);retry.id=20;patchRecord(retry,{generation:2,task_id:digest("retry")});retry.external_id=digest("retry");
  assert.equal(requirePushChecks([...f.runs,retry],f.options)[0].id,20);
  patchRecord(retry,{before:"e".repeat(40)});assert.throws(()=>requirePushChecks([...f.runs,retry],f.options));
});

test("release rejects future, malformed and reversed timestamps and malformed summaries",()=>{
  for(const completed_at of [new Date(now+1).toISOString(),"invalid"]){
    const f=fixture();f.runs[0].completed_at=completed_at;assert.throws(()=>requirePushChecks(f.runs,f.options));
  }
  const f=fixture();f.runs[0].started_at=new Date(now).toISOString();assert.throws(()=>requirePushChecks(f.runs,f.options));
  for(const s of ["{}","not-json","[]"]){const f=fixture();f.runs[0].output.summary=s;assert.throws(()=>requirePushChecks(f.runs,f.options));}
});

test("release permits old timestamps without inventing a uniform publication expiry",()=>{
  const f=fixture();
  for(const r of f.runs){r.started_at=new Date(now-40*86400000).toISOString();r.completed_at=new Date(now-39*86400000).toISOString();}
  assert.equal(requirePushChecks(f.runs,f.options).length,2);
});

test("all generations start at one, stay contiguous and have strictly increasing IDs",()=>{
  const f=fixture();
  const retry=(generation,id)=>{
    const r=structuredClone(f.runs[0]);r.id=id;
    patchRecord(r,{generation,task_id:digest(generation)});r.external_id=digest(generation);return r;
  };
  assert.throws(()=>requirePushChecks([retry(2,20),f.runs[1]],f.options),/CHECK_ORDER/);
  assert.throws(()=>requirePushChecks([...f.runs,retry(3,30)],f.options),/CHECK_ORDER/);
  assert.throws(()=>requirePushChecks([...f.runs,retry(2,9),retry(3,30)],f.options),/CHECK_ORDER/);
  assert.equal(requirePushChecks([...f.runs,retry(2,20),retry(3,30)],f.options)[0].generation,3);
});

async function currentFixture(){
  const f=protectedFixture();f.config.app_id=releaseAppId;
  await f.submit("push");for(let n=0;n<3;n++)await f.step();
  f.github.write=null;
  for(const run of f.runs){run.started_at=new Date(f.now()-1000).toISOString();run.completed_at=new Date(f.now()).toISOString();}
  const read=()=>requirePushChecks(f.runs,{head:protectedHead,tree:protectedTree,files:()=>f.git.diff(),now:f.now()});
  return {f,read};
}

test("current release uses original signed delivery/latest/revocation verifier around matching Check digests",async()=>{
  const {f,read}=await currentFixture();
  // Old but still valid reports remain acceptable through current authority.
  for(const r of f.runs){r.started_at=new Date(f.now()-40*86400000).toISOString();r.completed_at=new Date(f.now()-39*86400000).toISOString();}
  assert.equal((await verifyCurrentPush(f,protectedHead,read)).length,2);
  const saved=f.runs.map(r=>JSON.stringify(r));f.guard=()=>{throw new Error("REVOKED");};
  await assert.rejects(verifyCurrentPush(f,protectedHead,read),/REVOKED/);
  assert.deepEqual(f.runs.map(r=>JSON.stringify(r)),saved);
});

test("current release rejects mismatched independent latest Check ID or summary, including after-read revocation",async()=>{
  for(const field of ["id","summary_digest"]){
    const {f,read}=await currentFixture();
    await assert.rejects(verifyCurrentPush(f,protectedHead,()=>{
      const rows=read();rows[0][field]=field==="id"?999:digest("different");return rows;
    }),/RELEASE_RECORDS/);
  }
  const {f,read}=await currentFixture();
  await assert.rejects(verifyCurrentPush(f,protectedHead,()=>{
    const rows=read();f.guard=()=>{throw new Error("REVOKED");};return rows;
  }),/REVOKED/);
  await assert.rejects(verifyCurrentPush(undefined,protectedHead,read),/RELEASE_AUTHORITY_UNAVAILABLE/);
});

test("signed expired, revoked, inactive or different-latest authority cannot reuse unchanged GitHub greens",async()=>{
  for(const change of [
    (r,f)=>{r.expires_at=new Date(f.now()-1).toISOString();},
    r=>{r.revoked=true;},r=>{r.active=false;},
    r=>{r.latest.install.check_run_id=999;},
  ]){
    const {f,read}=await currentFixture(),greens=f.runs.map(r=>JSON.stringify(r));
    f.onSnapshot=r=>change(r,f);
    await assert.rejects(verifyCurrentPush(f,protectedHead,read));
    assert.deepEqual(f.runs.map(r=>JSON.stringify(r)),greens);
  }
});

test("release's real read client paginates all Checks and never writes or dispatches",async()=>{
  const f=fixture(), calls=[];
  const unrelated=Array.from({length:100},(_,i)=>({id:100+i,head_sha:head,name:`other-${i}`}));
  const all=[...unrelated,...f.runs];
  const client=github("synthetic-read-token",undefined,async(url,options)=>{
    calls.push({url,options});assert.equal(options.method,"GET");
    const page=Number(new URL(url).searchParams.get("page"));
    return {ok:true,json:async()=>({total_count:all.length,check_runs:all.slice((page-1)*100,page*100)})};
  });
  assert.equal(requirePushChecks(await listRuns(client,head),f.options).length,2);
  assert.equal(calls.length,2);assert.ok(calls.every(c=>c.url.includes("filter=all")));
  const bad={get:async()=>({total_count:102,check_runs:f.runs})};
  await assert.rejects(listRuns(bad,head),/CHECK_PAGE/);
});
