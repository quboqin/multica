// Synthetic kernel/custody facts; real protocol modules and local journals.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {evidence} from './native-fixture.mjs';
import {memoryWitness} from './fixture.mjs';
import {digest,policy} from './policy.mjs';
import {executionEndpoints,managerEndpoints} from './native-connect.mjs';
import {guardedDriver} from './provider.mjs';
import {openManager} from './service.mjs';
import {terminalResult} from './manager.mjs';
import {holder} from './native-custodian.mjs';

function raw(e){
 const sorted=v=>Buffer.from(JSON.stringify(Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b)))));
 const read={clear:true,inventory_digest:digest([])};
 const observer={...read,binding:e.binding,at:e.f.now(),role:'observer'};
 const processes={schema:1,kind:'native-processes',binding:e.binding,generation:e.token.generation,tested_sha:e.token.tested_sha,
  policy_digest:policy,identity_digest:e.proof.identity_digest,primary:read,supervisor_digest:digest(sorted(read)),observer_digest:digest(sorted(observer)),
  started_at:e.f.now(),verified_at:e.f.now(),stop:{binding:e.binding,cause:'WITHDRAWN',at:e.f.now(),monotonic_at:100},
  exit_code:null,signal:null,processes_clear:true,writes_removed:true,permit_removed:true};
 const retirement={binding:e.binding,supervisor:e.proof.supervisor,observer:e.proof.observer,verified_at:e.f.now(),
  service_removed:true,next_clean:true,driver:[],independent:[],revoked_at:e.f.now(),cause:'WITHDRAWN'};
 return {observer,processes,retirement};
}

function custody(e,{prepareFails=false,unknown=false}={}){
 const state={sessions:{session:{role:'manager',active:true}}};let prepares=0,recovers=0;
 const approved={tested_sha:e.token.tested_sha,tree:e.token.tree,base_sha:'1'.repeat(40),command_id:e.token.command_id,input_digest:e.token.input_digest,policy_digest:policy};
 const material={token:e.token,isolation:e.proof,resources:e.resources,approved,primary:'/primary',observer:'/observer',control:'/control'};
 const config={state:'provisioned',dispatch_enabled:true,directory:'/synthetic',config:e.f.config,roles:{manager:{uid:61298}},
  manifest:{native:{files:Object.fromEntries(['helper','supervisor','client'].map(n=>['/Library/MulticaMac/native-'+n+'.py',digest(n)]))}},
  approved_sha:e.token.tested_sha,templates:{[e.token.command_id]:'/approved'},prepare:'/prepare',native_client:'/client'};
 const receipt=raw(e);
 const service=holder(config,{state,now:e.f.now,save(){},bytes:()=>Buffer.from(JSON.stringify({candidate:approved})),execFile:(_file,args,options)=>{
  if(args[2]==='/prepare'){prepares++;if(prepareFails)throw new Error('PREPARE_REFUSED');return JSON.stringify(material);}
  if(args.includes('--recover')){recovers++;if(unknown)throw new Error('CONTROL_INSTANCES_UNKNOWN');return JSON.stringify({...receipt,material,binding:e.binding});}
  const packet=JSON.parse(options.input);return JSON.stringify(packet.operation==='retirement'?receipt.retirement:packet.operation==='fault'?null:true);
 }});
 const invoke=async(operation,args={})=>service.rpc('manager',operation,{session:'session',...args});
 return {state,service,invoke,material,receipt,counts:()=>({prepares,recovers})};
}

