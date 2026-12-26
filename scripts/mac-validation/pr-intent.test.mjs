// Fixed PR operator source: test-owned keys/API/Git objects; no live signing.
import test from "node:test";
import assert from "node:assert/strict";
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import { holder, authenticatedRequest } from "./native-custodian.mjs";
import { authorizations, deliverySource } from "./evidence.mjs";
import { receive, inspect } from "./intake.mjs";
import { audit, drain } from "./controller.mjs";
import { validate } from "./store.mjs";
import { fixture, merge, tree } from "./fixture.mjs";
import { branch, digest, repoId } from "./policy.mjs";

const snapshot={repo_id:repoId,pr:42,source_repo_id:repoId,source_ref:"refs/heads/agent/kiki/4e0050b72484",ref:branch,
  head_sha:"83c9e48475c04adb9877e72aabf98a97f7f96d21",base_sha:"7ebe9efc862d37a7615f9548ef94babc1fc0f9fb"};

function setup(paths=["scripts/ci-scope.test.mjs"],save=()=>{}) {
  const f=fixture(paths);f.config.pr42={...snapshot};f.tip=snapshot.base_sha;
  f.state.origin=f.state.cursor=snapshot.base_sha;f.state.identity=digest(f.config);f.sources.origin=snapshot.base_sha;
  Object.assign(f.pull,{number:42});Object.assign(f.pull.base,{sha:snapshot.base_sha});
  Object.assign(f.pull.head,{sha:snapshot.head_sha,ref:snapshot.source_ref.slice(11),repo:{id:repoId,full_name:"quboqin/multica"}});
  const get=f.github.get;let sourceHead=snapshot.head_sha;
  f.github.get=async path=>path.startsWith("/git/ref/heads/agent/")?{ref:snapshot.source_ref,object:{type:"commit",sha:sourceHead}}:get(path);
  f.git.commit=hash=>({tree,parents:hash===merge?[snapshot.base_sha,snapshot.head_sha]:[snapshot.base_sha]});
  const state={gate:{},deliveries:[],approvals:{}};const secrets={webhook:f.keys.webhook},private_keys={};
  for(const name of ["control","channel","witness"]){
    const pair=generateKeyPairSync("ed25519");private_keys[name]=name;secrets[name]=pair.privateKey.export({type:"pkcs8",format:"pem"});
    if(name!=="witness")f.keys[name]=pair.publicKey;
  }
  const config={state:"provisioned",dispatch_enabled:true,check_writes_enabled:false,config:f.config,approved_sha:snapshot.head_sha,
    directory:"/test-owned",private_keys,webhook_secret:"webhook",roles:{controller:{uid:61298}},certificates:{operator:"operator",verifier:"verifier"}};
  const service=holder(config,{state,save:()=>save(state),now:f.now,bytes:p=>secrets[p]});
  const approvals=authorizations({state:state.approvals,save(){},current:()=>true},f.config,f.keys,f.gate.registerRetry);
  const source=deliverySource({config:f.config,keys:f.keys,now:f.now,journal:{state:state.deliveries,save(){},current:()=>true},
    archive:{get:id=>state.archive[id]},approvals,seal(){throw new Error("READ_ONLY");}});
  Object.assign(f,{delivery:source.delivery,highWater:source.highWater,settle:approvals.settle});
  Object.assign(f.sources,{channel:source,approvals});
  const packet={action:"pr42",sha:snapshot.head_sha,subject:null};
  const submit=async p=>{const receipt=service.control(p??packet);await drain(f.state,()=>{},f,source.highWater());return receipt;};
  return {f,state,config,service,source,packet,submit,drift:value=>{sourceHead=value;},
    resign:record=>sign(null,Buffer.from("control\n"+JSON.stringify(record)),createPrivateKey(secrets.control)).toString("hex"),
    restart:loaded=>holder(config,{state:loaded,save(){},now:f.now,bytes:p=>secrets[p]})};
}

