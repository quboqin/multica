// Test-owned identities and in-memory stores. No real App, TLS or Check writes.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { holder } from "./native-custodian.mjs";
import { fixture, head } from "./fixture.mjs";
import { digest } from "./policy.mjs";

function setup(overrides={}) {
  const f=fixture();const state={};const secrets={webhook:f.keys.webhook};
  const private_keys={};
  for(const name of ["deployment","control","channel","witness"]){
    private_keys[name]=name;
    secrets[name]=generateKeyPairSync("ed25519").privateKey.export({format:"pem",type:"pkcs8"});
  }
  const actual={uid:61298,host:"synthetic",node:digest("node"),bootstrap:digest("boot"),git:digest("git"),adapter:digest("adapter"),modules:{}};
  const roles={manager:{uid:61298},controller:{uid:61299},intake:{uid:61300},reporter:{uid:61301},verifier:{uid:61302}};
  const manifest={...actual,roles};
  const config={state:"provisioned",dispatch_enabled:true,directory:"/holder",config:f.config,manifest,roles,
    private_keys,webhook_secret:"webhook",approved_sha:head,templates:{"install-v1":"template"}};
  secrets.template=Buffer.from(JSON.stringify({candidate:{tested_sha:head,tree:"4".repeat(40),input_digest:digest("input"),command_id:"install-v1"}}));
  const service=holder(config,{state,save(){},now:f.now,bytes:path=>secrets[path],...overrides});
  function open(role="manager") {
    const seen={...actual,uid:roles[role].uid};const nonce=digest(Math.random());
    service.grant({role,nonce,actual:seen,operation:{action:role==="manager"?"serve":role==="reporter"?"report":"init",args:[]}},role);
    return service.rpc(role,"open",{role,nonce,deployment:f.config.deployment});
  }
  return {f,state,config,service,open,actual,secrets};
}

test("custodian raw webhook: original bytes, repo and installation are verified; exact duplicates only",()=>{
  const {f,state,service}=setup();const envelope=f.envelope();const raw=Buffer.from(envelope.body,"base64");
  const headers={"x-github-event":"pull_request","x-github-delivery":envelope.delivery,"x-hub-signature-256":envelope.signature};
  assert.deepEqual(service.webhook(headers,raw),{accepted:true,duplicate:false});
  assert.deepEqual(service.webhook(headers,raw),{accepted:true,duplicate:true});
  assert.equal(state.deliveries.length,1);assert.equal(state.archive[envelope.delivery].body,envelope.body);
  assert.throws(()=>service.webhook(headers,Buffer.concat([raw,Buffer.from(" ")])));
  for(const patch of [{repository:{id:1,full_name:"other/repo"}},{installation:{id:1}}]){
    const other=f.envelope("pull_request",patch);const h={...headers,"x-github-delivery":other.delivery,"x-hub-signature-256":other.signature};
    assert.throws(()=>service.webhook(h,Buffer.from(other.body,"base64")));
  }
  assert.equal(state.deliveries.length,1);
});

test("custodian grant: unknown identity/action and replay cannot establish a session",async()=>{
  const {f,service,actual}=setup();const role="manager",nonce=digest("challenge");
  const request={role,nonce,actual,operation:{action:"serve",args:[]}};
  assert.throws(()=>service.grant({...request,actual:{...actual,uid:0}},role),/GRANT/);
  assert.throws(()=>service.grant({...request,operation:{action:"arbitrary",args:[]}},role),/OPERATION/);
  service.grant(request,role);
  assert.throws(()=>service.grant(request,role),/GRANT/);
  const value=await service.rpc(role,"open",{role,nonce,deployment:f.config.deployment});
  assert.ok(value.id);await assert.rejects(service.rpc(role,"open",{role,nonce,deployment:f.config.deployment}),/GRANT/);
  await assert.rejects(service.rpc("reporter","gate",{session:value.id,method:"begin",args:[]}),/SESSION/);
});