for(const scenario of ['prepared-refusal','reserved-refusal','unknown-preparation']){
 test('native preparation converges only its known scope: '+scenario,async(t)=>{
  const e=await evidence();let root=mkdtempSync(realpathSync(tmpdir())+'/native-failure-');
  let fault;let retired=false;let destroys=0;
  const primary=(op,args)=>{
   if(op==='inventory')return retired?[]:[e.resources];
   if(op==='fault')return fault??null;
   if(op==='destroy'){destroys++;fault={binding:e.binding,cause:'WITHDRAWN',at:args.stop.at};return raw(e);}
   if(op==='retire'){retired=true;return true;}
   throw new Error(op);
  };
  const independent=op=>op==='inventory'?(retired?[]:[e.resources]):op==='observer'?raw(e).observer:{binding:e.binding,tasks:0,unknown:0,baseline_unchanged:true};
  let allocated=false;
  const invoke=(op)=>{
   if(op==='arm'){allocated=true;return true;}
   if(op==='available')return !allocated;
   if(op==='inventory')return [];
   if(op==='prepare'){
    if(scenario!=='prepared-refusal')throw new Error('ISOLATION');
    return {token:e.token,isolation:e.proof,resources:e.resources};
   }
   if(op==='abort'){
    if(scenario==='unknown-preparation')throw new Error('UNKNOWN_PREPARATION');
    allocated=false;return {binding:e.binding,never_claimed:true};
   }
   if(op==='fault')return fault??null;
   if(op==='leaseValid'||op==='renew')return !fault;
   if(op==='fence'){fault??={binding:e.binding,cause:'WITHDRAWN',at:e.f.now()};return fault;}
   if(op==='disarm'){allocated=false;return true;}
   if(op==='withdrawn')return false;
   throw new Error(op);
  };
  const ports=managerEndpoints(invoke,()=>executionEndpoints({token:e.token,isolation:e.proof,resources:e.resources,primary,independent,
   approved:{tested_sha:e.token.tested_sha,tree:e.token.tree,base_sha:'1'.repeat(40),command_id:e.token.command_id,input_digest:e.token.input_digest},
   git:{commit(){throw new Error('OBJECTS');}},retirement:()=>raw(e).retirement,now:e.f.now}));
  const driver=guardedDriver(ports.driver,ports.deadlines,ports.inventoryReader,ports.withdrawals);
  const engine=await openManager({directory:root,witness:memoryWitness(),driver,now:e.f.now,initialize:true,guard(){}});
  t.after(()=>{engine.close();rmSync(root,{recursive:true});});
  await assert.rejects(engine.handle({operation:'prepare',nonce:digest(Math.random()),token:e.token,binding:e.binding}));
  if(scenario==='unknown-preparation'){
   assert.equal(engine.state.active,e.token.task_id);assert.equal(engine.state.quarantine,true);assert.equal(allocated,true);assert.equal(destroys,0);return;
  }
  assert.equal(engine.state.active,null);assert.equal(engine.state.quarantine,false);assert.equal(allocated,false);
  assert.equal(engine.state.tasks[e.token.task_id].reason,'ISOLATION');assert.equal(destroys,scenario==='prepared-refusal'?1:0);
 });
}

test('custody abort releases only reserved generation, unknown preparation stays frozen',async()=>{
 const e=await evidence();const c=custody(e,{prepareFails:true,unknown:true});
 const arm=()=>c.invoke('arm',{binding:e.binding,token:e.token});
 const stop={binding:e.binding,cause:'ISOLATION',at:e.f.now()};
 await arm();
 await assert.rejects(c.invoke('abort',{binding:digest('old'),token:e.token,stop}),/LEASE/);
 const value=await c.invoke('abort',{binding:e.binding,token:e.token,stop});
 assert.equal(value.never_claimed,true);assert.equal(c.state.active,null);assert.deepEqual(c.counts(),{prepares:0,recovers:0});
 await assert.rejects(arm(),/CLAIM/);
 const ambiguous=custody(e,{prepareFails:true,unknown:true});
 await ambiguous.invoke('arm',{binding:e.binding,token:e.token});await assert.rejects(ambiguous.invoke('prepare',{binding:e.binding}),/PREPARE_REFUSED/);
 await assert.rejects(ambiguous.invoke('abort',{binding:e.binding,token:e.token,stop}),/CONTROL_INSTANCES_UNKNOWN/);
 assert.equal(ambiguous.state.active.phase,'preparing');assert.equal(ambiguous.state.active.fault.at,stop.at);
});

test('custody independent recovery is same-token maintenance and preserves original stop',async()=>{
 const e=await evidence();const c=custody(e);
 await c.invoke('arm',{binding:e.binding,token:e.token});await c.invoke('prepare',{binding:e.binding});
 const stop={binding:e.binding,cause:'CANCELLED',at:e.f.now()};
 await assert.rejects(c.invoke('recover',{binding:e.binding,token:{...e.token,generation:2},stop}),/LEASE/);
 await c.invoke('alert',{});
 const value=await c.invoke('recover',{binding:e.binding,token:e.token,stop});
 assert.equal(value.binding,e.binding);assert.equal(c.state.active.fault.at,stop.at);
 await assert.rejects(c.invoke('prepare',{binding:e.binding}),/SESSION/);
 assert.equal(c.counts().recovers,1);
});