test("operator PR42 produces original two PR Checks through intake, witness, reporter and audit",async()=>{
  const x=setup(),{f}=x;const receipt=await x.submit();const job=Object.values(f.state.jobs)[0];
  assert.equal(job.request.authorization.record.action,"pr42");assert.equal(job.request.event,"pr");
  assert.equal(x.state.deliveries[0].record.event,"control");assert.equal(job.candidate.tested_sha,snapshot.head_sha);
  assert.deepEqual(Object.values(job.history).map(rows=>rows[0].plan.name),["mac-pr-install-v1","mac-pr-processtree-v1"]);
  assert.equal(job.review,true);await x.submit({action:"approve",sha:snapshot.head_sha,subject:job.key});
  for(let i=0;i<5;i++)await f.step();
  assert.equal((await audit(job,f)).length,2);
  assert.ok(f.runs.every(run=>run.head_sha===snapshot.head_sha));
  assert.deepEqual([...new Set(f.runs.map(run=>run.name))].sort(),["mac-pr-install-v1","mac-pr-processtree-v1"]);
  validate(f.state,f.config,f.keys);
  const run=f.runs[0],name=run.name;run.name="mac-manual-install-v1";
  await assert.rejects(audit(job,f));run.name=name;
  const id=run.external_id;run.external_id=digest("other-generation");await assert.rejects(audit(job,f));run.external_id=id;
  const archived=structuredClone(x.state.archive[receipt.delivery]);f.advance(70000);
  assert.equal(x.service.control(x.packet).delivery,receipt.delivery);assert.deepEqual(x.state.archive[receipt.delivery],archived);
});

for(const fault of ["closed","head","source-ref","source-repo","source-name","base","target","merge-unknown","merge-parents","merge-tree","pull-refs","diff","double-read","source-drift","source-second-read"])
test("fixed operator intent refuses independently observed PR drift: "+fault,async()=>{
  const x=setup(),{f}=x;x.service.control(x.packet);
  const envelope=x.state.inbox[0],request=receive(envelope,f.config,f.keys,f.now());
  if(fault==="closed")f.pull.state="closed";
  if(fault==="head")f.pull.head.sha="a".repeat(40);
  if(fault==="source-ref")f.pull.head.ref="foreign";
  if(fault==="source-repo")f.pull.head.repo.id=19;
  if(fault==="source-name")f.pull.head.repo.full_name="foreign/repo";
  if(fault==="base")f.tip="a".repeat(40);
  if(fault==="target")f.pull.base.ref="foreign";
  if(fault==="merge-unknown")f.pull.mergeable=null;
  if(fault==="merge-parents")f.git.commit=()=>({tree,parents:[snapshot.head_sha,snapshot.base_sha]});
  if(fault==="merge-tree")f.git.commit=hash=>({tree:hash===merge?"a".repeat(40):tree,parents:[snapshot.base_sha,snapshot.head_sha]});
  if(fault==="pull-refs")f.git.pullRefs=()=>{throw new Error("PULL_REF");};
  if(fault==="diff")f.files[0].filename="unrelated";
  if(fault==="double-read")f.onApi=({path})=>{if(path.includes("/files?"))f.pull.head.sha="a".repeat(40);};
  if(fault==="source-drift")x.drift("a".repeat(40));
  if(fault==="source-second-read")f.onApi=({path})=>{if(path.includes("/files?"))x.drift("a".repeat(40));};
  await assert.rejects(inspect(request,f));assert.equal(f.runs.length,0);
});

