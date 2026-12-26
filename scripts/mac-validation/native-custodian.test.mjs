// Test-owned identities and in-memory stores. No real App, TLS or Check writes.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { createServer } from "node:http";
import { closeSync, fsyncSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authenticatedRequest, holder } from "./native-custodian.mjs";
import { fixture, head } from "./fixture.mjs";
import { digest, repoId, utc } from "./policy.mjs";
import { challenge, workflowPath } from "./release-bridge.mjs";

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

function appSetup(overrides={}) {
  const calls=[];
  const instance=setup({fetch:async(url,request)=>{
    calls.push({url,request});let value;
    if(url==="https://api.github.com/app")value={id:321};
    else if(url.endsWith("/app/installations/654"))value={id:654,app_id:321,account:{login:"quboqin"},repository_selection:"selected",suspended_at:null,
      permissions:{metadata:"read",checks:"write",contents:"read",pull_requests:"read"},events:["push","pull_request"]};
    else if(url.endsWith("/access_tokens"))value={token:"synthetic-reader",expires_at:new Date(instance.f.now()+3600000).toISOString(),repository_selection:"selected",
      repositories:[{id:1349369744}],permissions:JSON.parse(request.body).permissions};
    else value={total_count:1,repositories:[{id:1349369744,full_name:"quboqin/multica"}]};
    return {ok:true,json:async()=>value};
  },...overrides});
  instance.config.app_private_key="app";
  instance.secrets.app=generateKeyPairSync("rsa",{modulusLength:2048}).privateKey.export({format:"pem",type:"pkcs8"});
  return {...instance,calls};
}

test("release grant is fixed to the protected P/tag/deadline and never a general ref operation",()=>{
  const {service,config,f,actual,state}=setup();
  config.release={head,tag:"v0.10.1",until:new Date(f.now()+300000).toISOString(),workflow_digest:digest("workflow")};
  const operation={action:"release-session",args:[head,config.release.tag,config.release.until]};
  const grant=op=>service.grant({role:"verifier",nonce:digest(Math.random()),actual:{...actual,uid:config.roles.verifier.uid},operation:op},"verifier");
  assert.equal(grant(operation).record.operation.action,"release-session");
  for(const args of [["refs/heads/qqb_main",config.release.tag,config.release.until],[head,"v9.9.9",config.release.until],
    [head,config.release.tag,new Date(f.now()+299000).toISOString()],[head]])assert.throws(()=>grant({...operation,args}),/BINDING/);
  assert.equal(Object.keys(state.grants).length,1);
});

test("release RPC rejects controller, ordinary verifier, arbitrary reporter and unsigned inputs",async()=>{
  const {service,state}=setup();
  for(const role of ["controller","verifier","reporter"]){
    state.sessions??={};state.sessions[role]={role,active:true,operation:{action:role==="verifier"?"verify-push":"report",args:[]}};
    const request={operation:"release",method:role==="reporter"?"record":"open",args:{id:digest("invented")}};
    await assert.rejects(service.rpc(role,"authority",{session:role,args:[request]}),/ROLE/);
  }
  assert.equal(state.release,undefined);
});

test("holder restart freezes a persisted pending release rather than replaying its ready or success",()=>{
  const {config,secrets,f}=setup();const state={release:{open:true,closed:false,pending:{proof:{verdict:"untrusted"}}}};
  let saved=0;holder(config,{state,now:f.now,bytes:path=>secrets[path],save(){saved++;}});
  assert.equal(state.release.closed,true);assert.equal(saved,1);
});

test("release publication order rejects a ledger write not yet committed to its authoritative head",async()=>{
  // Synthetic kernel reply only; the mismatch must stop before any GitHub or
  // token call. Raw journal bytes matter in addition to the saved head map.
  const raw=JSON.stringify({state:{jobs:{}}});
  const {service,config,state,f}=setup({record:()=>raw,execFile:()=>"false"});
  config.check_writes_enabled=true;
  config.release={head,tag:"v0.10.1",until:new Date(f.now()+300000).toISOString(),workflow_digest:digest("workflow")};
  state.sessions={verifier:{role:"verifier",active:true,instance:{pid:999},operation:{action:"release-session",args:[head,config.release.tag,config.release.until]}}};
  state.heads={controller:{controller:digest(["controller",raw])},manager:{manager:digest("previous raw bytes")}};
  await assert.rejects(service.rpc("verifier","authority",{session:"verifier",args:[{operation:"release",method:"open",args:config.release}]}),/ROLLBACK/);
  assert.equal(state.release.closed,true);
});

