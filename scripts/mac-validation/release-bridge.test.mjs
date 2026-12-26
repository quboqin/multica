import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { closeSync, fsyncSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fixture, head, base } from "./fixture.mjs";
import { github, listRuns } from "./checks.mjs";
import { verifyCurrentPush, releaseAppId } from "./release.mjs";
import { branch, digest, repoId, time, utc } from "./policy.mjs";
import { binding, challenge, checkRun, fourDigest, pages, parseChallenge, publicReader, publishReceipt,
  readFour, receiptName, recoverRelease, lookupReceipt, releaseBridge, requireReceipt, restTime, runReleaseSession, workflowPath } from "./release-bridge.mjs";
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
    created_at:utc(f.now()).replace(".000Z","Z"),run_started_at:utc(f.now()).replace(".000Z","Z")};
  const artifacts=[],calls=[],state={},hooks={},events=[];let bad=null,closed=false,durable={},uncertain=false;
  const directory=mkdtempSync(join(tmpdir(),"release-decision-")),snapshot=join(directory,"holder.json");
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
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
        events.push("POST-queued");
        if(hooks.createUnknown){req.socket.destroy();return;}
        value={id:1000+f.runs.length,app:{id:releaseAppId},conclusion:null,...JSON.parse(raw)};f.runs.push(value);
        if(hooks.createLost){req.socket.destroy();return;}
      }
      else if(path.startsWith("/check-runs/")){
        value=f.runs.find(r=>r.id===Number(path.split("/").at(-1)));
        if(req.method==="PATCH"){
          let raw="";for await(const chunk of req)raw+=chunk;
          assert.equal(JSON.parse(readFileSync(snapshot,"utf8")).pending?.decision?.check_id,value.id);events.push("PATCH-success");
          if(hooks.completeUnknown){req.socket.destroy();return;}
          Object.assign(value,JSON.parse(raw));hooks.afterComplete?.();
          if(hooks.completeLost){req.socket.destroy();return;}
        }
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
  function makeBridge(owned=state,approved=pin){
  const b=releaseBridge({state:owned,pin:approved,deployment:f.config.deployment,now:f.now,guard:()=>{if(uncertain)throw Error("STORAGE_UNCERTAIN");f.guard();},publicApi,current:()=>digest(f.state),lookup:row=>lookupReceipt(client,row),
    save(){
      if(saveFailure || hooks.failCommit && owned.pending?.decision && !owned.pending.completion_started || hooks.failAck && Object.keys(owned.published??{}).length){uncertain=true;throw new Error("STORAGE_UNCERTAIN");}
      const fd=openSync(snapshot+".next","w",0o600);try{writeFileSync(fd,JSON.stringify(owned));fsyncSync(fd);}finally{closeSync(fd);}
      renameSync(snapshot+".next",snapshot);
      if(hooks.failCommitAfterRename && owned.pending?.decision && !owned.pending.completion_started){uncertain=true;throw Error("DIRECTORY_FSYNC");}
      const parent=openSync(directory,"r");try{fsyncSync(parent);}finally{closeSync(parent);}
      durable=JSON.parse(readFileSync(snapshot,"utf8"));if(owned.pending?.decision && !owned.pending.completion_started)events.push("durable-decision");
    },verify,
    report:id=>publishReceipt({github:writer,now:f.now,guard:()=>f.guard()},request=>{hooks[request.method]?.();return b("reporter",request.method,request.args);},id)});
  return b;
  }
  const bridge=makeBridge();
  const expected=c=>({deployment:f.config.deployment,repo_id:repoId,ref:branch,head,tag:pin.tag,workflow_digest:pin.workflow_digest,
    run_id:run.id,attempt:run.run_attempt,phase:c.phase,nonce:c.nonce,artifact_id:artifacts.find(a=>a.name===c.name).id,session_until:pin.until});
  function upload(c){const a={id:800+artifacts.length,name:c.name,expired:false,size_in_bytes:202,created_at:utc(f.now()).replace(".000Z","Z"),expires_at:utc(f.now()+86400000).replace(".000Z","Z"),
    workflow_run:{id:run.id,repository_id:repoId,head_sha:head}};artifacts.push(a);return a;}
  async function begin(){await bridge("verifier","open",pin);const c=challenge(1,"begin");upload(c);await bridge("verifier","poll",{});
    return requireReceipt(await listRuns(client,head),expected(c),f.now());}
  return {f,pin,run,artifacts,actions,state,calls,publicApi,client,bridge,expected,upload,begin,
    makeBridge,hooks,events,durable:()=>durable,revoke:()=>{f.guard=()=>{throw Error("REVOKED");};},bad:value=>{bad=value;},saveFailure:()=>{saveFailure=true;},isClosed:()=>closed};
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
  assert.equal(s.calls.filter(r=>r.method!=="GET").length,4);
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
  if(fault==="missing"){
    const result=await s.bridge("verifier","poll",{});assert.equal(result.waiting,true);
    let clock=s.f.now();await assert.rejects(waitReceipt(s.client,s.expected({...c,name:s.artifacts[0].name}),()=>clock,async()=>{clock+=300001;},begin),/TIMEOUT|RECEIPT|CHANGED/);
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

test("REST seconds and same-second phases work without weakening signed time",async t=>{
  const s=await setup(t);s.f.advance(125);const proof=await s.begin();
  assert.throws(()=>time(s.run.created_at),/TIME/);
  assert.equal(restTime(s.run.created_at),Date.parse(s.run.created_at));
  const c=challenge(1,"complete",fourDigest(await readFour(s.client,s.publicApi,s.f.git,head,s.f.now())));
  const a=s.upload(c);a.created_at=utc(s.f.now()).replace(/\.\d{3}Z$/,"Z");
  await s.bridge("verifier","poll",{});
  assert.equal(requireReceipt(s.f.runs,s.expected(c),s.f.now(),proof).artifact_id,a.id);
  for(const invalid of ["2026-02-30T00:00:00Z","2026-01-01T00:00:00+08:00","2026-01-01T00:00:00.1Z"])assert.throws(()=>restTime(invalid),/REST_TIME/);
});

test("queued -> in_progress waits within original deadline; wrong binding and terminal refuse",async t=>{
  const s=await setup(t);s.run.status="queued";s.run.run_started_at=null;
  await s.bridge("verifier","open",s.pin);
  assert.deepEqual(await s.bridge("verifier","poll",{}),{waiting:true});assert.equal(s.state.closed,false);
  s.run.status="in_progress";s.run.run_started_at=utc(s.f.now()).replace(".000Z","Z");
  const c=challenge(1,"begin");s.upload(c);await s.bridge("verifier","poll",{});
  assert.equal(requireReceipt(s.f.runs,s.expected(c),s.f.now()).phase,"begin");
  for(let i=0;i<3;i++)assert.equal((await s.bridge("verifier","poll",{})).waiting,true);
  assert.equal(s.calls.filter(r=>r.path==="" && !r.authorization).length,1);assert.equal(s.calls.filter(r=>r.path.startsWith("/contents/")).length,1);
  s.run.status="completed";s.run.conclusion="cancelled";await assert.rejects(s.bridge("verifier","poll",{}),/RELEASE_RUN/);
});

for(const fault of ["failCommit","failCommitAfterRename","createLost","createUnknown","completeLost","completeUnknown","revokeBeforeCommit","revokeAfterCommit","failAck"])
test("observable two-phase publication order: "+fault,async t=>{
  const s=await setup(t);
  if(fault.startsWith("revoke"))s.hooks[fault==="revokeBeforeCommit"?"commit":"decision"]=()=>s.revoke();
  else s.hooks[fault]=true;
  const success=["createLost","completeLost"].includes(fault);
  if(success)await s.begin();else await assert.rejects(s.begin());
  const writes=s.calls.filter(r=>r.method!=="GET");
  assert.equal(writes.filter(r=>r.method==="POST").length,1);
  const checks=s.f.runs.filter(r=>r.name===receiptName);
  if(["failCommit","failCommitAfterRename","createUnknown","revokeBeforeCommit","revokeAfterCommit"].includes(fault)){
    assert.equal(checks.some(r=>r.status==="completed"),false);assert.equal(writes.some(r=>r.method==="PATCH"),false);
  }
  if(success || fault==="failAck"){
    assert.equal(checks[0].conclusion,"success");
    assert.ok(s.events.indexOf("durable-decision")<s.events.indexOf("PATCH-success"));
    const durable=s.durable();const row=durable.pending??durable.begin;
    assert.equal(row.decision.check_id,checks[0].id);
    assert.equal(row.decision.summary_digest,digest(checks[0].output.summary));
  }
  if(fault==="completeUnknown"){
    assert.equal(checks[0].status,"queued");
    await assert.rejects(recoverRelease({retired:async()=>{},lookup:row=>lookupReceipt(s.client,row)},s.state,s.pin),/WRITE_UNKNOWN/);
  }
  if(fault==="createUnknown")await assert.rejects(recoverRelease({retired:async()=>{},lookup:row=>lookupReceipt(s.client,row)},s.state,s.pin),/WRITE_UNKNOWN/);
});

test("post-commit revocation keeps the durable decision, blocks next phase, and never creates another success",async t=>{
  const s=await setup(t);s.hooks.afterComplete=()=>s.revoke();await assert.rejects(s.begin(),/REVOKED/);
  const run=s.f.runs.find(r=>r.name===receiptName);assert.equal(run.conclusion,"success");
  assert.equal(s.durable().pending?.decision?.check_id??s.durable().begin?.decision?.check_id,run.id);
  assert.equal(s.calls.filter(c=>c.method==="POST").length,1);
  // The earlier committed decision is not reclassified as pre-commit failure.
  assert.equal(s.state.closed,true);
});

test("safe new session retains records and binds reused run ID to actual new attempt and fresh nonces",async t=>{
  const s=await setup(t);const oldProof=await s.begin();await s.bridge("verifier","close",{});
  const old=structuredClone(s.state);let retired=false;
  const recovery=await recoverRelease({retired:async()=>{retired=true;},lookup:row=>lookupReceipt(s.client,row)},old,s.pin);
  assert.equal(retired,true);assert.equal(recovery.outcomes[0].id,oldProof.check_run_id);
  const next={retry:recovery.retry,seen:recovery.seen},bridge=s.makeBridge(next);
  s.f.advance(125);s.run.run_attempt=2;s.run.created_at="2026-09-01T00:00:00Z";
  s.run.run_started_at=utc(s.f.now()).replace(/\.\d{3}Z$/,"Z");
  await bridge("verifier","open",s.pin);
  const begin=challenge(2,"begin");s.upload(begin);await bridge("verifier","poll",{});
  const fresh=requireReceipt(s.f.runs,s.expected(begin),s.f.now());
  assert.notEqual(fresh.session,oldProof.session);assert.notEqual(fresh.nonce,oldProof.nonce);
  const end=challenge(2,"complete",fourDigest(await readFour(s.client,s.publicApi,s.f.git,head,s.f.now())));
  s.upload(end);await bridge("verifier","poll",{});
  assert.equal(requireReceipt(s.f.runs,s.expected(end),s.f.now(),fresh).attempt,2);
  assert.equal(old.begin.proof.check_run_id,oldProof.check_run_id);assert.equal(next.open,false);
});

test("retry rejects non-retired instances and changed approved scope",async t=>{
  const s=await setup(t);await s.begin();await s.bridge("verifier","close",{});
  await assert.rejects(recoverRelease({retired:async()=>{throw Error("REPORTER_ALIVE");}},s.state,s.pin),/ALIVE/);
  await assert.rejects(recoverRelease({retired:async()=>{}},s.state,{...s.pin,tag:"v9.9.9"}),/BINDING/);
});

test("session timeout can start a new bounded generation, but cannot renew expired signed authority",async t=>{
  const s=await setup(t);s.pin.until=utc(s.f.now()+1000);await s.begin();s.f.advance(1001);
  await assert.rejects(s.bridge("verifier","poll",{}),/CLOSED/);assert.equal(s.state.open,false);
  const freshPin={...s.pin,until:utc(s.f.now()+300000)};
  const recovered=await recoverRelease({retired:async()=>{},lookup:r=>lookupReceipt(s.client,r)},s.state,freshPin);
  const next={retry:recovered.retry,seen:recovered.seen};
  s.run.run_attempt=2;s.run.run_started_at=utc(s.f.now()).replace(/\.\d{3}Z$/,"Z");
  const bridge=s.makeBridge(next,freshPin);await bridge("verifier","open",freshPin);
  const c=challenge(2,"begin");s.upload(c);await bridge("verifier","poll",{});
  const expected={...s.expected(c),session_until:freshPin.until};assert.equal(requireReceipt(s.f.runs,expected,s.f.now()).attempt,2);
  await bridge("verifier","close",{});
  const old=structuredClone(next),again=await recoverRelease({retired:async()=>{},lookup:r=>lookupReceipt(s.client,r)},old,freshPin);
  s.f.onSnapshot=r=>{r.expires_at=utc(s.f.now()-1);};
  await assert.rejects(s.makeBridge({retry:again.retry,seen:again.seen},freshPin)("verifier","open",freshPin));
  assert.equal(s.f.runs.filter(r=>r.name===receiptName).length,2);
});

for(const replay of ["old-attempt","old-nonce"])
test("new generation refuses inherited "+replay,async t=>{
  const s=await setup(t),old=await s.begin();await s.bridge("verifier","close",{});
  const recovered=await recoverRelease({retired:async()=>{},lookup:r=>lookupReceipt(s.client,r)},s.state,s.pin);
  const bridge=s.makeBridge({retry:recovered.retry,seen:recovered.seen});
  if(replay==="old-nonce")s.run.run_attempt=2;
  await bridge("verifier","open",s.pin);
  if(replay==="old-nonce")s.upload(challenge(2,"begin","0".repeat(64),old.nonce));
  await assert.rejects(bridge("verifier","poll",{}),replay==="old-attempt"?/OLD_ATTEMPT/:/CHANGED/);
  assert.equal(s.f.runs.filter(r=>r.name===receiptName).length,1);
});

test("no-receipt waiting uses actual session remainder; an existing witness can only shorten it",async()=>{
  for(const hasBegin of [false,true]){
    let clock=Date.parse("2026-12-22T00:00:00.000Z");const start=clock;
    const expected={head,session_until:utc(clock+60000)};
    await assert.rejects(waitReceipt({get:async()=>({total_count:0,check_runs:[]})},expected,()=>clock,async ms=>{clock+=ms;},hasBegin?{expires_at:utc(clock+5000)}:undefined),/TIMEOUT/);
    assert.equal(clock-start,hasBegin?5000:60000);
  }
});

test("B5 consecutive retry before new observation retains original run and highest attempt",async t=>{
  const s=await setup(t),first=await s.begin();await s.bridge("verifier","close",{});
  const history=[structuredClone(s.state)];
  const recovered=await recoverRelease({retired:async()=>{},lookup:r=>lookupReceipt(s.client,r)},history[0],s.pin);
  const middle={retry:recovered.retry,seen:recovered.seen},middleBridge=s.makeBridge(middle);
  s.f.onSnapshot=r=>{r.revoked=true;};await assert.rejects(middleBridge("verifier","open",s.pin));
  assert.equal(middle.observed_attempt,undefined);delete s.f.onSnapshot;
  const next=await recoverRelease({history,retired:async()=>{},lookup:r=>lookupReceipt(s.client,r)},middle,s.pin);
  assert.equal(next.retry.run_id,601);assert.equal(next.retry.attempt,1);
  const last={retry:next.retry,seen:next.seen},bridge=s.makeBridge(last);
  await bridge("verifier","open",s.pin);
  s.run.status="completed";s.run.conclusion="cancelled";
  assert.deepEqual(await bridge("verifier","poll",{}),{waiting:true});
  assert.equal(s.f.runs.filter(r=>r.name===receiptName).length,1);
  s.f.advance(125);s.run.run_attempt=2;s.run.status="in_progress";s.run.conclusion=null;s.run.run_started_at=utc(s.f.now()).replace(/\.\d{3}Z$/,"Z");
  const begin=challenge(2,"begin");s.upload(begin);await bridge("verifier","poll",{});
  const proof=requireReceipt(s.f.runs,s.expected(begin),s.f.now());assert.notEqual(proof.nonce,first.nonce);
  const end=challenge(2,"complete",fourDigest(await readFour(s.client,s.publicApi,s.f.git,head,s.f.now())));
  s.upload(end);await bridge("verifier","poll",{});assert.equal(requireReceipt(s.f.runs,s.expected(end),s.f.now(),proof).attempt,2);
  assert.notEqual(end.nonce,first.nonce);assert.equal(last.highest_attempt,2);
});

for(const fault of ["another-run","lower-attempt","seen-higher-attempt"])
test("B5 durable retry lower bound refuses "+fault,async t=>{
  const s=await setup(t);await s.begin();await s.bridge("verifier","close",{});
  const original=structuredClone(s.state),r=await recoverRelease({retired:async()=>{},lookup:x=>lookupReceipt(s.client,x)},original,s.pin);
  const middle={retry:r.retry,seen:r.seen},bridge=s.makeBridge(middle);await bridge("verifier","open",s.pin);
  if(fault==="another-run")s.run.id=602;
  if(fault==="lower-attempt")s.run.run_attempt=0;
  if(fault==="seen-higher-attempt"){
    // The new attempt is genuinely observed queued, then a third attempt
    // arrives within the same generation. Even the refusal preserves 3.
    s.run.run_attempt=2;s.run.status="queued";s.run.run_started_at=null;
    assert.deepEqual(await bridge("verifier","poll",{}),{waiting:true});
    s.run.run_attempt=3;s.run.status="in_progress";s.run.run_started_at=utc(s.f.now());
  }
  await assert.rejects(bridge("verifier","poll",{}));
  const next=await recoverRelease({history:[original],retired:async()=>{},lookup:x=>lookupReceipt(s.client,x)},middle,s.pin);
  assert.equal(next.retry.run_id,601);assert.equal(next.retry.attempt,fault==="seen-higher-attempt"?3:1);
  assert.equal(s.f.runs.filter(x=>x.name===receiptName).length,1);
});

test("B5 unresolved write survives recovery; committed-success acknowledgement failure stays committed",async t=>{
  const unknown=await setup(t);unknown.hooks.completeUnknown=true;await assert.rejects(unknown.begin());
  const snapshot=structuredClone(unknown.durable());const key=snapshot.pending.decision.check_id;
  await assert.rejects(recoverRelease({retired:async()=>{},lookup:r=>lookupReceipt(unknown.client,r)},snapshot,unknown.pin),/WRITE_UNKNOWN/);
  assert.equal(snapshot.pending.decision.check_id,key);assert.equal(snapshot.pending.completion_started,true);
  const committed=await setup(t);committed.hooks.failAck=true;await assert.rejects(committed.begin());
  const saved=structuredClone(committed.durable()),row=saved.pending;
  const result=await recoverRelease({retired:async()=>{},lookup:r=>lookupReceipt(committed.client,r)},saved,committed.pin);
  assert.equal(result.outcomes[0].id,row.decision.check_id);assert.equal(result.outcomes[0].state,"completed");
  assert.equal(result.outcomes[0].summary_digest,row.decision.summary_digest);
});
