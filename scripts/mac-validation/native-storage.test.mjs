// Real local snapshot files; test-owned signing identities, no App/TLS calls.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { closeSync, fsyncSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { holder } from "./native-custodian.mjs";
import { fixture, head } from "./fixture.mjs";
import { digest } from "./policy.mjs";

function setup(t) {
  const f=fixture(),directory=mkdtempSync(join(realpathSync(tmpdir()),"holder-storage-"));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const secrets={webhook:f.keys.webhook},private_keys={};
  for(const key of ["deployment","control","channel","witness"]){
    private_keys[key]=key;secrets[key]=generateKeyPairSync("ed25519").privateKey.export({format:"pem",type:"pkcs8"});
  }
  const config={state:"provisioned",dispatch_enabled:true,check_writes_enabled:false,directory,
    config:f.config,approved_sha:head,private_keys,webhook_secret:"webhook",roles:{intake:{uid:61298},controller:{uid:61299}}};
  const file=join(directory,"holder.json");writeFileSync(file,"{}");
  const load=()=>JSON.parse(readFileSync(file,"utf8"));
  const make=(state,save)=>holder(config,{state,now:f.now,bytes:path=>secrets[path],...(save?{save}:{})});
  const packet=()=>{const e=f.envelope();return {headers:{"x-github-event":e.event,"x-github-delivery":e.delivery,"x-hub-signature-256":e.signature},raw:Buffer.from(e.body,"base64"),id:e.delivery};};
  const manual={action:"manual",sha:head,subject:null};
  const snapshot=state=>{const fd=openSync(file+".next","w",0o600);try{writeFileSync(fd,JSON.stringify(state));fsyncSync(fd);}finally{closeSync(fd);}renameSync(file+".next",file);};
  return {f,config,file,load,make,packet,manual,snapshot};
}

test("uncertain after-rename save freezes a second delivery in the same process",async t=>{
  const x=setup(t),state=x.load(),first=x.packet(),second=x.packet();let calls=0;
  const service=x.make(state,()=>{calls++;x.snapshot(state);if(calls===1)throw new Error("DIRECTORY_FSYNC");});
  assert.throws(()=>service.webhook(first.headers,first.raw),/DIRECTORY_FSYNC/);
  const authoritative=readFileSync(x.file,"utf8");assert.ok(x.load().accepted[first.id]);
  assert.throws(()=>service.webhook(second.headers,second.raw),/STORAGE_UNCERTAIN/);
  assert.equal(state.storage_uncertain,true);
  assert.throws(()=>service.control(x.manual),/STORAGE_UNCERTAIN/);
  assert.throws(()=>service.grant({},"controller"),/STORAGE_UNCERTAIN/);
  await assert.rejects(service.rpc("intake","read",{}),/STORAGE_UNCERTAIN/);
  assert.equal(readFileSync(x.file,"utf8"),authoritative);assert.equal(calls,1);
  const reloaded=x.load(),restarted=x.make(reloaded),record=structuredClone(reloaded.deliveries[0]);
  restarted.webhook(first.headers,first.raw);restarted.webhook(second.headers,second.raw);
  assert.equal(reloaded.deliveries.length,2);assert.deepEqual(reloaded.deliveries[0],record);
  assert.ok(reloaded.accepted[first.id]);assert.ok(reloaded.accepted[second.id]);
});

test("manual commits one complete receipt instead of separate capture and inbox writes",t=>{
  const x=setup(t),state=x.load(),saves=[];
  const service=x.make(state,()=>saves.push(structuredClone(state)));
  const result=service.control(x.manual);
  assert.equal(saves.length,1);assert.ok(saves[0].accepted[result.delivery]);
  assert.equal(saves[0].deliveries[0].record.delivery,result.delivery);assert.equal(saves[0].inbox[0].delivery,result.delivery);
  const original=structuredClone(state.archive[result.delivery]);
  x.f.advance(70000);const again=service.control(x.manual);
  assert.equal(again.delivery,result.delivery);assert.equal(state.deliveries.length,1);assert.equal(state.inbox.length,1);
  assert.deepEqual(state.archive[result.delivery],original); // no renewed expiry or signature
});

for(const point of ["before-rename","after-rename"])test("manual failure freezes and restart recovers the same request: "+point,t=>{
  const x=setup(t),state=x.load();let attempted;
  const service=x.make(state,()=>{
    attempted=state.deliveries[0].record.delivery;
    assert.ok(state.archive[attempted]);assert.ok(state.accepted[attempted]);assert.equal(state.inbox.length,1);
    if(point==="after-rename")x.snapshot(state);
    throw new Error("INTERRUPTED");
  });
  assert.throws(()=>service.control(x.manual),/INTERRUPTED/);
  assert.equal(state.deliveries,undefined);assert.equal(state.archive,undefined);assert.equal(state.accepted,undefined);
  assert.throws(()=>service.control(x.manual),/STORAGE_UNCERTAIN/);
  const other=x.packet();assert.throws(()=>service.webhook(other.headers,other.raw),/STORAGE_UNCERTAIN/);
  const reloaded=x.load(),restarted=x.make(reloaded),result=restarted.control(x.manual);
  assert.equal(result.delivery,attempted);assert.equal(reloaded.deliveries.length,1);assert.equal(reloaded.inbox.length,1);
  assert.ok(reloaded.accepted[attempted]);assert.deepEqual(x.load(),reloaded);
  assert.equal(restarted.control(x.manual).delivery,attempted);assert.equal(reloaded.inbox.length,1);
});

test("manual redelivery repairs only its original signed intent and keeps operator boundaries",async t=>{
  const x=setup(t),state=x.load(),service=x.make(state);
  const result=service.control(x.manual),original=structuredClone(state.archive[result.delivery]);
  state.inbox=[];delete state.accepted;
  assert.equal(service.control(x.manual).delivery,result.delivery);
  assert.deepEqual(state.inbox,[original]);assert.equal(state.deliveries.length,1);
  assert.throws(()=>service.control({...x.manual,sha:"a".repeat(40)}),/APPROVAL/);
  assert.throws(()=>service.control({...x.manual,subject:digest("foreign")}),/APPROVAL/);
  const {authenticatedRequest}=await import("./native-custodian.mjs");
  x.config.certificates={reader:"verifier"};
  await assert.rejects(authenticatedRequest(x.config,service,"/control",{authorized:true,getPeerCertificate:()=>({fingerprint256:"reader"})},x.manual),/ROLE/);
  state.archive[result.delivery].signature="f".repeat(128);
  assert.throws(()=>service.control(x.manual));assert.equal(state.deliveries.length,1);
});

test("manual duplicate after consumption does not create another request",async t=>{
  const x=setup(t),state=x.load(),service=x.make(state),result=service.control(x.manual);
  state.sessions={intake:{role:"intake",active:true}};
  assert.equal((await service.rpc("intake","read",{session:"intake"})).delivery,result.delivery);
  assert.equal(service.control(x.manual).delivery,result.delivery);assert.equal(state.inbox.length,0);
  assert.equal(state.deliveries.length,1);
});

test("a failed retry-control transaction restores the existing report gate object",t=>{
  const x=setup(t),state=x.load();const service=x.make(state,()=>{throw new Error("DISK");});
  const gate=state.gate,original=structuredClone(gate);
  assert.throws(()=>service.control({action:"retry",sha:head,subject:digest("task")}),/DISK/);
  assert.equal(state.gate,gate);assert.deepEqual(gate,original);assert.equal(state.approvals,undefined);
  assert.equal(state.storage_uncertain,true);
});
