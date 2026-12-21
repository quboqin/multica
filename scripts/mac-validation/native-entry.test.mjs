// Protocol regressions with synthetic kernel/site/holder facts only.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fixture, memoryWitness } from "./fixture.mjs";
import { evidence } from "./native-fixture.mjs";
import { manager, inventoryDigest } from "./manager.mjs";
import { listen, openManager } from "./service.mjs";
import { guardedDriver } from "./provider.mjs";
import { nativeRun, nativeDriver } from "./native.mjs";
import { digest, utc } from "./policy.mjs";

function bind(e, token, now) {
  const binding=digest(token);
  e.token=token;e.binding=binding;
  Object.assign(e.proof,{binding});
  Object.assign(e.inventory,{binding,task_id:token.task_id,generation:token.generation,tested_sha:token.tested_sha,revoked_at:now,verified_at:now});
  for(const read of [e.inventory.primary,e.inventory.secondary])Object.assign(read,{binding,at:now});
  Object.assign(e.reply.receipt,Object.fromEntries(["task_id","generation","tested_sha","input_digest","image_digest","lease_digest"].map(k=>[k,token[k]])),{
    started_at:token.issued_at,finished_at:utc(now),collected_at:utc(now),duration_ms:now-Date.parse(token.issued_at)});
  Object.assign(e.reply,{binding,isolation:e.proof,inventory:e.inventory,revoked_at:now,started_at:token.issued_at,finished_at:utc(now)});
  Object.assign(e.reply.cleanup,{verified_at:utc(now),inventory_digest:inventoryDigest(binding,e.inventory)});
}

test("native receipt: new policy proves exec/wait, refuses old coverage and altered commands",async()=>{
  const e=await evidence();
  nativeRun(e.token,e.proof,e.reply.receipt,e.f.now());
  for(const patch of [{cases:{}},{exec_success:false},{waited:false},{execution_policy:digest("VM")},
    {argv:["bash","-c","true"]},{tools_digest:digest("other")},{approval_digest:""}]){
    assert.throws(()=>nativeRun(e.token,e.proof,{...e.reply.receipt,...patch},e.f.now()));
  }
  const late={...e.reply.receipt,collected_at:utc(e.f.now()+5001)};
  assert.throws(()=>nativeRun(e.token,e.proof,late,e.f.now()+5001));
});

test("native driver: fenced and exact removed resources are required independently",async()=>{
  const e=await evidence();let reply={binding:e.binding,native:e.inventory};
  const primary={identity:e.proof.supervisor,available(){},inventory(){},start(){},observe(){},prepare(){},destroy:()=>reply};
  const secondary={identity:e.proof.observer,list:()=>[],read:()=>e.inventory.secondary};
  const d=nativeDriver(primary,secondary);
  await assert.rejects(d.fenceAndDestroy(e.binding,e.resources));
  reply={...reply,fenced:true,removed:{...e.resources,permit:digest("other")}};
  await assert.rejects(d.fenceAndDestroy(e.binding,e.resources));
  reply.removed=e.resources;await d.fenceAndDestroy(e.binding,e.resources);
});

test("native guarded terminal: a sealed natural wait survives fence, cancellation cannot renew",async()=>{
  const e=await evidence();let cause="WITHDRAWN", renews=0;
  const vm={nativeExecution:true,available(){},inventory(){},clone(){},start(){},fenceAndDestroy(){},
    observe:()=>({binding:e.binding,state:"finished",run:e.reply.receipt})};
  const deadlines={arm(){},renew(){renews++;},valid:()=>false,fence(){},disarm(){},fault:()=>({binding:e.binding,cause,at:e.f.now()})};
  const d=guardedDriver(vm,deadlines,{list:()=>[]},{check:()=>false});
  assert.equal((await d.observe(e.binding)).state,"finished");assert.equal(renews,0);
  cause="CANCELLED";await assert.rejects(d.observe(e.binding),/FENCED/);assert.equal(renews,0);
  cause="WITHDRAWN";e.reply.receipt.collected_at=utc(e.f.now()+1);
  await assert.rejects(d.observe(e.binding),/FENCED/);
});