test("operator certificate, exact approved binding, signature and expiry precede dispatch",async()=>{
  const x=setup();const peer={authorized:true,getPeerCertificate:()=>({fingerprint256:"verifier"})};
  await assert.rejects(authenticatedRequest(x.config,x.service,"/control",peer,x.packet),/ROLE/);
  for(const patch of [{pr:41},{repo_id:19},{source_repo_id:19},{source_ref:"refs/heads/other"},{ref:"refs/heads/other"},{head_sha:"a".repeat(40)}]){
    x.config.config.pr42={...snapshot,...patch};assert.throws(()=>x.service.control(x.packet));
  }
  x.config.config.pr42={...snapshot};x.service.control(x.packet);const e=structuredClone(x.state.inbox[0]);
  assert.throws(()=>receive({...e,signature:"f".repeat(128)},x.f.config,x.f.keys,x.f.now()),/SIGNATURE/);
  assert.throws(()=>receive(e,x.f.config,x.f.keys,x.f.now()+60000),/EXPIRED/);
  const body=JSON.parse(Buffer.from(e.body,"base64"));body.source_ref="refs/heads/other";
  assert.throws(()=>receive({...e,body:Buffer.from(JSON.stringify(body)).toString("base64")},x.f.config,x.f.keys,x.f.now()),/SIGNATURE/);
  for(const patch of [{ref:"refs/heads/other"},{repo_id:19},{source_repo_id:19},{source_ref:"refs/heads/other"},
    {sha:"a".repeat(40)},{base_sha:"a".repeat(40)},{pr:43},{schema:2}]){
    const original=JSON.parse(Buffer.from(e.body,"base64")),record={...original,...patch};
    assert.throws(()=>receive({...e,body:Buffer.from(JSON.stringify(record)).toString("base64"),signature:x.resign(record)},x.f.config,x.f.keys,x.f.now()),/PR_BINDING|AUTHORIZATION/);
  }
});

test("same signed intent dedupes, webhook provenance for the same head remains a separate conflict",async()=>{
  const x=setup(),receipt=await x.submit(),first=Object.values(x.f.state.jobs)[0];
  await x.submit();assert.equal(x.state.deliveries.length,1);assert.equal(Object.keys(x.f.state.jobs).length,1);
  const e=x.f.envelope("pull_request",{number:42});x.service.webhook({"x-github-event":e.event,"x-github-delivery":e.delivery,"x-hub-signature-256":e.signature},Buffer.from(e.body,"base64"));
  await drain(x.f.state,()=>{},x.f,x.source.highWater());
  const jobs=Object.values(x.f.state.jobs);assert.equal(jobs.length,2);assert.ok(jobs.every(job=>job.conflict));
  assert.notEqual(jobs[0].key,jobs[1].key);assert.equal(first.delivery,receipt.delivery);assert.equal(x.f.runs.length,0);
});

test("operator PR receipt failure freezes until authoritative reload and preserves stable ID",()=>{
  let attempted,written;const x=setup(undefined,state=>{attempted=state.deliveries[0].record.delivery;written=structuredClone(state);throw new Error("DISK");});
  assert.throws(()=>x.service.control(x.packet),/DISK/);assert.equal(x.state.archive,undefined);
  assert.throws(()=>x.service.control(x.packet),/STORAGE_UNCERTAIN/);assert.ok(attempted);
  const before=structuredClone(written.archive[attempted]);x.f.advance(70000);
  assert.equal(x.restart(written).control(x.packet).delivery,attempted);
  assert.equal(written.deliveries.length,1);assert.equal(written.inbox.length,1);assert.deepEqual(written.archive[attempted],before);
});

test("closed PR is rejected at drain and unknown merge data cannot dispatch",async()=>{
  const closed=setup();closed.service.control(closed.packet);closed.f.pull.state="closed";
  await drain(closed.f.state,()=>{},closed.f,closed.source.highWater());
  assert.equal(Object.values(closed.f.state.deliveries)[0].rejection,"SUPERSEDED");assert.equal(closed.f.runs.length,0);
  const unknown=setup();unknown.service.control(unknown.packet);unknown.f.pull.mergeable=null;
  assert.equal(await drain(unknown.f.state,()=>{},unknown.f,unknown.source.highWater()),0);
  assert.equal(unknown.f.state.sequence,0);assert.ok(unknown.f.state.inbox[1]);
  assert.equal(unknown.f.runs.length,0);assert.equal(Object.keys(unknown.f.state.jobs).length,0);
});