for(const blocker of ["owner","reporter","none"])
test("protected retry entry proves old instances retired before preserving history: "+blocker,async()=>{
  const raw=JSON.stringify({state:{jobs:{}}});
  const {service,config,state,f}=setup({record:()=>raw,execFile:(_file,_args,options)=>{
    const p=JSON.parse(options.input);return JSON.stringify(p.instance.pid===100?blocker!=="owner":p.instance.pid===200?blocker!=="reporter":false);
  }});
  config.check_writes_enabled=true;
  const pin={head,tag:"v0.10.1",until:new Date(f.now()+300000).toISOString(),workflow_digest:digest("workflow")};config.release=pin;
  state.sessions={old:{role:"verifier",active:true,instance:{pid:100}},fresh:{role:"verifier",active:true,instance:{pid:300},operation:{action:"release-retry",args:[head,pin.tag,pin.until]}}};
  state.release={owner:"old",pin,open:false,closed:true,opened:f.now()-1000,closed_at:f.now(),reporters:[{instance:{pid:200},closed:false}]};
  state.heads={controller:{controller:digest(["controller",raw])},manager:{manager:digest("old raw bytes")}};
  const invoke=()=>service.rpc("verifier","authority",{session:"fresh",args:[{operation:"release",method:"open",args:pin}]});
  if(blocker!=="none"){
    await assert.rejects(invoke(),blocker==="owner"?/OWNER_ALIVE/:/REPORTER_ALIVE/);
    assert.equal(state.release.owner,"old");assert.equal(state.release_history,undefined);
  }else{
    // Retirement passed the actual protected entry. The deliberately unknown
    // next ledger still refuses to create ready; it cannot inherit old ready.
    await assert.rejects(invoke(),/ROLLBACK/);
    assert.equal(state.release_history[0].owner,"old");assert.equal(state.release.owner,"fresh");
    assert.equal(state.release.closed,true);assert.equal(state.release.open,false);
  }
});

test("read-only inspection remains available with dispatch and check writes closed",async()=>{
  const {config,service,calls}=appSetup();config.dispatch_enabled=false;config.check_writes_enabled=false;
  const result=await service.verifyApp();
  assert.equal(result.repository,"quboqin/multica");assert.equal(result.installation_id,654);
  assert.equal(JSON.stringify(result).includes("synthetic-reader"),false);
  const post=calls.find(c=>c.request.method==="POST");
  assert.deepEqual(JSON.parse(post.request.body),{repository_ids:[1349369744],permissions:{metadata:"read"}});
});

// B5 ATOMIC CASES: actual write/fsync/rename/reload, synthetic kernel identities.
for(const point of ["before-write","after-file-fsync","after-rename","after-directory-fsync"])
test("B5 atomic generation restart: "+point,async t=>{
  const x=setup(),directory=mkdtempSync(join(realpathSync(tmpdir()),"release-switch-"));
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const file=join(directory,"holder.json"),raw=JSON.stringify({state:{jobs:{}}});
  const pin={head,tag:"v0.10.1",until:new Date(x.f.now()+300000).toISOString(),workflow_digest:digest("workflow")};
  x.config.release=pin;x.config.check_writes_enabled=true;x.config.directory=directory;
  const action={action:"release-retry",args:[head,pin.tag,pin.until]};
  const seed={sessions:{old:{role:"verifier",active:true,instance:{pid:100}},first:{role:"verifier",active:true,instance:{pid:300},operation:action},second:{role:"verifier",active:true,instance:{pid:400},operation:action}},
    heads:{controller:{controller:digest(["controller",raw])},manager:{manager:digest("uncommitted old raw")}},
    release:{owner:"old",session:digest("old generation"),pin,opened:x.f.now()-1000,open:false,closed:true,ready:false,closed_at:x.f.now(),reporters:[],
      retry:{run_id:601,attempt:7,started_after:x.f.now()-2000},run_id:601,highest_attempt:7,observed_attempt:7}};
  writeFileSync(file,JSON.stringify(seed));
  function make(state,currentPid,fault=false){
    let tripped=false;
    return holder(x.config,{state,now:x.f.now,bytes:path=>x.secrets[path],record:()=>raw,
      execFile:(_file,_args,options)=>JSON.stringify(JSON.parse(options.input).instance.pid!==currentPid),
      save(){
        const cut=fault && !tripped && state.release?.owner==="first";
        const fail=()=>{tripped=true;throw Error("CUT_"+point);};
        if(cut && point==="before-write")fail();
        const fd=openSync(file+".next","w",0o600);try{writeFileSync(fd,JSON.stringify(state));fsyncSync(fd);}finally{closeSync(fd);}
        if(cut && point==="after-file-fsync")fail();
        renameSync(file+".next",file);
        if(cut && point==="after-rename")fail();
        const parent=openSync(directory,"r");try{fsyncSync(parent);}finally{closeSync(parent);}
        if(cut && point==="after-directory-fsync")fail();
      }});
  }
  const current=JSON.parse(readFileSync(file,"utf8")),service=make(current,300,true);
  const request=session=>({session,args:[{operation:"release",method:"open",args:pin}]});
  await assert.rejects(service.rpc("verifier","authority",request("first")),/CUT_/);
  await assert.rejects(service.rpc("verifier","authority",request("first")),/STORAGE_UNCERTAIN/);
  const loaded=JSON.parse(readFileSync(file,"utf8"));
  assert.equal(loaded.release.owner,["before-write","after-file-fsync"].includes(point)?"old":"first");
  assert.deepEqual(loaded.release.pin,pin);assert.equal(typeof loaded.release.session,"string");assert.equal(loaded.release.opened,x.f.now()-(loaded.release.owner==="old"?1000:0));
  assert.equal(loaded.release.highest_attempt,7);assert.equal(loaded.release.retry.run_id,601);assert.equal(loaded.release.retry.attempt,7);
  if(loaded.release.owner==="first"){
    assert.equal(loaded.release.ready,false);assert.equal(loaded.release_history[0].owner,"old");
  }
  const restarted=make(loaded,400);
  await assert.rejects(restarted.rpc("verifier","authority",request("second")),/ROLLBACK/);
  assert.equal(loaded.release.owner,"second");assert.equal(loaded.release.ready,false);assert.equal(loaded.release.open,false);
  assert.equal(loaded.release.retry.attempt,7);assert.equal(loaded.release.run_id,601);
  assert.ok(loaded.release_history.every(r=>r.pin && r.session && Number.isSafeInteger(r.opened)));
  assert.equal(loaded.release_history.filter(r=>r.owner==="old").length,1);
});
// END B5 ATOMIC CASES

