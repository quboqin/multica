// Real loopback mTLS + original Python CLI. No App, production keys or Darwin.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createServer, request as httpsRequest } from 'node:https';
import { generateKeyPairSync, X509Certificate } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { fixture } from './fixture.mjs';
import { drain } from './controller.mjs';
import { digest, utc } from './policy.mjs';

const fixtureRoot=resolve(process.env.MULTICA_TEST_TLS_DIRECTORY??'tls-fixture');
const python=process.env.MULTICA_TEST_PYTHON??'python3';
const client=fileURLToPath(new URL('./native-client.py',import.meta.url));
// Only filesystem ownership metadata is synthetic: these disposable certs
// live under a nonroot test UID. TLS, peer certificates, HTTP, JSON and the
// Python program (including strict value lookup) execute without substitutes.
const pythonMain=String.raw`
import os,runpy,sys
from pathlib import Path
from unittest.mock import patch
script,config,root=sys.argv[1:]
root=Path(root)
original=Path.lstat
def owned(path,*args,**kwargs):
    st=original(path,*args,**kwargs)
    if path==root or root in path.parents or path in root.parents:
        row=list(st);row[0]&=~0o022;row[4]=0
        return os.stat_result(row)
    return st
sys.argv=[script,config]
with patch.object(Path,'lstat',owned):
    runpy.run_path(script,run_name='__main__')
`;

async function setup(t) {
  assert.ok(fs.existsSync(join(fixtureRoot,'ca.pem')),'provide disposable test CA/server/controller/reporter certificates');
  const lstat=fs.lstatSync;
  t.mock.method(fs,'lstatSync',path=>{
    const st=lstat(path);const actual=resolve(String(path));
    if(actual===fixtureRoot || actual.startsWith(fixtureRoot+'/') || fixtureRoot.startsWith(actual.endsWith('/')?actual:actual+'/'))
      return Object.assign(Object.create(Object.getPrototypeOf(st)),st,{uid:0,mode:st.mode&~0o022});
    return st;
  });
  syncBuiltinESMExports();
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  const {holder,intakeServer}=await import('./native-custodian.mjs');
  const f=fixture();const state={sessions:{c:{role:'controller',active:true},r:{role:'reporter',active:true}}};
  const private_keys={},secrets={webhook:f.keys.webhook};
  for(const name of ['control','channel','witness','deployment']){
    private_keys[name]=name;secrets[name]=generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'pem'});
  }
  const config={state:'provisioned',dispatch_enabled:true,check_writes_enabled:false,config:f.config,approved_sha:'a'.repeat(40),
    directory:fixtureRoot,roles:{controller:{uid:process.getuid()},reporter:{uid:process.getuid()}},private_keys,webhook_secret:'webhook',
    tls:{key:join(fixtureRoot,'server.key'),cert:join(fixtureRoot,'server.pem'),ca:join(fixtureRoot,'ca.pem')},
    certificates:Object.fromEntries(['controller','reporter'].map(role=>[new X509Certificate(fs.readFileSync(join(fixtureRoot,role+'.pem'))).fingerprint256,role]))};
  let saveFails=false;const snapshots=[];
  const service=holder(config,{state,now:f.now,bytes:p=>secrets[p],save(){if(saveFails)throw new Error('DISK');snapshots.push(structuredClone(state));}});
  const server=intakeServer(config,service),responses=[];
  server.on('request',(_req,res)=>{
    const end=res.end;
    res.end=function(chunk,...rest){responses.push({status:this.statusCode,body:String(chunk)});return end.call(this,chunk,...rest);};
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{server.closeAllConnections();await new Promise((resolve,reject)=>server.close(error=>error?reject(error):resolve()));});
  const url='https://127.0.0.1:'+server.address().port+'/rpc';
  const key=digest('same candidate'),task=digest('same task');
  const packet=(operation,args={},role='controller')=>({operation,args,role,deployment:f.config.deployment});
  function configuration(role='controller',address=url) {
    const path=join(fixtureRoot,role+'-client.json');
    fs.writeFileSync(path,JSON.stringify({kind:'custodian',uid:process.getuid(),gid:process.getgid(),role,deployment:f.config.deployment,
      url:address,ca:join(fixtureRoot,'ca.pem'),cert:join(fixtureRoot,role+'.pem'),private_key:join(fixtureRoot,role+'.key')}));
    return path;
  }
  async function call(operation,args={},role='controller',address=url) {
    const path=configuration(role,address);
    const child=spawn(python,['-I','-B','-c',pythonMain,client,path,fixtureRoot],{stdio:['pipe','pipe','pipe'],env:{PATH:process.env.PATH,LANG:'C',TZ:'UTC'}});
    let stdout='',stderr='';child.stdout.on('data',c=>stdout+=c);child.stderr.on('data',c=>stderr+=c);
    child.stdin.end(JSON.stringify({operation,args}));
    const timer=setTimeout(()=>child.kill('SIGKILL'),10000);
    const [exit,signal]=await once(child,'close');clearTimeout(timer);
    return {exit,signal,stdout,stderr};
  }
  async function rpc(operation,args={},role='controller') {
    const r=await call(operation,args,role);
    if(responses.at(-1)?.status===200){
      const body=JSON.parse(responses.at(-1).body);assert.equal(Object.hasOwn(body,'value'),true,'MISSING_SUCCESS_VALUE');
    }
    assert.equal(r.exit,0,r.stderr);assert.equal(r.signal,null);
    return JSON.parse(r.stdout);
  }
  async function wire(body,role='controller',address=url) {
    return new Promise((resolve,reject)=>{
      const req=httpsRequest(address,{method:'POST',ca:fs.readFileSync(config.tls.ca),cert:fs.readFileSync(join(fixtureRoot,role+'.pem')),
        key:fs.readFileSync(join(fixtureRoot,role+'.key')),headers:{'Content-Type':'application/json'}},res=>{
        let raw='';res.on('data',c=>raw+=c);res.on('end',()=>resolve({status:res.statusCode,raw}));
      });req.on('error',reject);req.end(typeof body==='string'?body:JSON.stringify(body));
    });
  }
  return {f,state,config,service,server,rpc,call,wire,packet,key,task,snapshots,responses,configuration,failSave:()=>{saveFails=true;}};
}