test('dead primary uses custody takeover and validates its independent reclamation',async()=>{
 const e=await evidence();const r=raw(e);let calls=0;
 const p=executionEndpoints({token:e.token,isolation:e.proof,resources:e.resources,approved:{},git:{},
  primary(){throw new Error('PRIMARY_GONE');},independent(){throw new Error('SOCKET_GONE');},
  recover:()=>{calls++;return r;},retirement:()=>r.retirement,now:e.f.now});
 const result=await p.driver.fenceAndDestroy(e.binding,e.resources,{binding:e.binding,cause:'WITHDRAWN',at:e.f.now()});
 assert.equal(result.fenced,true);assert.equal(result.native.service_removed,true);assert.equal(calls,1);
 assert.equal(result.native.revoked_at,e.f.now());
});

for(const scenario of ['post-seal','cancelled','cleanup-failed'])test('a recovered worker failure keeps sealed stop and terminal semantics: '+scenario,async(t)=>{
 const e=await evidence();const root=mkdtempSync(realpathSync(tmpdir())+'/native-worker-');let stop;
 const driver={available:async()=>true,inventory:async()=>[],auditInventory:async()=>[],revoked:()=>false,arm:async()=>true,disarm:async()=>true,
  fault:()=>stop,emergencyStop(){},clone:async()=>({binding:e.binding,resources:e.resources,isolation:e.proof}),
  start:async()=>({binding:e.binding,observation:{execution:'started',exit_code:null,signal:null}}),
  observe:async()=>{stop={binding:e.binding,cause:scenario==='cancelled'?'CANCELLED':'WITHDRAWN',at:e.f.now()};return {binding:e.binding,state:'finished',started_at:e.reply.receipt.started_at,finished_at:e.reply.receipt.finished_at,
   collected_at:e.reply.receipt.collected_at,timed_out:false,run:e.reply.receipt,observation:e.reply.observation};},
  fenceAndDestroy:async()=>{if(scenario==='cleanup-failed')throw new Error('RECOVERY_FROZEN');return {binding:e.binding,removed:e.resources,fenced:true,native:e.inventory,failure:'SUPERVISOR'};}};
 const engine=await openManager({directory:root,witness:memoryWitness(),driver,now:e.f.now,initialize:true,guard(){}});
 t.after(()=>{engine.close();rmSync(root,{recursive:true});});
 const call=operation=>engine.handle({operation,token:e.token,binding:e.binding,nonce:digest(Math.random()),source:operation==='execute'?{}:undefined});
 await call('prepare');await call('execute');
 if(scenario==='cleanup-failed'){
  assert.equal((await call('poll')).state,'quarantined');assert.equal(engine.state.active,e.token.task_id);assert.equal(engine.state.quarantine,true);return;
 }
 const reply=await call('poll');
 assert.equal(engine.state.active,null);assert.equal(reply.first_reason,scenario==='cancelled'?'CANCELLED':'SUPERVISOR');assert.equal(reply.receipt.reason,'PASS');
 assert.equal(reply.revoked_at,stop.at);assert.equal(stop.cause,scenario==='cancelled'?'CANCELLED':'WITHDRAWN');
 assert.equal(reply.fault,'SUPERVISOR');assert.ok(reply.cleanup.no_residue);
 if(scenario==='post-seal'){
  assert.throws(()=>terminalResult(e.plan,e.token,{...reply,fault:'WITHDRAWN'},e.f.now()),/REASON/);
  assert.throws(()=>terminalResult(e.plan,e.token,{...reply,first_reason:'PASS'},e.f.now()),/REASON/);
 }
});

for(const failed of ['first','second','save'])test('custody retains active reservation when completion fails: '+failed,async()=>{
 const e=await evidence();const c=custody(e);await c.invoke('arm',{binding:e.binding,token:e.token});await c.invoke('prepare',{binding:e.binding});
 const original=c.state.active;
 // Existing root-read production path is exercised with a failed second read.
 let reads=0;
 const service=holder({state:'provisioned',dispatch_enabled:true,directory:'/synthetic',config:e.f.config,
  roles:{manager:{uid:61298}},native_client:'/client'}, {state:c.state,now:e.f.now,save(){if(failed==='save')throw new Error('SAVE_FAILED');},execFile:()=>{
   if(++reads===(failed==='first'?1:failed==='second'?2:0))throw new Error('RECOVERY_FROZEN');return JSON.stringify(c.receipt.retirement);
  }});
 await assert.rejects(service.rpc('manager','disarm',{session:'session',binding:e.binding}),failed==='save'?/SAVE_FAILED/:/RECOVERY_FROZEN/);
 assert.equal(c.state.active,original);assert.equal(c.state.retired?.[e.binding],undefined);assert.equal(reads,failed==='first'?1:2);
});
