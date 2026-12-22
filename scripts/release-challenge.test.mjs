// Actual three CLI functions with a real self-owned Git repository and HTTP
// encoding. Artifact upload and holder authority are explicit synthetic peers;
// signed authority integration is separately covered by release-bridge tests.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { tagChallenge } from "./release-challenge.mjs";
import { github, summary } from "./mac-validation/checks.mjs";
import { branch, decide, digest, repoId, utc } from "./mac-validation/policy.mjs";
import { objects } from "./mac-validation/objects.mjs";
import { releaseAppId } from "./mac-validation/release.mjs";
import { lookupReceipt, publicReader, publishReceipt, readFour, releaseBridge, workflowPath } from "./mac-validation/release-bridge.mjs";

async function entry(t){
  const directory=mkdtempSync(join(tmpdir(),"release-entry-")),old=process.cwd(),nativeFetch=globalThis.fetch;
  let server;
  t.after(async()=>{globalThis.fetch=nativeFetch;process.chdir(old);if(server){server.closeAllConnections();await new Promise(r=>server.close(r));}rmSync(directory,{recursive:true,force:true});});
  const git=(...args)=>execFileSync("git",["-c","core.hooksPath=/dev/null",...args],{cwd:directory,encoding:"utf8"}).trim();
  git("init","-q");git("config","user.name","Self-owned fixture");git("config","user.email","fixture@example.invalid");
  mkdirSync(join(directory,".github/workflows"),{recursive:true});const workflow=Buffer.from("name: reviewed fixture\n");
  writeFileSync(join(directory,workflowPath),workflow);writeFileSync(join(directory,"README.md"),"before");
  git("add",".");git("commit","-qm","before");const before=git("rev-parse","HEAD");
  writeFileSync(join(directory,"README.md"),"after");git("add",".");git("commit","-qm","P");
  const head=git("rev-parse","HEAD"),tree=git("rev-parse","HEAD^{tree}"),deployment=digest("synthetic-deployment");
  const decision=decide("push",["README.md"]);
  const checks=decision.decisions.map((scope,i)=>{
    const plan={...scope,schema:1,deployment,task_id:digest(i),generation:1,repo_id:repoId,event:"push",ref:branch,before,after:head,tested_sha:head,tree,
      policy_digest:decision.policy_digest,paths_digest:decision.paths_digest,decision_digest:digest([head,i])};
    return {id:300+i,app:{id:releaseAppId},head_sha:head,name:`mac-push-${scope.scope}-v1`,external_id:plan.task_id,status:"completed",conclusion:"skipped",
      started_at:utc(Date.now()-2000),completed_at:utc(Date.now()-1000),output:{summary:JSON.stringify(summary(plan,{reason:"UNMATCHED",execution:"not_started"}))}};
  });
  const pin={head,tag:"v0.10.1",until:utc(Date.now()+300000),workflow_digest:digest(workflow)};
  const repository={id:repoId,full_name:"quboqin/multica",private:false,default_branch:"qqb_main"};
  const run={id:601,run_attempt:1,head_sha:head,event:"push",head_branch:pin.tag,repository,head_repository:repository,path:workflowPath,
    status:"in_progress",conclusion:null,workflow_id:701,created_at:utc(Date.now()).replace(/\.\d{3}Z$/,"Z"),run_started_at:utc(Date.now()).replace(/\.\d{3}Z$/,"Z")};
  const artifacts=[],hooks={};let tagHead=head;
  server=createServer(async(req,res)=>{
    try{
      const url=new URL(req.url,"http://fixture"),path=url.pathname.replace("/repos/quboqin/multica","");let value;
      if(path==="")value=repository;
      else if(path==="/actions/workflows/release.yml/runs")value={total_count:1,workflow_runs:[run]};
      else if(path.includes("/actions/workflows/") && path.endsWith("/runs")){
        const workflow=path.split("/").at(-2);value={total_count:1,workflow_runs:[{id:workflow==="ci.yml"?501:502,run_attempt:1,run_number:1,head_sha:head,
          event:"push",head_branch:"qqb_main",repository,path:`.github/workflows/${workflow}`,status:"completed",conclusion:"success"}]};
      }else if(path==="/actions/runs/601" || path==="/actions/runs/601/attempts/1")value=run;
      else if(path==="/actions/workflows/701")value={path:workflowPath,state:"active"};
      else if(path==="/contents/"+workflowPath)value={type:"file",encoding:"base64",content:workflow.toString("base64")};
      else if(path==="/git/ref/tags/"+pin.tag){hooks.tagRead?.();value={object:{type:"commit",sha:tagHead}};}
      else if(path==="/actions/runs/601/artifacts")value={total_count:artifacts.length,artifacts};
      else if(path===`/commits/${head}/check-runs`){hooks.receiptRead?.();value={total_count:checks.length,check_runs:checks};}
      else if(path==="/check-runs" && req.method==="POST"){
        let raw="";for await(const c of req)raw+=c;value={id:900+checks.length,app:{id:releaseAppId},conclusion:null,...JSON.parse(raw)};checks.push(value);
      }else if(path.startsWith('/check-runs/')){
        value=checks.find(r=>r.id===Number(path.split('/').at(-1)));
        if(req.method==='PATCH'){let raw='';for await(const c of req)raw+=c;Object.assign(value,JSON.parse(raw));}
      }else throw Error("unexpected fixture path");
      res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify(value));
    }catch{res.writeHead(500);res.end("{}");}
  });
  await new Promise(r=>server.listen(0,"127.0.0.1",r));
  globalThis.fetch=(url,options)=>nativeFetch(String(url).replace("https://api.github.com",`http://127.0.0.1:${server.address().port}`),options);
  process.chdir(directory);
  const reader=github("synthetic-reader"),writer=github("synthetic-reader","synthetic-writer"),api=publicReader(),state={};
  const bridge=releaseBridge({state,pin,deployment,now:Date.now,guard(){},save(){},current:()=>digest("synthetic-stable-authority"),publicApi:api,lookup:row=>lookupReceipt(reader,row),
    verify:async()=>({bundle:await readFour(reader,api,objects(directory),head),witness:{sequence:1,head:digest("synthetic-witness")},expires_at:utc(Date.now()+30000)}),
    report:id=>publishReceipt({github:writer,now:Date.now,guard(){}},r=>bridge("reporter",r.method,r.args),id)});
  await bridge("verifier","open",pin);run.created_at=utc(Date.now()).replace(/\.\d{3}Z$/,"Z");run.run_started_at=run.created_at;
  const env={GITHUB_REPOSITORY:"quboqin/multica",GITHUB_EVENT_NAME:"push",GITHUB_REF:"refs/tags/"+pin.tag,GITHUB_SHA:head,GITHUB_RUN_ID:"601",
    GITHUB_RUN_ATTEMPT:"1",MAC_RELEASE_DEPLOYMENT:deployment,MAC_RELEASE_UNTIL:pin.until,GH_TOKEN:"synthetic-reader",RUNNER_TEMP:directory,GITHUB_OUTPUT:join(directory,"output")};
  async function upload(){
    const outputs=readFileSync(env.GITHUB_OUTPUT,"utf8").trim().split("\n");const name=outputs.filter(r=>r.startsWith("artifact_name=")).at(-1).slice(14);
    artifacts.push({id:800+artifacts.length,name,size_in_bytes:202,expired:false,created_at:utc(Date.now()).replace(/\.\d{3}Z$/,"Z"),expires_at:utc(Date.now()+86400000).replace(/\.\d{3}Z$/,"Z"),
      workflow_run:{id:601,repository_id:repoId,head_sha:head}});
    await bridge("verifier","poll",{});
  }
  return {env,pin,head,run,checks,hooks,upload,moveTag:sha=>{tagHead=sha;}};
}