test('HTTPS null success: original Python decoder settles first and same-outcome replay, clearing controller pending',async t=>{
  const x=await setup(t);
  const receipt=x.service.control({action:'approve',sha:x.config.approved_sha,subject:x.key});
  const signed=x.state.deliveries[0];
  const outcome={...signed,rejected:null,decided_at:utc(x.f.now())};
  x.f.state.outcomes[receipt.delivery]=outcome;
  const services={...x.f,settle:async value=>{
    assert.equal(await x.rpc('settle',{session:'c',args:[value]}),null);
  }};
  await drain(x.f.state,()=>{},services,0);
  assert.equal(x.state.approvals[receipt.delivery].status,'effective');assert.deepEqual(x.f.state.outcomes,{});
  x.f.state.outcomes[receipt.delivery]=outcome;
  await drain(x.f.state,()=>{},services,0);assert.deepEqual(x.f.state.outcomes,{});
  const duplicate=await x.wire(x.packet('settle',{session:'c',args:[outcome]}));
  assert.equal(duplicate.status,200);assert.deepEqual(JSON.parse(duplicate.raw),{ok:true,value:null});
  const cancel=x.service.control({action:'cancel',sha:x.config.approved_sha,subject:x.task});
  const cancelled={...x.state.deliveries[1],rejected:null,decided_at:utc(x.f.now())};
  x.f.state.outcomes[cancel.delivery]=cancelled;
  await drain(x.f.state,()=>{},services,0);
  assert.equal(x.state.approvals[cancel.delivery].status,'effective');assert.deepEqual(x.f.state.outcomes,{});
});

test('HTTPS freeze succeeds twice and keeps its independent conflict latch',async t=>{
  const x=await setup(t);
  await x.rpc('gate',{session:'c',method:'begin',args:[x.key,x.task,0]});
  const args={session:'r',method:'freeze',args:[x.key,x.task]};
  assert.equal(await x.rpc('gate',args,'reporter'),null);
  assert.equal(await x.rpc('gate',args,'reporter'),null);
  assert.equal((await x.rpc('gate',{session:'c',method:'status',args:[x.key]})).conflict,true);
  assert.equal((await x.call('gate',{session:'c',method:'complete',args:[x.key,x.task]})).exit,1);
});