test("archived delivery without an inbox entry is repaired before acknowledgement",()=>{
  const {f,state,service}=setup();const original=f.envelope();
  const envelope={delivery:original.delivery,event:original.event,body:original.body,signature:original.signature};
  state.archive={[envelope.delivery]:structuredClone(envelope)};
  const headers={"x-github-event":envelope.event,"x-github-delivery":envelope.delivery,"x-hub-signature-256":envelope.signature};
  assert.equal(service.webhook(headers,Buffer.from(envelope.body,"base64")).accepted,true);
  assert.deepEqual(state.inbox,[envelope]);assert.equal(state.deliveries.length,1);
});

test("read-only route trusts the TLS verifier identity, not requested roles or permissions",async()=>{
  const {config,service,calls,state}=appSetup();config.dispatch_enabled=false;config.check_writes_enabled=false;
  config.certificates={reader:"verifier",writer:"reporter",signer:"operator"};
  const socket=(fingerprint256="reader",authorized=true)=>({authorized,getPeerCertificate:()=>({fingerprint256})});
  const packet={deployment:config.config.deployment};
  for(const [peer,body] of [[socket("reader",false),packet],[socket("unknown"),packet],[socket("writer"),packet],
    [socket("signer"),packet],[socket(),{...packet,role:"verifier"}],[socket(),{...packet,permissions:{checks:"write"}}],
    [socket(),{deployment:digest("other")} ]]){
    await assert.rejects(authenticatedRequest(config,service,"/verify-app",peer,body));
  }
  assert.equal(calls.length,0);
  const result=await authenticatedRequest(config,service,"/verify-app",socket(),packet);
  assert.equal(result.app_id,321);assert.deepEqual(result.token_permissions,{metadata:"read"});assert.equal(state.grants,undefined);
  for(const route of ["/grant","/control"]){
    await assert.rejects(authenticatedRequest(config,service,route,socket(),packet),/ROLE/);
  }
  await assert.rejects(authenticatedRequest(config,service,"/rpc",socket(),{...packet,role:"reporter",operation:"tokens",args:{}}),/ROLE/);
  await assert.rejects(service.rpc("verifier","tokens",{}),/UNPROVISIONED/);
});

for(const dispatch of [false,true])for(const writes of [false,true])test(`Checks token keeps both gates and verifier read separation: ${dispatch}/${writes}`,async()=>{
  const {config,service,state,calls}=appSetup();config.dispatch_enabled=dispatch;config.check_writes_enabled=writes;
  state.sessions={reporter:{role:"reporter",active:true},verifier:{role:"verifier",active:true}};
  const reporter=service.rpc("reporter","tokens",{session:"reporter"});
  if(dispatch&&writes){assert.equal((await reporter).writer,"synthetic-reader");}
  else await assert.rejects(reporter,dispatch?/ROLE/:/UNPROVISIONED/);
  const posted=()=>calls.filter(c=>c.request.method==="POST").map(c=>JSON.parse(c.request.body).permissions);
  assert.equal(posted().some(p=>p.checks==="write"),dispatch&&writes);
  calls.length=0;
  if(dispatch){const result=await service.rpc("verifier","tokens",{session:"verifier"});assert.equal(result.writer,undefined);}
  else await assert.rejects(service.rpc("verifier","tokens",{session:"verifier"}),/UNPROVISIONED/);
  assert.equal(posted().some(p=>p.checks==="write"),false);
});