for(const scenario of ["pass","wrong-binding","cancel","worker-failure"]){
  test("native controller → signed socket → manager normal lifecycle: "+scenario,async(t)=>{
    const f=fixture(["scripts/install.sh"]);const e=await evidence();
    const root=mkdtempSync(realpathSync(tmpdir())+"/native-entry-");const socket=root+"/m.sock";const key=randomBytes(32);
    let starts=0,cloneCalls=0,fault;
    const native={nativeExecution:true,available:async()=>true,inventory:async()=>[],auditInventory:async()=>[],revoked:()=>false,
      arm:async(_binding,token)=>{bind(e,token,f.now());return true;},disarm:async()=>true,
      emergencyStop(){},fault:()=>fault,
      clone:async binding=>{cloneCalls++;return {binding:scenario==="wrong-binding"?digest("wrong"):binding,resources:e.resources,isolation:e.proof};},
      start:async binding=>{starts++;return {binding,observation:{execution:"started",exit_code:null,signal:null}};},
      observe:async binding=>{
        bind(e,e.token,f.now());
        if(scenario==="worker-failure")fault={binding,cause:"WITHDRAWN",at:f.now()};
        return {binding,state:"finished",started_at:e.reply.started_at,finished_at:e.reply.finished_at,
          collected_at:e.reply.receipt.collected_at,run:e.reply.receipt,timed_out:false,evidence_digest:e.reply.receipt.evidence_digest,observation:e.reply.observation};
      },
      fenceAndDestroy:async(binding,resources,stop)=>{
        const at=stop.at;fault={binding,cause:stop.cause==="CANCELLED"?"CANCELLED":"WITHDRAWN",at};
        Object.assign(e.inventory,{revoked_at:at,verified_at:f.now()});
        for(const read of [e.inventory.primary,e.inventory.secondary])read.at=f.now();
        return {binding,removed:resources,fenced:true,native:e.inventory,failure:scenario==="worker-failure"?"SUPERVISOR":undefined};
      }};
    const engine=await openManager({directory:root,witness:memoryWitness(),driver:native,now:f.now,initialize:true,guard(){}});
    const server=await listen({socket,key,image:f.config.image_digest,engine,now:f.now});
    t.after(async()=>{const closed=once(server,"close");server.close();await closed;engine.close();rmSync(root,{recursive:true});});
    const packet=Buffer.from("synthetic input");const files=[{path:"scripts/install.sh",mode:"100644",size:packet.length,oid:"a".repeat(40)}];
    f.git.source=tree=>({tree,files,batch:packet,input_digest:digest([tree,files,digest(packet)])});
    const call=manager(socket,key);const calls=[];
    f.manager=async(message,source)=>{
      calls.push(message.operation);const reply=await call(message,source);
      if(reply.cleanup){f.sources.measures.set(message.task_id,{token:e.token,reply});f.sources.fault=()=>fault;}
      return reply;
    };
    const job=await f.submit();await f.step();const entry=job.history.install[0];
    assert.equal(cloneCalls,1);
    if(scenario==="wrong-binding"){
      assert.equal(starts,0);assert.notEqual(entry.result?.reason,"PASS");
      assert.equal(entry.first_reason,"ISOLATION");return;
    }
    assert.equal(starts,1);assert.equal(entry.isolation.kind,"native-v1");assert.ok(entry.dispatched);
    if(scenario==="cancel"){await f.control("cancel",entry.plan.task_id);}
    await f.step();
    assert.equal(entry.result.reason,scenario==="worker-failure"?"SUPERVISOR":scenario==="pass"?"PASS":"CANCELLED");
    assert.equal(entry.result.execution,"started");assert.ok(entry.result.cleanup_digest);
    assert.equal(engine.state.active,null);assert.equal(starts,1);
    assert.deepEqual(calls.slice(0,2),["prepare","execute"]);
    assert.ok(calls.includes(scenario==="cancel"?"destroy":"poll"));
  });
}

test("native manager retains an authenticated stop 10ms before discovery",async(t)=>{
  const e=await evidence();const at=e.f.now();e.f.advance(10);const discovered=e.f.now();
  let sealed;
  const driver={available:async()=>true,inventory:async()=>[],auditInventory:async()=>[],revoked:()=>false,arm:async()=>true,disarm:async()=>true,
    emergencyStop(){},fault:()=>sealed,
    clone:async binding=>({binding,resources:e.resources,isolation:e.proof}),start(){},observe(){},
    fenceAndDestroy:async(binding,resources,stop)=>{sealed={binding,cause:"CANCELLED",at:stop.at};e.inventory.revoked_at=at;e.inventory.verified_at=discovered;
      for(const read of [e.inventory.primary,e.inventory.secondary])read.at=discovered;
      return {binding,removed:resources,fenced:true,native:e.inventory};}};
  const root=mkdtempSync(realpathSync(tmpdir())+"/native-early-");
  const engine=await openManager({directory:root,witness:memoryWitness(),driver,now:e.f.now,initialize:true,guard(){}});
  t.after(()=>{engine.close();rmSync(root,{recursive:true});});const request=operation=>({operation,token:e.token,binding:e.binding,nonce:digest(Math.random())});
  await engine.handle(request("prepare"));
  const reply=await engine.handle({...request("destroy"),stop:{binding:e.binding,cause:"CANCELLED",at}});
  assert.equal(reply.revoked_at,at);assert.equal(reply.first_reason,"CANCELLED");assert.equal(reply.inventory.revoked_at,at);
});