test('actual tick/reconcile crosses Python HTTPS gate calls before invoking the synthetic reporter',async t=>{
  const x=await setup(t);
  const child=spawn(process.execPath,[fileURLToPath(new URL('./native-https-controller.fixture.mjs',import.meta.url))],{
    stdio:['pipe','pipe','pipe'],env:{PATH:process.env.PATH,LANG:'C',TZ:'UTC'},
  });
  let stdout='',stderr='';child.stdout.on('data',c=>stdout+=c);child.stderr.on('data',c=>stderr+=c);
  child.stdin.end(JSON.stringify({client,pythonMain,python,fixtureRoot,controller:x.configuration('controller'),reporter:x.configuration('reporter')}));
  const timer=setTimeout(()=>child.kill('SIGKILL'),25000);const [exit,signal]=await once(child,'close');clearTimeout(timer);
  assert.equal(exit,0,stderr);assert.equal(signal,null);
  const result=JSON.parse(stdout);assert.ok(result.reporterCalls>0);assert.equal(result.audit,2);
  assert.ok(result.openedBeforeReporter);assert.ok(x.responses.some(r=>r.status===200 && JSON.parse(r.body).value===null));
});

test('HTTPS gate success: same task opens and reaches reporter admission, close confirms; valid values survive',async t=>{
  const x=await setup(t),args={session:'c',method:'begin',args:[x.key,x.task,0]};
  assert.equal(await x.rpc('gate',args),null);assert.equal(await x.rpc('gate',args),null);
  assert.equal(await x.rpc('gate',{session:'r',method:'candidate',args:[x.task]},'reporter'),x.key);
  const status=await x.rpc('gate',{session:'c',method:'status',args:[x.key]});assert.equal(status.task,x.task);
  assert.equal(await x.rpc('highWater',{session:'c',args:[]}),0);
  assert.equal(await x.rpc('valid',{session:'c'}),true);
  const retry='test-owned-retry',identity=digest('retry identity');
  x.state.gate.retries={[digest(retry)]:{identity,pending:false}};
  assert.equal(await x.rpc('gate',{session:'c',method:'retryPending',args:[retry,identity]}),false);
  assert.equal(await x.rpc('gate',{session:'c',method:'complete',args:[x.key,x.task]}),null);
  assert.equal(await x.rpc('gate',{session:'c',method:'status',args:[x.key]}),null);
});

test('HTTPS rejects wrong role, identity mismatch, malformed requests and refused operations without success',async t=>{
  const x=await setup(t);
  for(const [body,role] of [
    [x.packet('settle',{session:'r',args:[]},'reporter'),'reporter'],
    [x.packet('gate',{session:'c',method:'begin',args:[x.key,x.task,0]}),'reporter'],
    [x.packet('gate',{session:'c',method:'complete',args:[x.key,x.task]}),'controller'],
    ['{malformed','controller'],
  ]){
    const r=await x.wire(body,role);assert.equal(r.status,403);assert.deepEqual(JSON.parse(r.raw),{ok:false});
  }
  const denied=await x.call('settle',{session:'r',args:[]},'reporter');assert.equal(denied.exit,1);assert.equal(denied.stdout,'');
  assert.equal(x.snapshots.length,0);
});

test('HTTPS persistence failure remains denied and storage-uncertain prevents later successful writes',async t=>{
  const x=await setup(t);x.failSave();
  const args={session:'c',method:'begin',args:[x.key,x.task,0]};
  const r=await x.wire(x.packet('gate',args));assert.equal(r.status,403);assert.deepEqual(JSON.parse(r.raw),{ok:false});
  assert.equal(x.state.storage_uncertain,true);assert.equal((await x.call('gate',args)).exit,1);assert.equal(x.snapshots.length,0);
});

test('original Python decoder still refuses missing value, error and malformed envelopes over real TLS',async t=>{
  const x=await setup(t);let body='{"ok":true}';
  // Deliberately broken peers exercise the unchanged client. The production
  // server is used above; this peer is solely a negative protocol fixture.
  const bad=createServer({key:fs.readFileSync(x.config.tls.key),cert:fs.readFileSync(x.config.tls.cert),ca:fs.readFileSync(x.config.tls.ca),requestCert:true,rejectUnauthorized:true},(req,res)=>{
    req.resume();req.on('end',()=>res.writeHead(200,{'Content-Type':'application/json'}).end(body));
  });bad.listen(0,'127.0.0.1');await once(bad,'listening');
  try{
    const url='https://127.0.0.1:'+bad.address().port+'/rpc';
    for(const value of ['{"ok":true}','{"ok":false,"value":null}','{malformed','[]']){
      body=value;const r=await x.call('highWater',{session:'c',args:[]},'controller',url);
      assert.equal(r.exit,1);assert.equal(r.stdout,'');assert.match(r.stderr,/NATIVE_RPC_DENIED/);
    }
  }finally{bad.closeAllConnections();await new Promise(resolve=>bad.close(resolve));}
});