for(const fault of ["installation","permissions","events","token-permissions","token-repo","actual-repos","expiry"])test("inspection rejects real-source mismatches: "+fault,async()=>{
  const {f,config,service,calls}=appSetup({fetch:async(url,request)=>{
    calls.push({url,request});let value;
    if(url.endsWith("/app"))value={id:321};
    else if(url.endsWith("/app/installations/654"))value={id:fault==="installation"?999:654,app_id:321,account:{login:"quboqin"},repository_selection:"selected",suspended_at:null,
      permissions:{metadata:"read",checks:"write",contents:"read",pull_requests:"read",...(fault==="permissions"?{administration:"write"}:{})},events:fault==="events"?["push"]:["push","pull_request"]};
    else if(url.endsWith("/access_tokens"))value={token:"synthetic-reader",expires_at:new Date(f.now()+(fault==="expiry"?0:3600000)).toISOString(),repository_selection:"selected",
      repositories:[{id:fault==="token-repo"?1:1349369744}],permissions:{metadata:"read",...(fault==="token-permissions"?{checks:"write"}:{})}};
    else value={total_count:fault==="actual-repos"?2:1,repositories:[{id:1349369744,full_name:"quboqin/multica"}]};
    return {ok:true,json:async()=>value};
  }});
  config.dispatch_enabled=false;await assert.rejects(service.verifyApp());
  assert.equal(calls.every(c=>c.request.redirect==="error"),true);
});

function deliveryPacket(f,patch={}) {
  const row=f.envelope("pull_request",patch);
  const envelope={delivery:row.delivery,event:row.event,body:row.body,signature:row.signature};
  const headers={"x-github-event":row.event,"x-github-delivery":row.delivery,"x-hub-signature-256":row.signature};
  return {envelope,headers,raw:Buffer.from(row.body,"base64")};
}

test("receipt commits archive, signed delivery and inbox once; duplicate after consume does not requeue",async()=>{
  const snapshots=[];const {f,state,service}=setup({save:()=>snapshots.push(structuredClone(state))});
  const {envelope,headers,raw}=deliveryPacket(f);
  service.webhook(headers,raw);assert.equal(snapshots.length,1);
  const saved=snapshots[0];assert.deepEqual(saved.archive[envelope.delivery],envelope);assert.deepEqual(saved.inbox,[envelope]);
  assert.equal(saved.deliveries.length,1);assert.equal(saved.accepted[envelope.delivery].sequence,1);
  service.webhook(headers,raw);assert.equal(state.deliveries.length,1);assert.equal(state.inbox.length,1);
  state.sessions={intake:{role:"intake",active:true}};
  assert.deepEqual(await service.rpc("intake","read",{session:"intake"}),envelope);
  service.webhook(headers,raw);assert.equal(state.inbox.length,0);assert.equal(state.deliveries.length,1);
  const conflict=f.envelope("pull_request",{action:"reopened"},envelope.delivery);
  const before=JSON.stringify(state);
  assert.throws(()=>service.webhook({...headers,"x-hub-signature-256":conflict.signature},Buffer.from(conflict.body,"base64")),/REPLAY/);
  assert.equal(JSON.stringify(state),before);
});

test("an accepted marker without its original signed channel record cannot acknowledge",()=>{
  const {f,state,service}=setup();const {envelope,headers,raw}=deliveryPacket(f);
  service.webhook(headers,raw);state.deliveries=[];
  assert.ok(state.accepted[envelope.delivery]);assert.throws(()=>service.webhook(headers,raw),/RECEIPT/);
});

