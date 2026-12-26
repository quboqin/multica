// Separate controller process keeps the real HTTPS server event loop free.
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { fixture } from './fixture.mjs';
import { audit } from './controller.mjs';

let input='';for await(const chunk of process.stdin)input+=chunk;
const c=JSON.parse(input),f=fixture(['scripts/install.sh']);
const calls=[];
const rpc=(method,args,role='controller')=>{
  const value=JSON.parse(execFileSync(c.python,['-I','-B','-c',c.pythonMain,c.client,c[role],c.fixtureRoot],{
    encoding:'utf8',timeout:10000,input:JSON.stringify({operation:'gate',args:{session:role==='reporter'?'r':'c',method,args}}),
    env:{PATH:process.env.PATH,LANG:'C',TZ:'UTC'},stdio:['pipe','pipe','pipe'],
  }));calls.push(method);return value;
};
f.gate=Object.fromEntries(['status','candidate','begin','complete','freeze','retryPending'].map(method=>[
  method,(...args)=>rpc(method,args,method==='candidate'?'reporter':'controller'),
]));
const report=f.reporter;let reporterCalls=0,openedBeforeReporter=true;
f.reporter=task=>{
  reporterCalls++;openedBeforeReporter&&=calls.includes('begin');
  assert.ok(f.gate.candidate(task));return report(task);
};
const job=await f.submit();for(let i=0;i<4;i++)await f.step();
const result=await audit(job,f);
process.stdout.write(JSON.stringify({reporterCalls,openedBeforeReporter,audit:result.length}));