test("custodian state: arm is inert, externally approved, single-use and role-limited",async()=>{
  const {f,state,service,open}=setup();const session=(await open()).id;
  const token={tested_sha:head,tree:"4".repeat(40),input_digest:digest("input"),command_id:"install-v1",
    issued_at:new Date(f.now()).toISOString(),expires_at:new Date(f.now()+21600000).toISOString()};
  await assert.rejects(service.rpc("manager","arm",{session,binding:digest("wrong"),token}),/CLAIM/);
  const wrong={...token,tested_sha:"f".repeat(40)};
  await assert.rejects(service.rpc("manager","arm",{session,binding:digest(wrong),token:wrong}),/APPROVAL/);
  assert.equal(await service.rpc("manager","arm",{session,binding:digest(token),token}),true);
  assert.equal(state.active.control,undefined);assert.deepEqual(state.active.token,token);
  await assert.rejects(service.rpc("manager","arm",{session,binding:digest(token),token}),/CLAIM/);
  await assert.rejects(service.rpc("manager","gate",{session,method:"begin",args:[]}),/ROLE/);
  const record=JSON.stringify({version:1,previous:null,state:{}});
  await assert.rejects(service.rpc("manager","commit",{session,name:"controller",record,previous:null,next:digest(["controller",record])}),/PARTITION/);
});

test("custodian unprovisioned handoff never accepts deliveries, controls, grants or App calls",async()=>{
  const {config,f}=setup();config.state="unprovisioned";config.dispatch_enabled=false;
  const service=holder(config,{state:{},save(){},now:f.now,bytes(){throw new Error("NO_CREDENTIAL");}});
  assert.throws(()=>service.webhook({},Buffer.from("{}")),/UNPROVISIONED/);
  assert.throws(()=>service.control({}),/UNPROVISIONED/);
  assert.throws(()=>service.grant({},"manager"),/UNPROVISIONED/);
  await assert.rejects(service.verifyApp(),/UNPROVISIONED/);
});

test("custodian App provenance: actual API identity and selected repo precede scoped token release",async()=>{
  let wrong=false;const calls=[];
  const {f,config,service,secrets}=setup({fetch:async(url,request)=>{
    calls.push({url,request});let value;
    if(url==="https://api.github.com/app")value={id:wrong?999:321};
    else if(url.endsWith("/app/installations/654"))value={id:654,app_id:321,account:{login:"quboqin"},repository_selection:"selected",suspended_at:null,
      permissions:{metadata:"read",checks:"write",contents:"read",pull_requests:"read"},events:["push","pull_request"]};
    else if(url.endsWith("/access_tokens"))value={token:"synthetic-reader",expires_at:new Date(f.now()+3600000).toISOString(),repository_selection:"selected",
      repositories:[{id:1349369744}],permissions:JSON.parse(request.body).permissions};
    else value={total_count:1,repositories:[{id:1349369744,full_name:"quboqin/multica"}]};
    return {ok:true,json:async()=>value};
  }});
  config.app_private_key="app";
  secrets.app=generateKeyPairSync("rsa",{modulusLength:2048}).privateKey.export({format:"pem",type:"pkcs8"});
  assert.equal(await service.verifyApp(),"synthetic-reader");
  const post=calls.find(c=>c.request.method==="POST");
  assert.deepEqual(JSON.parse(post.request.body),{repository_ids:[1349369744],permissions:{metadata:"read",contents:"read",pull_requests:"read",checks:"read"}});
  assert.ok(calls.every(c=>c.request.redirect==="error"));
  wrong=true;await assert.rejects(service.verifyApp(),/APP_IDENTITY/);
});

test('journal fault readback binds the original writer to its witnessed kernel instance',async()=>{
  let retired=false;
  const owner={id:'e-test-owned-writer',pid:65000};
  const instance={pid:owner.pid,uid:61298,ruid:61298,svuid:61298,path:'/Library/MulticaMac/node',token:[0,61298,0,61298,0,65000,0,1]};
  const {config,actual,open,service,state}=setup({lock:()=>owner,execFile:(_exe,args,options)=>{
    assert.ok(args.includes('--journal'));
    const request=JSON.parse(options.input);
    if(request.action==='capture')return JSON.stringify(instance);
    assert.deepEqual(request.instance,instance);return JSON.stringify(retired);
  }});
  config.manifest.native={files:{}};actual.pid=owner.pid;
  const session=(await open()).id;
  const record=JSON.stringify({version:1,previous:null,state:{tasks:{}}});const next=digest(['manager',record]);
  await service.rpc('manager','commit',{session,name:'manager',previous:null,next,record});
  const args={session,name:'manager',owner,head:next};
  assert.equal(await service.rpc('manager','retired',args),false);
  retired=true;assert.equal(await service.rpc('manager','retired',args),true);
  await assert.rejects(service.rpc('manager','retired',{...args,head:digest('old')}),/WRITER_BINDING/);
  assert.equal(await service.rpc('manager','retired',{...args,owner:{id:'uncaptured',pid:65000}}),false);
  assert.equal(state.writers.manager.manager[digest(owner.id)].head,next);
});