for(const point of ["archive-only","channel-only","queued-no-receipt","before-rename","after-rename"])test("receipt survives interrupted persistence and restart: "+point,t=>{
  const root=mkdtempSync(join(realpathSync(tmpdir()),"custodian-inbox-"));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const {f,config,secrets}=setup();config.directory=root;
  const {envelope,headers,raw}=deliveryPacket(f);const file=join(root,"holder.json");
  const make=(state,save)=>holder(config,{state,now:f.now,bytes:path=>secrets[path],...(save?{save}:{})});
  let state={};writeFileSync(file,JSON.stringify(state));
  if(point==="archive-only")state.archive={[envelope.delivery]:envelope};
  if(point==="channel-only"||point==="queued-no-receipt"){
    make(state).webhook(headers,raw);delete state.accepted;if(point==="channel-only")state.inbox=[];
  }
  if(point.includes("rename")){
    const failed=make(state,()=>{
      // Real local file/fsync/rename; deterministic interruption before or
      // after the atomic holder snapshot replaces its predecessor.
      const fd=openSync(file+".next","wx",0o600);
      try{writeFileSync(fd,JSON.stringify(state));fsyncSync(fd);}finally{closeSync(fd);}
      if(point==="before-rename")throw new Error("INTERRUPTED");
      renameSync(file+".next",file);throw new Error("ACK_LOST");
    });
    assert.throws(()=>failed.webhook(headers,raw),/INTERRUPTED|ACK_LOST/);
    assert.equal(state.accepted,undefined);assert.equal(state.deliveries,undefined);
    const live=make(state,()=>{throw new Error("STILL_UNDURABLE");});
    assert.throws(()=>live.webhook(headers,raw),/STORAGE_UNCERTAIN/); // reload the authoritative file, never old memory
  }else writeFileSync(file,JSON.stringify(state));
  state=JSON.parse(readFileSync(file,"utf8"));
  const restarted=make(state);assert.equal(restarted.webhook(headers,raw).accepted,true);
  assert.deepEqual(state.inbox,[envelope]);assert.equal(state.deliveries.length,1);
  assert.equal(state.accepted[envelope.delivery].fingerprint,digest(envelope));
  const persisted=JSON.parse(readFileSync(file,"utf8"));assert.deepEqual(persisted,state);
  restarted.webhook(headers,raw);assert.equal(state.inbox.length,1);assert.equal(state.deliveries.length,1);
});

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

