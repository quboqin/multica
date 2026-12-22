import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { fixture, head, base } from "./fixture.mjs";
import { github, listRuns } from "./checks.mjs";
import { verifyCurrentPush, releaseAppId } from "./release.mjs";
import { branch, digest, repoId, utc } from "./policy.mjs";
import { binding, challenge, checkRun, fourDigest, pages, parseChallenge, publicReader, publishReceipt,
  readFour, receiptName, releaseBridge, requireReceipt, runReleaseSession, workflowPath } from "./release-bridge.mjs";
import { waitReceipt } from "../release-challenge.mjs";

// Real loopback HTTP encodes all GitHub-shaped reads and the separate reporter
// write. Keys, authorities, repository, runs and artifacts are owned fixtures;
// this is not a Mac/mTLS/App or GitHub visibility claim.
async function setup(t) {
  const f=fixture();f.config.app_id=releaseAppId;
  await f.submit("push");for(let n=0;n<3;n++)await f.step();
  for(const r of f.runs){r.started_at=utc(f.now()-2000);r.completed_at=utc(f.now()-1000);}
  const original=f.github,workflow=Buffer.from("reviewed release workflow\n");
  const pin={head,tag:"v0.10.1",until:utc(f.now()+300000),workflow_digest:digest(workflow)};
  const run={id:601,run_attempt:1,event:"push",head_sha:head,head_branch:pin.tag,path:workflowPath,
    repository:{id:repoId},head_repository:{id:repoId},workflow_id:701,status:"in_progress",conclusion:null,
    created_at:utc(f.now()),run_started_at:utc(f.now())};
  const artifacts=[],calls=[],state={};let bad=null,closed=false;
  const actions=["ci.yml","mobile-verify.yml"].map((name,i)=>({id:500+i,run_number:1,run_attempt:1,head_sha:head,event:"push",head_branch:"qqb_main",
    repository:{id:repoId,full_name:"quboqin/multica"},path:`.github/workflows/${name}`,status:"completed",conclusion:"success"}));
  const server=createServer(async(req,res)=>{
    try {
      const url=new URL(req.url,"http://fixture");const path=url.pathname.replace("/repos/quboqin/multica","");
      let value;
      calls.push({path,method:req.method,authorization:req.headers.authorization});
      if(bad==="disconnect"){res.writeHead(503);res.end("{}");return;}
      if(path==="")value={id:repoId,full_name:"quboqin/multica",private:false,default_branch:"qqb_main"};
      else if(path==="/actions/workflows/release.yml/runs")value={total_count:1,workflow_runs:[run]};
      else if(path.includes("/actions/workflows/") && path.endsWith("/runs")){
        const rows=actions.filter(r=>path.includes(r.path.split("/").pop()));value={total_count:rows.length,workflow_runs:rows};
      }
      else if(path==="/actions/runs/601" || path===`/actions/runs/601/attempts/${run.run_attempt}`)value=run;
      else if(path==="/actions/workflows/701")value={path:workflowPath,state:"active"};
      else if(path==="/contents/"+workflowPath)value={type:"file",encoding:"base64",content:workflow.toString("base64")};
      else if(path==="/git/ref/tags/"+pin.tag)value={object:{type:"commit",sha:head}};
      else if(path==="/actions/runs/601/artifacts")value={total_count:artifacts.length,artifacts};
      else if(path===`/commits/${head}/check-runs`)value={total_count:f.runs.length,check_runs:f.runs};
      else if(path==="/check-runs" && req.method==="POST"){
        assert.equal(req.headers.authorization,"Bearer synthetic-writer");
        let raw="";for await(const chunk of req)raw+=chunk;
        value={id:1000+f.runs.length,app:{id:releaseAppId},...JSON.parse(raw)};f.runs.push(value);
      }
      else value=await original.get(path+url.search);
      res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify(value));
    }catch(error){res.writeHead(500);res.end(JSON.stringify({error:error.message}));}
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(async()=>{closed=true;server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const port=server.address().port;
  const transport=(url,options)=>fetch(String(url).replace("https://api.github.com",`http://127.0.0.1:${port}`),options);
  const publicApi=publicReader(transport),client=github("synthetic-reader",undefined,transport),writer=github("synthetic-reader","synthetic-writer",transport);
  const verify=async()=>{
    let checkpoint,bundle;
    const services={...f,github:client,authority:async request=>{const reply=await f.authority(request);checkpoint=reply.record;return reply;}};
    await verifyCurrentPush(services,head,async()=>{bundle=await readFour(client,publicApi,f.git,head,f.now());return bundle.apps;});
    return {bundle,witness:{sequence:checkpoint.sequence,head:checkpoint.head},expires_at:checkpoint.expires_at};
  };
  let saveFailure=false;
  const bridge=releaseBridge({state,pin,deployment:f.config.deployment,now:f.now,guard:()=>f.guard(),publicApi,current:()=>digest(f.state),
    save(){if(saveFailure)throw new Error("STORAGE_UNCERTAIN");},verify,
    report:id=>publishReceipt({github:writer,now:f.now,guard:()=>f.guard()},request=>bridge("reporter",request.method,request.args),id)});
  const expected=c=>({deployment:f.config.deployment,repo_id:repoId,ref:branch,head,tag:pin.tag,workflow_digest:pin.workflow_digest,
    run_id:run.id,attempt:run.run_attempt,phase:c.phase,nonce:c.nonce,artifact_id:artifacts.find(a=>a.name===c.name).id});
  function upload(c){const a={id:800+artifacts.length,name:c.name,expired:false,size_in_bytes:202,created_at:utc(f.now()),expires_at:utc(f.now()+86400000),
    workflow_run:{id:run.id,repository_id:repoId,head_sha:head}};artifacts.push(a);return a;}
  async function begin(){await bridge("verifier","open",pin);const c=challenge(1,"begin");upload(c);await bridge("verifier","poll",{});
    return requireReceipt(await listRuns(client,head),expected(c),f.now());}
  return {f,pin,run,artifacts,actions,state,calls,publicApi,client,bridge,expected,upload,begin,
    bad:value=>{bad=value;},saveFailure:()=>{saveFailure=true;},isClosed:()=>closed};
}

test("HTTP end-to-end: protected authority, two fresh artifacts, fixed reporter, read-only consume",async t=>{
  const s=await setup(t),begin=await s.begin();
  const bundle=await readFour(s.client,s.publicApi,s.f.git,head,s.f.now());
  const c=challenge(1,"complete",fourDigest(bundle));s.upload(c);
  assert.deepEqual(await s.bridge("verifier","poll",{}),{phase:"complete",complete:true});
  const p=requireReceipt(await listRuns(s.client,head),s.expected(c),s.f.now(),begin);
  assert.equal(p.before,base);assert.equal(p.four_digest,fourDigest(bundle));assert.equal(s.state.closed,true);
  assert.equal(s.f.runs.filter(r=>r.name===receiptName).length,2);
  assert.ok(s.calls.filter(r=>r.path.startsWith("/actions/")).every(r=>!r.authorization));
  assert.equal(s.calls.filter(r=>r.method!=="GET").length,2);
  await assert.rejects(s.bridge("verifier","poll",{}),/CLOSED/);
});

test("signed authority revocation between challenges rejects despite unchanged old GitHub greens",async t=>{
  const s=await setup(t);await s.begin();const greens=s.f.runs.map(r=>JSON.stringify(r));
  const bundle=await readFour(s.client,s.publicApi,s.f.git,head,s.f.now());
  s.upload(challenge(1,"complete",fourDigest(bundle)));
  s.f.onSnapshot=r=>{r.revoked=true;};
  await assert.rejects(s.bridge("verifier","poll",{}));
  assert.deepEqual(s.f.runs.map(r=>JSON.stringify(r)),greens);assert.equal(s.state.closed,true);
});

for(const fault of ["old-attempt","wrong-digest","replay","expiry","missing","disconnect","witness","save"])
test("two-stage transport refuses "+fault,async t=>{
  const s=await setup(t);const begin=await s.begin(),bundle=await readFour(s.client,s.publicApi,s.f.git,head,s.f.now());
  const c=challenge(1,"complete",fault==="wrong-digest"?digest("different"):fourDigest(bundle));s.upload(c);
  if(fault==="old-attempt")s.run.run_attempt=2;
  if(fault==="replay")s.artifacts.push({...s.artifacts.at(-1),id:999});
  if(fault==="expiry")s.f.advance(30001);
  if(fault==="missing")s.artifacts.pop();
  if(fault==="disconnect")s.bad("disconnect");
  if(fault==="witness")s.f.onSnapshot=r=>{r.head=digest("changed");};
  if(fault==="save")s.saveFailure();
  if(["old-attempt","missing"].includes(fault)){
    const result=await s.bridge("verifier","poll",{});assert.equal(result.waiting,true);
    let clock=0;await assert.rejects(waitReceipt(s.client,s.expected({...c,name:s.artifacts[0].name}),()=>clock,async ms=>{clock+=ms;},begin),/TIMEOUT|RECEIPT|CHANGED/);
  }else await assert.rejects(s.bridge("verifier","poll",{}));
  assert.equal(s.f.runs.filter(r=>r.name===receiptName).length,1);
});

for(const fault of ["App","SHA","summary","attempt","expired","missing","duplicate"])
test("read-only consumer refuses "+fault,async t=>{
  const s=await setup(t);await s.begin();const r=s.f.runs.at(-1),c=parseChallenge(s.artifacts[0].name),expected=s.expected(c);
  if(fault==="App")r.app.id=15368;
  if(fault==="SHA")r.head_sha=base;
  if(fault==="summary")r.output.summary="{}";
  if(fault==="attempt")expected.attempt=2;
  if(fault==="expired")s.f.advance(30001);
  if(fault==="missing")s.f.runs.pop();
  if(fault==="duplicate")s.f.runs.push({...r,id:999});
  assert.throws(()=>requireReceipt(s.f.runs,expected,s.f.now()));
});

for(const fault of ["repository","event","branch","head","workflow","attempt","status","tag"])
test("actual metadata rejects "+fault,async t=>{
  const s=await setup(t);
  if(fault==="repository")s.run.repository.id=1;
  if(fault==="event")s.run.event="workflow_dispatch";
  if(fault==="branch")s.run.head_branch="v9.9.9";
  if(fault==="head")s.run.head_sha=base;
  if(fault==="workflow")s.run.path="other.yml";
  if(fault==="attempt")s.run.run_attempt=2;
  if(fault==="status")s.run.status="completed";
  if(fault==="tag")s.pin.head=base;
  await assert.rejects(checkRun(s.publicApi,s.pin,601,1,s.f.now(),s.f.now()));
});

test("missing production connection never authorizes CLI; malformed binding/challenge/pages fail closed",async()=>{
  assert.throws(()=>execFileSync(process.execPath,["scripts/release-challenge.mjs","begin"],{env:{PATH:process.env.PATH},stdio:"pipe"}),/Command failed/);
  assert.throws(()=>binding({head,tag:"refs/heads/qqb_main",until:utc(Date.now()+1),workflow_digest:digest("w")},Date.now()));
  assert.throws(()=>parseChallenge("mrv1-1-begin-old"));
  await assert.rejects(pages({get:async()=>({total_count:1,artifacts:[]})},"/artifacts","artifacts"),/PAGE/);
  await assert.rejects(runReleaseSession({now:Date.now},[]),/BINDING/);
});