test("actual begin/read/complete entry, real Git and HTTP; replay and unconfigured entry refuse",async t=>{
  const {env,upload}=await entry(t);
  assert.deepEqual(await tagChallenge("begin",env),{prepared:true});await upload();
  assert.deepEqual(await tagChallenge("read",env),{read:true});await upload();
  assert.deepEqual(await tagChallenge("complete",env),{verified:true});
  await assert.rejects(tagChallenge("complete",env),/STATE/);
  await assert.rejects(tagChallenge("begin",{...env,MAC_RELEASE_DEPLOYMENT:""}),/ENV/);
});

for(const fault of ["none","tag","attempt","status","expiry"])
test("B5 final consumption dynamic read: "+fault,async t=>{
  const s=await entry(t);
  await tagChallenge("begin",s.env);await s.upload();await tagChallenge("read",s.env);await s.upload();
  const original=JSON.stringify(s.checks);
  // First Checks read inside waitReceipt follows the initial tag/run read.
  s.hooks.receiptRead=()=>{
    delete s.hooks.receiptRead;
    if(fault==="tag")s.moveTag("a".repeat(40));
    if(fault==="attempt")s.run.run_attempt=2;
    if(fault==="status"){s.run.status="completed";s.run.conclusion="cancelled";}
    if(fault==="expiry"){
      s.hooks.tagRead=()=>{delete s.hooks.tagRead;const now=Date.now(),base=Date.now;Date.now=()=>now+30001;t.after(()=>{Date.now=base;});};
    }
  };
  if(fault==="none")assert.deepEqual(await tagChallenge("complete",s.env),{verified:true});
  else await assert.rejects(tagChallenge("complete",s.env),/RELEASE_TAG|RELEASE_RUN|RELEASE_RECEIPT|RELEASE_CHANGED|RELEASE_EXPIRED/);
  assert.equal(JSON.stringify(s.checks),original); // all four and both receipts stay green
});