test("single-run native holder persists per-command use, refuses later targets and disables manual/retry", async () => {
  const { f, state, service, open, config, secrets } = setup({record:()=>JSON.stringify({state:{jobs:{}}})});
  state.heads={controller:{controller:digest(["controller",JSON.stringify({state:{jobs:{}}})])}};
  const nodes = ["N1", "N2", "F"].map(x => digest(x).slice(0, 40));
  const record = { schema: 1, repo_id: repoId, pr: 42, source_ref: "refs/heads/agent/kiki/4e0050b72484",
    base_sha: digest("base").slice(0, 40), executed_sha: head, nodes, tree: "4".repeat(40), input_digest: digest("input"),
    environment_digest: digest("environment"), deployment: config.config.deployment,
    approved_at: utc(f.now() - 1), expires_at: utc(f.now() + 300000) };
  config.manifest.adoption = { executed_sha: head, nodes }; config.config.adoption = { record: config.manifest.adoption };
  config.config.app_id = 4739483; config.config.installation_id = 157022661;
  config.adoption_plan = { record, signature: sign(null, Buffer.from("adoption-plan\n" + JSON.stringify(record)), secrets.control).toString("hex") };
  const session = (await open()).id;
  const token = { tested_sha: head, tree: record.tree, input_digest: record.input_digest, command_id: "install-v1",
    issued_at: utc(f.now()), expires_at: utc(f.now() + 21600000) };
  await assert.rejects(service.rpc("manager", "arm", { session, binding: digest(token), token }), /ADOPTION_SOURCE_INTENT/);
  state.adoption_executions = { "install-v1": digest(token) };
  const first = state.adoption_executions["install-v1"]; state.active = null;
  const again = { ...token, lease_digest: digest("new lease") };
  await assert.rejects(service.rpc("manager", "arm", { session, binding: digest(again), token: again }), /ADOPTION_SOURCE_INTENT/);
  assert.equal(state.adoption_executions["install-v1"], first);
  const target = { ...token, tested_sha: nodes[0] };
  await assert.rejects(service.rpc("manager", "arm", { session, binding: digest(target), token: target }), /APPROVAL/);
  for (const action of ["manual", "retry"]) assert.throws(() => service.control({ action, sha: head, subject: null }), /ADOPTION_SINGLE_EXECUTION/);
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
  assert.equal((await service.verifyApp()).repository,"quboqin/multica");
  const post=calls.find(c=>c.request.method==="POST");
  assert.deepEqual(JSON.parse(post.request.body),{repository_ids:[1349369744],permissions:{metadata:"read"}});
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

// B6 RPC RACE: production authenticatedRequest -> rpc -> releaseOperation.
// HTTP and persistence are real; TLS peer and kernel retirement are owned
// synthetic interfaces, not evidence of Darwin/mTLS or public GitHub access.
async function raceFixture(t, delayed="run"){
  const directory=mkdtempSync(join(realpathSync(tmpdir()),"release-rpc-race-")),file=join(directory,"holder.json");
  const labels=new AsyncLocalStorage(),trace=[],writes=[];let x,server,oldAlive=true,reporterAlive=false,finishFailure=false;
  let releaseRead,signalRead,readReleased=false;
  const waiting=new Promise(resolve=>{releaseRead=()=>{readReleased=true;resolve(undefined);};});
  const readStarted=new Promise(resolve=>{signalRead=resolve;});
  const raw=JSON.stringify({state:{jobs:{}}});
  x=setup({now:Date.now,record:()=>raw,execFile:(_file,_args,options)=>{
    const p=JSON.parse(options.input);trace.push({call:labels.getStore(),pid:p.instance.pid});
    return JSON.stringify(p.instance.pid===100?!oldAlive:p.instance.pid===300?!reporterAlive:false);
  },save(){
    const fd=openSync(file+".next","w",0o600);try{writeFileSync(fd,JSON.stringify(x.state));fsyncSync(fd);}finally{closeSync(fd);}
    renameSync(file+".next",file);
    if(finishFailure && Object.values(x.state.release.calls??{}).some(c=>c.method==="poll" && c.completed))throw Error("FINISH_FSYNC");
    const parent=openSync(directory,"r");try{fsyncSync(parent);}finally{closeSync(parent);}
    writes.push({owner:x.state.release?.owner,highest:x.state.release?.highest_attempt,calls:Object.values(x.state.release?.calls??{}).map(c=>({method:c.method,completed:c.completed}))});
  },fetch:(url,options)=>fetch(String(url).replace("https://api.github.com",`http://127.0.0.1:${server.address().port}/github`),options)});
  x.config.check_writes_enabled=true;x.config.certificates={verifier:"verifier",reporter:"reporter"};
  x.config.app_private_key="app";x.secrets.app=generateKeyPairSync("rsa",{modulusLength:2048}).privateKey.export({format:"pem",type:"pkcs8"});
  const workflow=Buffer.from("fixed release workflow\n"),pin={head,tag:"v0.10.1",until:utc(Date.now()+300000),workflow_digest:digest(workflow)};
  x.config.release=pin;
  const started=Date.now(),frame={owner:"old",session:digest("old"),pin:structuredClone(pin),opened:started-100,open:true,closed:false,ready:true,reporters:[],
    run_id:601,highest_attempt:1,observed_attempt:1};
  x.state.release=frame;
  x.state.sessions={old:{role:"verifier",active:true,instance:{pid:100},operation:{action:"release-session",args:[head,pin.tag,pin.until]}},
    fresh:{role:"verifier",active:true,instance:{pid:200},operation:{action:"release-retry",args:[head,pin.tag,pin.until]}},
    reporter:{role:"reporter",active:true,instance:{pid:300},operation:{action:"release-receipt",args:[digest("receipt")]}}};
  x.state.heads={controller:{controller:digest(["controller",raw])},manager:{manager:digest("unknown ledger")}};
  const run={id:601,run_attempt:delayed==="run"?2:1,event:"push",head_sha:head,head_branch:pin.tag,path:workflowPath,
    repository:{id:repoId},head_repository:{id:repoId},workflow_id:701,status:"in_progress",conclusion:null,
    created_at:utc(started-100),run_started_at:utc(started-50)};
  let checkWrites=0;
  server=createServer(async(req,res)=>{
    try{
      if(req.url==="/rpc"){
        let body="";for await(const b of req)body+=b;
        const packet=JSON.parse(body);
        const value=await labels.run(packet.args.session,()=>authenticatedRequest(x.config,x.service,"/rpc",
          {authorized:true,getPeerCertificate:()=>({fingerprint256:packet.role})},packet));
        res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify({ok:true,value}));return;
      }
      const url=new URL(req.url,"http://fixture"),path=url.pathname.replace("/github","");let value;
      if(path.endsWith("/actions/runs/601") && delayed==="run" || path.endsWith("/actions/runs/601/artifacts") && delayed==="artifact"){
        signalRead();await waiting;
      }
      const local=path.replace("/repos/quboqin/multica","");
      if(path==="/app")value={id:321};
      else if(path==="/app/installations/654")value={id:654,app_id:321,account:{login:"quboqin"},repository_selection:"selected",suspended_at:null,
        permissions:{metadata:"read",checks:"write",contents:"read",pull_requests:"read"},events:["push","pull_request"]};
      else if(path.endsWith("/access_tokens")){
        let body="";for await(const b of req)body+=b;
        value={token:"synthetic-read-only",expires_at:utc(Date.now()+3600000),repository_selection:"selected",repositories:[{id:repoId}],permissions:JSON.parse(body).permissions};
      }else if(path==="/installation/repositories")value={total_count:1,repositories:[{id:repoId,full_name:"quboqin/multica"}]};
      else if(local===`/commits/${head}/check-runs`)value={total_count:0,check_runs:[]};
      else if(local==="/check-runs" || local.startsWith("/check-runs/")){checkWrites++;throw Error("NO_REAL_WRITER");}
      else if(local==="")value={id:repoId,full_name:"quboqin/multica",private:false,default_branch:"qqb_main"};
      else if(local==="/actions/runs/601" || local===`/actions/runs/601/attempts/${run.run_attempt}`)value=run;
      else if(local==="/actions/runs/601/artifacts")value={total_count:1,artifacts:[{id:800,name:challenge(1,"begin").name,expired:false,size_in_bytes:200,
        created_at:utc(started),expires_at:utc(started+86400000),workflow_run:{id:601,repository_id:repoId,head_sha:head}}]};
      else if(local==="/actions/workflows/701")value={path:workflowPath,state:"active"};
      else if(local.startsWith("/contents/"))value={type:"file",encoding:"base64",content:workflow.toString("base64")};
      else if(local.startsWith("/git/ref/"))value={object:{type:"commit",sha:head}};
      else throw Error("UNEXPECTED_FIXTURE_PATH");
      res.writeHead(200,{"content-type":"application/json"});res.end(JSON.stringify(value));
    }catch(error){res.writeHead(403,{"content-type":"application/json"});res.end(JSON.stringify({ok:false,error:error.message}));}
  });
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  t.after(async()=>{releaseRead();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));rmSync(directory,{recursive:true,force:true});});
  async function call(session,method,args={},role="verifier"){
    const response=await fetch(`http://127.0.0.1:${server.address().port}/rpc`,{method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({role,deployment:x.config.config.deployment,operation:"authority",args:{session,args:[{operation:"release",method,args}]}})});
    const result=await response.json();if(!result.ok)throw Error(result.error);return result.value;
  }
  return {x,pin,frame,run,trace,writes,file,call,readStarted,releaseRead,readReleased:()=>readReleased,
    exitOld:()=>{oldAlive=false;},liveReporter:()=>{reporterAlive=true;frame.reporters.push({instance:{pid:300},closed:false});},
    finishFailure:()=>{finishFailure=true;},checkWrites:()=>checkWrites};
}

for(const delayed of ["run","artifact"])
test("B6 protected delayed "+delayed+" RPC drains before retry switches generation",async t=>{
  const s=await raceFixture(t,delayed);let retryReturned=false;
  const old=s.call("old","poll").then(value=>({value}),error=>({error:error.message}));await s.readStarted;s.exitOld();
  const retry=s.call("fresh","open",s.pin).then(value=>{retryReturned=true;return {value};},error=>{retryReturned=true;return {error:error.message};});
  await new Promise(resolve=>setTimeout(resolve,20));
  const before={owner:s.x.state.release.owner,returned:retryReturned};
  s.releaseRead();const [oldResult,retryResult]=await Promise.all([old,retry]);
  const archived=s.x.state.release_history.find(r=>r.owner==="old");
  console.log("PROBE owned-RPC-race "+JSON.stringify({delayed,before,archived_highest:archived?.highest_attempt,
    old_guard_pids:s.trace.filter(r=>r.call==="old").map(r=>r.pid),check_writes:s.checkWrites()}));
  assert.deepEqual(before,{owner:"old",returned:false});
  assert.equal(retryResult.error,"ROLLBACK");assert.ok(oldResult.error);
  assert.equal(archived.highest_attempt,delayed==="run"?2:1);
  assert.ok(Object.values(archived.calls).every(c=>c.completed));assert.ok(archived.call_fence.drained_at);
  assert.equal(s.x.state.release.owner,"fresh");assert.equal(s.x.state.release.retry.attempt,delayed==="run"?2:1);
  assert.equal(s.x.state.release.reporters.length,0);assert.equal(s.checkWrites(),0);
  assert.ok(s.trace.filter(r=>r.call==="old").every(r=>r.pid===100));
  assert.ok(s.writes.some(r=>r.owner==="old" && r.highest===(delayed==="run"?2:1) && r.calls.some(c=>c.completed)));
});

test("B6 sealed old entry refuses further admitted work while original poll is pending",async t=>{
  const s=await raceFixture(t);s.liveReporter();
  const old=s.call("old","poll").catch(error=>error.message);await s.readStarted;s.exitOld();
  const retry=s.call("fresh","open",s.pin).catch(error=>error.message);
  await new Promise(resolve=>setTimeout(resolve,20));
  await assert.rejects(s.call("reporter","record",{id:digest("receipt")},"reporter"),/DRAINING/);
  s.releaseRead();await old;assert.equal(await retry,"RELEASE_REPORTER_ALIVE");
  assert.equal(s.x.state.release.owner,"old");assert.equal(s.checkWrites(),0);
});

test("B6 unresolved call times out under original deadline and freezes until actual completion",async t=>{
  const s=await raceFixture(t);s.frame.pin.until=utc(Date.now()+70);
  const old=s.call("old","poll").catch(error=>error.message);await s.readStarted;s.exitOld();
  await assert.rejects(s.call("fresh","open",s.pin),/CALLS_PENDING/);
  assert.equal(s.x.state.release.owner,"old");assert.equal(s.x.state.release_history,undefined);
  assert.equal(s.frame.call_fence.closed,true);assert.equal(Object.values(s.frame.calls).some(c=>!c.completed),true);
  s.releaseRead();await old;assert.equal(s.checkWrites(),0);
});

test("B6 an unconfirmed completion save cannot release the retry barrier",async t=>{
  const s=await raceFixture(t);const old=s.call("old","poll").catch(error=>error.message);await s.readStarted;s.exitOld();
  const retry=s.call("fresh","open",s.pin).catch(error=>error.message);await new Promise(resolve=>setTimeout(resolve,20));
  s.finishFailure();s.releaseRead();await old;assert.match(await retry,/CALLS_UNKNOWN|STORAGE_UNCERTAIN/);
  assert.equal(s.x.state.release.owner,"old");assert.equal(s.x.state.storage_uncertain,true);assert.equal(s.x.state.release_history,undefined);
});

for(const condition of ["normal","unknown-call","unknown-write"])
test("B6 protected retry after "+condition+" respects return and original-ID evidence",async t=>{
  const s=await raceFixture(t);s.exitOld();
  if(condition==="unknown-call")s.frame.calls={lost:{generation:s.frame.session,role:"verifier",method:"poll",completed:false}};
  if(condition==="unknown-write")s.frame.pending={expected:{owned:"unknown receipt"},proof:{head},create_started:true};
  await assert.rejects(s.call("fresh","open",s.pin),condition==="normal"?/ROLLBACK/:condition==="unknown-call"?/CALLS_UNKNOWN/:/WRITE_UNKNOWN/);
  assert.equal(s.x.state.release.owner,condition==="normal"?"fresh":"old");
  assert.equal(s.checkWrites(),0);
  if(condition==="unknown-write")assert.equal(s.frame.pending.create_started,true);
});
// END B6 RPC RACE

for (const expired of ["plan", "target"])
test("permitted tick persists expiry stop before token IO, including a failed token read: " + expired,async()=>{
  let calls=0, instance;
  instance=setup({fetch:async()=>{calls++;assert.equal(instance.state.adoption.revoked,true);throw new Error("token offline");}});
  const {config,state,f,secrets,service,actual}=instance;
  const nodes=["N1","N2","F"].map(x=>digest(x).slice(0,40));
  config.manifest.adoption={executed_sha:head,nodes};config.config.adoption={record:config.manifest.adoption};
  config.config.app_id=4739483;config.config.installation_id=157022661;
  const record={schema:1,repo_id:repoId,pr:42,source_ref:"refs/heads/agent/kiki/4e0050b72484",base_sha:"1".repeat(40),executed_sha:head,nodes,
    tree:"4".repeat(40),input_digest:digest("input"),environment_digest:digest("environment"),deployment:config.config.deployment,
    approved_at:utc(f.now()-10000),expires_at:utc(f.now()+(expired === "plan" ? -1 : 60000))};
  config.adoption_plan={record,signature:sign(null,Buffer.from("adoption-plan\n"+JSON.stringify(record)),secrets.control).toString("hex")};
  config.app_private_key="app";secrets.app=generateKeyPairSync("rsa",{modulusLength:2048}).privateKey.export({format:"pem",type:"pkcs8"});
  secrets["/Library/MulticaMac/connections/verifier.json"]=Buffer.from(JSON.stringify({enabled:true,role:"verifier",deployment:record.deployment,public:{mirror:"/unused"}}));
  state.adoption={source:{executed_sha:head}, rows: expired === "target" ? { original: { proof: { expires_at:utc(f.now()-1) } } } : {}};
  const nonce=digest("existing tick grant"),seen={...actual,uid:config.roles.controller.uid};
  service.grant({role:"controller",nonce,actual:seen,operation:{action:"tick",args:[]}},"controller");
  assert.equal(state.adoption.revoked,true);assert.equal(state.adoption.stopped_at,utc(f.now()));assert.equal(calls,0);
  const opened=await service.rpc("controller","open",{role:"controller",nonce,deployment:record.deployment});
  await assert.rejects(service.rpc("controller","authority",{session:opened.id,args:[{operation:"adoption",method:"expire",args:{}}]}),/token offline/);
  assert.equal(state.adoption.revoked,true);assert.equal(calls,1);
  assert.throws(()=>service.grant({role:"controller",nonce:digest("unsupported schedule"),actual:seen,operation:{action:"schedule",args:[]}},"controller"),/OPERATION/);
});
