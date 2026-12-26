// External GitHub, OS identities and physical measurements are synthetic.
// Controller, holder, reporter and consumer functions below are production code.
import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign as edSign } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "./adoption.fixture.mjs";
import { holder } from "./native-custodian.mjs";
import { enqueue } from "./controller.mjs";
import { initial, validate } from "./store.mjs";
import { fixture as legacyFixture } from "./fixture.mjs";
import { receive } from "./intake.mjs";
import { adoptionAuthority, adoptionFrontier, publishAdoption, sourceBinding, verifyMergedFinal } from "./adoption.mjs";
import { branch, digest, repo, repoId, scopes, utc } from "./policy.mjs";
import { ciChallenge } from "../adoption-ci.mjs";

async function wired(t) {
  const s = fixture(t), secrets = {}, pairs = {}, state = { sessions: {}, heads: {}, approvals: {} }, records = {};
  for (const name of ["deployment", "control", "channel", "witness"]) {
    pairs[name] = generateKeyPairSync("ed25519"); secrets[name] = pairs[name].privateKey.export({format:"pem",type:"pkcs8"});
  }
  secrets.webhook = Buffer.alloc(32, 7);
  secrets.app = generateKeyPairSync("rsa", {modulusLength:2048}).privateKey.export({format:"pem",type:"pkcs8"});
  const keys = {webhook: secrets.webhook, ...Object.fromEntries(Object.entries(pairs).map(([k,v]) => [k,v.publicKey]))};
  const seal = (domain, record) => ({record, signature:edSign(null, Buffer.from(domain+"\n"+JSON.stringify(record)),pairs.control.privateKey).toString("hex")});
  const config = {state:"provisioned",dispatch_enabled:true,directory:"/synthetic-holder",config:s.io.config,
    manifest:{adoption:{executed_sha:s.c,nodes:s.plan.nodes}}, roles:Object.fromEntries(["controller","manager","reporter","verifier"].map((r,i)=>[r,{uid:61298+i,directory:"/synthetic/"+r}])),
    private_keys:Object.fromEntries(Object.keys(pairs).map(k=>[k,k])),webhook_secret:"webhook",app_private_key:"app",approved_sha:s.c,
    adoption_plan:seal("adoption-plan",s.plan),templates:{},adoption_targets:{}};
  config.config.adoption={record:config.manifest.adoption};
  config.config.pr42={repo_id:repoId,pr:42,source_repo_id:repoId,source_ref:s.plan.source_ref,ref:branch,head_sha:s.c,base_sha:s.base};
  secrets["/Library/MulticaMac/connections/verifier.json"]=Buffer.from(JSON.stringify({enabled:true,role:"verifier",deployment:s.plan.deployment,public:{mirror:s.directory}}));
  const delivery="12345678-1234-1234-1234-123456789abc";
  const control=seal("control",{schema:3,deployment:s.plan.deployment,request_id:delivery,action:"pr42",ref:branch,sha:s.c,
    target_sha:"",expires_at:utc(s.now()+60000),subject:null,repo_id:repoId,pr:42,source_repo_id:repoId,source_ref:s.plan.source_ref,base_sha:s.base});
  const envelope={delivery,event:"control",body:Buffer.from(JSON.stringify(control.record)).toString("base64"),signature:control.signature};
  state.archive={[delivery]:envelope};
  const request=receive(envelope,config.config,keys,s.now()), ledger={jobs:{},cursor:s.base};
  const services={...s.io,config:config.config,keys,authority:async()=>{throw new Error("unexpected authority");}};
  await enqueue(ledger,request,services,delivery);
  const job=Object.values(ledger.jobs)[0];job.approved=true;
  const commit=(role,value)=>{records[role]=JSON.stringify({state:value});state.heads[role]={[role]:digest([role,records[role]])};};
  commit("controller",ledger);
  let service;
  const transport=async(url,options={})=>{
    const path=String(url).replace("https://api.github.com", "");let value;
    if(path==="/app")value={id:4739483};
    else if(path==="/app/installations/157022661")value={id:157022661,app_id:4739483,account:{login:"quboqin"},repository_selection:"selected",suspended_at:null,
      permissions:{metadata:"read",contents:"read",pull_requests:"read",checks:"write"},events:["push","pull_request"]};
    else if(path.endsWith("/access_tokens"))value={token:"synthetic-reader",expires_at:utc(s.now()+3600000),repository_selection:"selected",repositories:[{id:repoId}],permissions:JSON.parse(options.body).permissions};
    else if(path.startsWith("/installation/repositories"))value={total_count:1,repositories:[{id:repoId,full_name:repo}]};
    else value=await s.api.get(path.split("/repos/"+repo)[1]);
    return {ok:true,json:async()=>structuredClone(value)};
  };
  service=holder(config,{state,save(){},now:s.now,bytes:p=>secrets[p],record:r=>records[r],fetch:transport});
  for(const role of ["controller","manager","verifier","reporter"])state.sessions[role]={role,active:true};
  const call=(role,method,args)=>service.rpc(role,"authority",{session:role,args:[{operation:"adoption",method,args}]});
  let original;
  async function seed() {
    // Original physical C is the external fixture boundary, never an actual Mac run.
    const manager={tasks:{}}, source=await s.io.capture();
    source.job_key=job.key;source.scopes=[];const originals=[];
    for(const [i,scope]of scopes.entries()){
      const e=job.history[scope][0];e.check_run_id=700+i;e.result={receipt_digest:digest("r"+scope),cleanup_digest:digest("c"+scope),evidence_digest:digest("e"+scope)};
      const run={id:e.check_run_id,app:{id:4739483},head_sha:s.c,name:`mac-pr-${scope}-v1`,status:"completed",conclusion:"success",output:{summary:"original schema2 "+scope}};
      e.report={summary_digest:digest(run.output.summary)};manager.tasks[e.plan.task_id]={physical_fixture:true};s.runs.push(run);
      source.scopes.push({scope,check_id:e.check_run_id,generation:1,summary_digest:e.report.summary_digest,task_id:e.plan.task_id,...e.result});
      originals.push({plan:e.plan,result:e.result,report:e.report,measure:manager.tasks[e.plan.task_id],run});
    }
    original=originals;source.plan_digest=digest(s.plan);source.original_digest=digest(originals);
    state.adoption={source};state.adoption_source=sourceBinding(job,envelope,config.config,keys,s.plan);
    commit("controller",ledger);commit("manager",manager);
  }
  function target(head, subject=head) {
    s.stage(head);
    const record={plan_digest:digest(s.plan),subject_sha:subject,event:"pr",pr_head:head,merge_sha:s.trials[head],before:null,after:null,
      independent_digest:digest("approved live evaluation"),expires_at:s.plan.expires_at};
    config.adoption_targets[subject+":pr"]=seal("adoption-target",record);
    const delivery="87654321-1234-1234-1234-123456789abc";
    const raw={action:"synchronize",number:42,repository:{id:repoId,full_name:repo},installation:{id:157022661},pull_request:{number:42,
      base:{repo:{id:repoId,full_name:repo},ref:"qqb_main",sha:s.base},head:{repo:{id:repoId,full_name:repo},ref:s.plan.source_ref.slice(11),sha:head}}};
    const body=Buffer.from(JSON.stringify(raw));
    // Use the real HMAC envelope parser through the holder observation adapter.
    return import("node:crypto").then(({createHmac})=>{
      state.archive[delivery]={delivery,event:"pull_request",body:body.toString("base64"),signature:"sha256="+createHmac("sha256",secrets.webhook).update(body).digest("hex")};
      return {subject,request:receive(state.archive[delivery],config.config,keys,s.now()),delivery,record};
    });
  }
  return {...s,root:state,config,job,ledger,services,call,commit,seed,target,keys,envelope,secrets,service,original:()=>original};
}

for(const order of ["notification-first","intent-first","other-PR-same-SHA"])
test("production enqueue/holder arm binds unique controlled intent: "+order,async t=>{
  const s=await wired(t), notification={...s.job.request};delete notification.authorization;delete notification.request;
  if(order==="other-PR-same-SHA")notification.pr=99;
  const ledger={jobs:{},cursor:s.base};
  if(order!=="intent-first")await enqueue(ledger,notification,s.services,"ordinary");
  await enqueue(ledger,s.job.request,s.services,s.job.delivery);
  if(order==="intent-first")await enqueue(ledger,notification,s.services,"ordinary");
  assert.equal(Object.keys(ledger.jobs).length,1);assert.equal(ledger.jobs[s.job.key].conflict,undefined);
  s.config.templates["install-v1"]="template";
  s.secrets.template=Buffer.from(JSON.stringify({candidate:{tested_sha:s.c,tree:s.plan.tree,input_digest:s.plan.input_digest,command_id:"install-v1"}}));
  const token={tested_sha:s.c,tree:s.plan.tree,input_digest:s.plan.input_digest,command_id:"install-v1",candidate_key:s.job.key,
    task_id:s.job.history.install[0].plan.task_id,issued_at:utc(s.now()),expires_at:utc(s.now()+21600000)};
  assert.equal(await s.service.rpc("manager","arm",{session:"manager",binding:digest(token),token}),true);
  assert.equal(s.root.adoption_source.request_id,s.job.request.request);
  s.root.active=null;
  await assert.rejects(s.service.rpc("manager","arm",{session:"manager",binding:digest(token),token}),/ADOPTION_SINGLE_EXECUTION/);
});

for(const mergeSubject of [false,true])
for(const node of [0,1])
test(`production controller -> holder observes N${node+1} on ${mergeSubject?"merge":"head"}, preserves missing block`,async t=>{
  const s=await wired(t);await s.seed();
  const head=s.plan.nodes[node],subject=mergeSubject?s.trials[head]:head;
  const target=await s.target(head,subject);
  const io={...s.io,state:s.root.adoption,plan:s.config.adoption_plan,key:s.keys.control,
    readSource:async()=>s.original(),frontier:()=>adoptionFrontier(s.root),approval:()=>target.record};
  // Publication uses the actual reporter over the same protected holder rows.
  const engine=adoptionAuthority(io);
  io.report=id=>publishAdoption({github:s.api,now:s.now,guard(){},lookup:io.lookup},(m,a)=>engine("reporter",m,a),id);
  await engine("verifier","publish",{subject,event:"pr"});
  const services={...s.services,authority:r=>s.call("controller",r.method,r.args)};
  await enqueue(s.ledger,target.request,services,target.delivery);
  const observation=s.root.adoption.observations[subject];
  assert.equal(observation.missing,scopes[node]);assert.equal(observation.reports.length,1);
  assert.equal(observation.subject_sha,subject);assert.equal(Object.keys(s.ledger.jobs).length,1);
  await assert.rejects(s.call("verifier","verify",{subject,event:"pr"}),/ADOPTION_MISSING/);
});

for(const fault of ["private-pending","approval-during-read","activation-withdrawn"])
test("two-read production verifier blocks "+fault,async t=>{
  const s=fixture(t);await s.engine("verifier","seal",{});s.stage(s.f);await s.engine("verifier","publish",{subject:s.f,event:"pr"});
  if(fault==="private-pending"){
    const old=Object.values(s.state.rows)[0],next=structuredClone(old);next.proof.generation++;next.proof.target_digest=digest("unknown POST");next.delivered=false;
    s.state.rows[next.proof.target_digest]=next;
  }else{
    const read=s.io.runs;let calls=0;
    s.io.runs=async h=>{const rows=await read(h);if(++calls===1){
      if(fault==="approval-during-read"){const before=s.io.approval;s.io.approval=(...a)=>({...before(...a),independent_digest:digest("changed")});}
      else s.io.activation=()=>null;
    }return rows;};
  }
  await assert.rejects(s.engine("verifier","verify",{subject:s.f,event:"pr"}));
});

test("webhook order cannot change revocation authority; controls, retirement and live branch still block",async t=>{
  const s=fixture(t);const state={deliveries:[],approvals:{},gate:{},retired:{}};const before=adoptionFrontier(state);
  state.deliveries.push({pr:99},{pr:42,action:"closed"},{event:"push"});assert.equal(adoptionFrontier(state),before);
  state.approvals.revoked=true;assert.notEqual(adoptionFrontier(state),before);
  await s.engine("verifier","seal",{});s.stage(s.f);await s.engine("verifier","publish",{subject:s.f,event:"pr"});
  s.raw(["update-ref","refs/heads/qqb_main",s.c]);await assert.rejects(s.engine("verifier","verify",{subject:s.f,event:"pr"}));
});

for(const stage of ["changes","ci-gate"])
for(const fault of ["none","wrong-app","duplicate","id-replaced","failure","timeout","last-id-replaced","last-summary-changed","deadline-at-last"])
test(`production CI ${stage} waits queued -> in_progress -> same-ID success: ${fault}`,async t=>{
  const s=fixture(t);await s.engine("verifier","seal",{});s.stage(s.f);await s.engine("verifier","publish",{subject:s.f,event:"pr"});
  t.mock.method(Date,"now",s.now);t.mock.method(globalThis,"fetch",async url=>{
    const path=String(url).split("/repos/"+repo)[1];
    if(path === "/actions/runs/123") {
      if(fault === "last-id-replaced") { queued.id += 100; const p=JSON.parse(queued.output.summary);p.check_run_id=queued.id;queued.output.summary=JSON.stringify(p); }
      if(fault === "last-summary-changed") { const p=JSON.parse(queued.output.summary);p.target_approval_digest=digest("changed");queued.output.summary=JSON.stringify(p); }
      if(fault === "deadline-at-last") s.advance(1);
    }
    return {ok:true,json:async()=>path==="/actions/runs/123"?{id:123,run_attempt:1,status:"in_progress"}:s.api.get(path)};
  });
  const event=join(s.directory,"event.json");writeFileSync(event,JSON.stringify({number:42,pull_request:{head:{sha:s.f}}}));
  const env={GITHUB_REPOSITORY:repo,GITHUB_SHA:s.trials[s.f],GITHUB_EVENT_NAME:"pull_request",GITHUB_EVENT_PATH:event,GITHUB_RUN_ID:"123",GITHUB_RUN_ATTEMPT:"1",GITHUB_OUTPUT:join(s.directory,"outputs"),GH_TOKEN:"synthetic",RUNNER_TEMP:s.directory,GITHUB_JOB:stage};
  await ciChallenge("prepare",env);const challenge=JSON.parse(readFileSync(join(s.directory,"mac-ci-challenge.json")));
  s.io.ci=async()=>({run_id:123,attempt:1,stage,nonce:challenge.nonce,artifact_id:999,workflow_digest:challenge.workflow_digest});
  const writer=s.api.write;let release,created;const posted=new Promise(r=>created=r), resume=new Promise(r=>release=r);
  s.api.write=async(p,m,data)=>{const row=await writer(p,m,data);if(m==="POST"){created(row);await resume;}return row;};
  const publishing=s.engine("verifier","ci",{subject:s.f,event:"pr",run_id:123});const queued=await posted;
  if(fault==="wrong-app")queued.app.id=15368;
  if(fault==="duplicate")s.runs.push({...queued,id:queued.id+100});
  let waits=0;
  if(fault === "deadline-at-last") {
    const statePath=join(s.directory,"mac-ci-challenge.json"), state=JSON.parse(readFileSync(statePath));
    state.deadline=s.now()+1;writeFileSync(statePath,JSON.stringify(state));
  }
  const consuming=ciChallenge("consume",env,async()=>{waits++;if(fault==="timeout"){s.advance(300001);return;}
    if(fault==="id-replaced"){queued.id+=100;return;}
    if(fault==="failure"){queued.status="completed";queued.conclusion="failure";return;}
    if(waits===1){queued.status="in_progress";return;}
    release();await publishing;
  });
  try{if(fault==="none"){assert.equal((await consuming).mode,"independent");assert.equal(waits,2);}
    else await assert.rejects(consuming);
  }finally{release();await publishing.catch(()=>{});}
});

test("prepare waits for the activated pair within its existing deadline",async t=>{
  const s=fixture(t);await s.engine("verifier","seal",{});s.stage(s.f);
  t.mock.method(Date,"now",s.now);t.mock.method(globalThis,"fetch",async url=>({ok:true,json:async()=>s.api.get(String(url).split("/repos/"+repo)[1])}));
  const event=join(s.directory,"event.json");writeFileSync(event,JSON.stringify({number:42,pull_request:{head:{sha:s.f}}}));
  let waits=0;const env={GITHUB_REPOSITORY:repo,GITHUB_SHA:s.trials[s.f],GITHUB_EVENT_NAME:"pull_request",GITHUB_EVENT_PATH:event,GITHUB_RUN_ID:"123",GITHUB_RUN_ATTEMPT:"1",GITHUB_OUTPUT:join(s.directory,"outputs"),GH_TOKEN:"synthetic",RUNNER_TEMP:s.directory,GITHUB_JOB:"changes"};
  await ciChallenge("prepare",env,async()=>{waits++;await s.engine("verifier","publish",{subject:s.f,event:"pr"});});assert.equal(waits,1);
});

for(const fault of ["none","expired-F","missing-final","pending-final","no-decision","wrong-receipt","late-merge","revoked","actions-rerun","activation-changed"])
test("production merge-ready / F handoff validator: "+fault,async t=>{
  const s=fixture(t);await s.engine("verifier","seal",{});s.stage(s.f);await s.engine("verifier","publish",{subject:s.f,event:"pr"});
  for(const [i,name]of ["ci-gate","mobile"].entries())s.runs.push({id:800+i,name,app:{id:15368},head_sha:s.f,status:"completed",conclusion:"success",output:{summary:name}});
  const actions=["ci-gate","mobile"].map((name,i)=>({name,id:800+i,summary_digest:digest(name),run_id:900+i,attempt:1}));
  s.io.mergeGate=async(_target,reports)=>({actions,reports_digest:digest(reports)});
  if(fault==="expired-F"){s.advance(600001);await assert.rejects(s.engine("verifier","merge-ready",{subject:s.f,event:"pr"}));
    await s.engine("controller","expire",{});assert.ok(s.runs.some(r=>r.conclusion==="failure"));return;}
  await s.engine("verifier","merge-ready",{subject:s.f,event:"pr"});const d=s.state.merge_decision;
  const approval=s.io.approval(s.f,"pr"),receipt={decision_digest:digest(d),expected_head:s.f,merge_sha:s.p,method:"merge",merged_at:utc(s.now()+1)};
  if(fault==="missing-final")s.runs.splice(0,1);
  if(fault==="pending-final"){const row=structuredClone(Object.values(s.state.rows)[0]);row.proof.generation++;row.proof.target_digest=digest("pending");row.delivered=false;s.state.rows[row.proof.target_digest]=row;}
  if(fault==="no-decision")delete s.state.merge_decision;
  if(fault==="wrong-receipt")receipt.decision_digest=digest("other");
  if(fault==="late-merge")receipt.merged_at=d.expires_at;
  const checking=verifyMergedFinal({state:s.state,p:s.plan,expected:{merge_decision_digest:digest(d)},subject:s.p,now:s.now(),frontier:fault==="revoked"?digest("revoked"):d.revocation_head,
    activation_digest:fault==="activation-changed"?digest("changed activation"):d.activation_digest,
    receipt,pr:{merged_at:receipt.merged_at},approval:()=>approval,runs:s.io.runs,
    latestAction:async a=>({id:a.run_id,run_attempt:1,status:"completed",conclusion:"success"}),
    action:async a=>({id:a.run_id,run_attempt:fault==="actions-rerun"?2:1,status:"completed",conclusion:"success",head_sha:s.f,event:"pull_request",repository:{id:repoId}})});
  if(fault==="none")await checking;else await assert.rejects(checking);
});

test("holder F activation rereads the exact privately observed probe IDs and missing scopes",async t=>{
  const s=await wired(t);await s.seed();
  const probes=[];
  async function publish(head,subject,activation=null){
    const target=await s.target(head,subject);
    const io={...s.io,state:s.root.adoption,plan:s.config.adoption_plan,key:s.keys.control,
      readSource:async()=>s.original(),frontier:()=>adoptionFrontier(s.root),approval:()=>target.record,activation:()=>activation};
    const engine=adoptionAuthority(io);
    io.report=id=>publishAdoption({github:s.api,now:s.now,guard(){},lookup:io.lookup},(m,a)=>engine("reporter",m,a),id);
    await engine("verifier","publish",{subject,event:"pr"});
    return target;
  }
  const services={...s.services,authority:r=>s.call("controller",r.method,r.args)};
  for(const [n,head]of [s.n1,s.n2].entries()){
    const subject=s.trials[head],target=await publish(head,subject);
    await enqueue(s.ledger,target.request,services,target.delivery);
    probes.push({subject_sha:subject,missing:scopes[n],checks_digest:digest(s.runs.filter(r=>r.head_sha===subject)),merge_box_digest:digest("independent Expected witness "+n)});
  }
  const rules=[{type:"required_status_checks",parameters:{strict_required_status_checks_policy:true,required_status_checks:[
    ["ci-gate",15368],["mobile",15368],["mac-pr-install-v1",4739483],["mac-pr-processtree-v1",4739483]
  ].map(([context,integration_id])=>({context,integration_id}))}}];
  const ruleset={id:24712889,enforcement:"active",bypass_actors:[],conditions:{ref_name:{include:[branch],exclude:[]}},rules:[{type:"pull_request",parameters:{allowed_merge_methods:["merge","squash","rebase"]}}]};
  const a={plan_digest:digest(s.plan),rules_digest:digest({rules,ruleset}),probes,branch_scope_digest:digest("independent whole branch readiness"),expires_at:s.plan.expires_at};
  s.config.adoption_activation={record:a,signature:edSign(null,Buffer.from("adoption-activation\n"+JSON.stringify(a)),s.secrets.control).toString("hex")};
  const get=s.api.get;s.api.get=async path=>path==="/rules/branches/qqb_main"?rules:path==="/rulesets/24712889"?ruleset:get(path);
  const subject=s.trials[s.f],target=await publish(s.f,subject,digest(a));
  await enqueue(s.ledger,target.request,services,target.delivery);
  assert.equal(s.root.adoption.observations[subject].reports.length,2);
  const actions=["ci-gate","mobile"].map((name,i)=>({name,id:800+i,run_id:900+i,workflow:["ci.yml","mobile-verify.yml"][i],suite:950+i}));
  for(const a of actions)s.runs.push({id:a.id,name:a.name,app:{id:15368},head_sha:subject,status:"completed",conclusion:"success",check_suite:{id:a.suite},output:{summary:a.name}});
  const run=a=>({id:a.run_id,run_number:1,run_attempt:1,status:"completed",conclusion:"success",head_sha:s.f,event:"pull_request",path:`.github/workflows/${a.workflow}`,
    repository:{id:repoId},head_repository:{id:repoId},check_suite_id:a.suite,pull_requests:[{number:42,head:{sha:s.f},base:{ref:"qqb_main"}}]});
  const beforeGet=s.api.get;let mergedAt;
  s.api.get=async path=>{
    const action=actions.find(a=>path.startsWith(`/actions/workflows/${a.workflow}/runs?`));
    if(action)return {total_count:1,workflow_runs:[run(action)]};
    const detail=actions.find(a=>path===`/actions/runs/${a.run_id}`);if(detail)return run(detail);
    const result=await beforeGet(path);return path==="/pulls/42"&&mergedAt?{...result,merged_at:mergedAt}:result;
  };
  const ready=await s.call("verifier","merge-ready",{subject,event:"pr"});
  assert.equal(ready.decision.expected_head,s.f);assert.equal(ready.decision.subject_sha,subject);
  assert.deepEqual(ready.decision.reports.map(r=>r.id),s.runs.filter(r=>r.head_sha===subject&&r.app.id===4739483).map(r=>r.id));
  s.stage(s.f,true);s.advance(800);mergedAt=utc(s.now()).replace(/\.\d{3}Z$/, "Z");
  const receipt={decision_digest:ready.decision_digest,expected_head:s.f,merge_sha:s.p,method:"merge",merged_at:mergedAt};
  s.config.adoption_merge={record:receipt,signature:edSign(null,Buffer.from("adoption-merge\n"+JSON.stringify(receipt)),s.secrets.control).toString("hex")};
  const approved={plan_digest:digest(s.plan),subject_sha:s.p,event:"push",pr_head:s.f,merge_sha:s.p,before:s.base,after:s.p,
    independent_digest:digest("independent actual push approval"),expires_at:s.plan.expires_at,merge_decision_digest:ready.decision_digest};
  s.config.adoption_targets[s.p+":push"]={record:approved,signature:edSign(null,Buffer.from("adoption-target\n"+JSON.stringify(approved)),s.secrets.control).toString("hex")};
  const pushBody=Buffer.from(JSON.stringify({repository:{id:repoId,full_name:repo},installation:{id:157022661},ref:branch,before:s.base,after:s.p,forced:false,deleted:false}));
  const {createHmac}=await import("node:crypto");const delivery="99999999-1234-1234-1234-123456789abc";
  s.root.archive[delivery]={delivery,event:"push",body:pushBody.toString("base64"),signature:"sha256="+createHmac("sha256",s.secrets.webhook).update(pushBody).digest("hex")};
  const io={...s.io,state:s.root.adoption,plan:s.config.adoption_plan,key:s.keys.control,
    readSource:async()=>s.original(),frontier:()=>adoptionFrontier(s.root),approval:()=>approved,activation:()=>digest(a),
    verifyMerge:(expected,subject)=>verifyMergedFinal({state:s.root.adoption,p:s.plan,expected,subject,now:s.now(),frontier:adoptionFrontier(s.root),activation_digest:digest(a),
      receipt,pr:{merged_at:mergedAt},approval:head=>s.config.adoption_targets[head+":pr"].record,runs:s.io.runs,action:async a=>run(actions.find(x=>x.run_id===a.run_id)),latestAction:async a=>run(actions.find(x=>x.run_id===a.run_id))})};
  const engine=adoptionAuthority(io);io.report=id=>publishAdoption({github:s.api,now:s.now,guard(){},lookup:io.lookup},(m,a)=>engine("reporter",m,a),id);
  await engine("verifier","publish",{subject:s.p,event:"push"});
  assert.equal((await s.call("verifier","verify",{subject:s.p,event:"push"})).reports.length,2);
  await enqueue(s.ledger,receive(s.root.archive[delivery],s.config.config,s.keys,s.now()),services,delivery);
  assert.equal(s.ledger.cursor,s.p);assert.equal(Object.keys(s.ledger.jobs).length,1);
  const stableGet=s.api.get;
  s.api.get=async path=>path.startsWith("/actions/workflows/ci.yml/runs?")?
    {total_count:2,workflow_runs:[{...run(actions[0]),id:7777,run_number:2,status:"queued",conclusion:null},run(actions[0])]}:stableGet(path);
  await assert.rejects(s.call("verifier","verify",{subject:s.p,event:"push"}),/ADOPTION_MERGE_ACTION_CHANGED/);
  s.api.get=stableGet;
  const signedMerge=s.config.adoption_merge;s.config.adoption_merge={...signedMerge,record:{...receipt,method:"squash"}};
  await assert.rejects(s.call("verifier","verify",{subject:s.p,event:"push"}),/SIGNATURE/);s.config.adoption_merge=signedMerge;
  const probeRow=Object.values(s.root.adoption.rows).find(r=>r.proof.subject_sha===probes[0].subject_sha);
  const unknown=structuredClone(probeRow);unknown.delivered=false;unknown.proof.generation++;unknown.proof.target_digest=digest("probe unknown write");
  s.root.adoption.rows[unknown.proof.target_digest]=unknown;
  await assert.rejects(s.call("verifier","verify",{subject:s.p,event:"push"}),/ADOPTION_PRIVATE_PENDING/);
  delete s.root.adoption.rows[unknown.proof.target_digest];rules[0].parameters.strict_required_status_checks_policy=false;
  await assert.rejects(s.call("verifier","verify",{subject:s.p,event:"push"}),/ADOPTION_RULES/);
});

const mergeEpoch = Date.UTC(2026, 11, 23, 9, 31, 18);
const mergeCases = [
  ["GitHub PR43 format, provable same-second window",0,30000,"2026-12-23T09:31:18Z",null],
  ["whole second after fractional issuance",500,30000,"2026-12-23T09:31:19Z",null],
  ["whole second ends one ms before expiry",0,1000,"2026-12-23T09:31:18Z",null],
  ["original milliseconds, same-second issuance",500,30000,"2026-12-23T09:31:18.800Z",null],
  ["precise lower boundary",500,30000,"2026-12-23T09:31:18.500Z",null],
  ["precise last authorized millisecond",0,1500,"2026-12-23T09:31:19.499Z",null],
  ["whole second overlaps fractional issuance",500,30000,"2026-12-23T09:31:18Z","ADOPTION_MERGE_RECEIPT"],
  ["one millisecond issuance overlap",1,30000,"2026-12-23T09:31:18Z","ADOPTION_MERGE_RECEIPT"],
  ["entire second before issuance",500,30000,"2026-12-23T09:31:17Z","ADOPTION_MERGE_RECEIPT"],
  ["whole second crosses deadline",0,500,"2026-12-23T09:31:18Z","ADOPTION_MERGE_RECEIPT"],
  ["last represented ms equals deadline",0,999,"2026-12-23T09:31:18Z","ADOPTION_MERGE_RECEIPT"],
  ["whole second starts exactly at expiry",0,1000,"2026-12-23T09:31:19Z","ADOPTION_MERGE_RECEIPT"],
  ["precise instant exactly at expiry",0,1500,"2026-12-23T09:31:19.500Z","ADOPTION_MERGE_RECEIPT"],
  ["precise instant before issuance",500,30000,"2026-12-23T09:31:18.499Z","ADOPTION_MERGE_RECEIPT"],
  ["same instant but different raw PR value",0,30000,"2026-12-23T09:31:18Z","ADOPTION_MERGE_RECEIPT","2026-12-23T09:31:18.000Z"],
  ...["2026-02-30T09:31:18Z","2026-12-23T24:00:00Z","2026-12-23T09:31:60Z","2026-13-23T09:31:18Z",
    "2026-12-23T09:31:18+00:00","2026-12-23T09:31:18.8Z","2026-12-23T09:31:18.800000Z",
    "2026-12-23T09:31:18z"," 2026-12-23T09:31:18Z",null,18].map(value=>["malformed "+JSON.stringify(value),0,30000,value,"ADOPTION_MERGE_TIME"]),
];
for(const [label,issued,expires,merged_at,error,prValue]of mergeCases)
test("merge authorization precision: "+label,async t=>{
  const s=fixture(t,mergeEpoch);s.advance(issued);
  s.io.mergeGate=async(_target,reports)=>({actions:[],reports_digest:digest(reports)});
  const before=s.io.approval;s.io.approval=(...a)=>({...before(...a),expires_at:utc(mergeEpoch+expires)});
  await s.engine("verifier","seal",{});s.stage(s.f);await s.engine("verifier","publish",{subject:s.f,event:"pr"});
  await s.engine("verifier","merge-ready",{subject:s.f,event:"pr"});const d=s.state.merge_decision;
  assert.equal(d.issued_at,utc(mergeEpoch+issued));assert.equal(d.expires_at,utc(mergeEpoch+expires));
  const checking=verifyMergedFinal({state:s.state,p:s.plan,expected:{merge_decision_digest:digest(d)},subject:s.p,now:s.now(),
    frontier:d.revocation_head,activation_digest:d.activation_digest,
    receipt:{decision_digest:digest(d),expected_head:s.f,merge_sha:s.p,method:"merge",merged_at},
    pr:{merged_at:prValue===undefined?merged_at:prValue},approval:s.io.approval,runs:s.io.runs,
    action:async()=>{throw new Error("unexpected external run");},latestAction:async()=>{throw new Error("unexpected latest run");}});
  // This precision fixture has no external Actions in its sealed stub gate.
  if(error)await assert.rejects(checking,e=>e.message===error);else await checking;
});

for(const kind of ["unmerged-close-reopen","base-change-revert","unknown-head-revert","normal-merge-close","unrelated-PR"])
test("authenticated terminal history before any external IO: "+kind,async t=>{
  const s=await wired(t);await s.seed();const target=await s.target(s.n1);
  const raw={action:"closed",number:42,repository:{id:repoId,full_name:repo},installation:{id:157022661},pull_request:{number:42,
    merged:false,base:{repo:{id:repoId,full_name:repo},ref:"qqb_main",sha:s.base},
    head:{repo:{id:repoId,full_name:repo},ref:s.plan.source_ref.slice(11),sha:s.n1}}};
  if(kind==="base-change-revert"){raw.action="edited";raw.pull_request.base.sha=s.c;}
  if(kind==="unknown-head-revert"){raw.action="synchronize";raw.pull_request.head.sha="a".repeat(40);}
  if(kind==="normal-merge-close"){raw.pull_request.merged=true;raw.pull_request.head.sha=s.f;}
  if(kind==="unrelated-PR"){raw.number=99;raw.pull_request.number=99;}
  const {createHmac}=await import("node:crypto");const body=Buffer.from(JSON.stringify(raw));
  s.service.webhook({"x-github-event":"pull_request","x-github-delivery":"eeeeeeee-1234-1234-1234-123456789abc",
    "x-hub-signature-256":"sha256="+createHmac("sha256",s.secrets.webhook).update(body).digest("hex")},body);
  if(kind === "unmerged-close-reopen") {
    raw.action="reopened";const reopened=Buffer.from(JSON.stringify(raw));
    s.service.webhook({"x-github-event":"pull_request","x-github-delivery":"eeeeeeee-1234-1234-1234-123456789abd",
      "x-hub-signature-256":"sha256="+createHmac("sha256",s.secrets.webhook).update(reopened).digest("hex")},reopened);
  }
  // API already describes the original valid open object again.
  const call=s.call("verifier","verify",{subject:target.subject,event:"pr"});
  if(["normal-merge-close","unrelated-PR"].includes(kind)){
    await assert.rejects(call,/ADOPTION_MISSING/);assert.equal(s.root.adoption.revoked,undefined);
  }else{
    await assert.rejects(call,/ADOPTION_REVOKED/);assert.equal(s.root.adoption.revoked,true);
    assert.equal(s.root.adoption.termination.reason,"PR_TERMINATED");
    await assert.rejects(s.call("verifier","verify",{subject:target.subject,event:"pr"}),/ADOPTION_REVOKED/);
  }
});

test("current source ref must independently agree with the approved PR head",async t=>{
  const s=fixture(t);await s.engine("verifier","seal",{});s.stage(s.f);const before=s.api.get;
  s.api.get=async path=>path==="/git/ref/"+s.plan.source_ref.slice(5)?{ref:s.plan.source_ref,object:{type:"commit",sha:s.c}}:before(path);
  await assert.rejects(s.engine("verifier","publish",{subject:s.f,event:"pr"}),/ADOPTION_SOURCE_REF/);
  assert.equal(s.runs.length,0);
});

for(const fault of ["none","missing-transfer","forged-signature","changed-request","duplicate"])
test("observed push persists and recovers without execution jobs: "+fault,async t=>{
  const s=fixture(t),f=legacyFixture(),config={...f.config,adoption:{record:{executed_sha:s.c,nodes:s.plan.nodes}}};
  const state=initial(config,f.push.before),delivery="dddddddd-1234-1234-1234-123456789abc";
  const request={event:"push",ref:branch,before:f.push.before,tested_sha:f.push.after};
  const services={config,now:f.now,authority:async r=>{
    if(r.method==="route")return true;
    const observation={observed:true,merge_allowed:false,reports:[{},{}],subject_sha:request.tested_sha};
    const record={schema:1,deployment:config.deployment,before:request.before,after:request.tested_sha,delivery,
      request_digest:digest(request),observation_digest:digest(observation)};
    return {...observation,transfer:{record,signature:f.seal("witness","adoption-transfer",record)}};
  }};
  await enqueue(state,request,services,delivery);
  const fingerprint=digest("original authenticated delivery"),record={sequence:1,deployment:config.deployment,delivery,event:"push",digest:fingerprint,
    captured_at:utc(f.now()),semantics:digest([fingerprint,request])};
  state.deliveries[delivery]={fingerprint,received_at:utc(f.now()),sequence:1,header:digest(record),proof:{record,signature:f.seal("channel","delivery",record)}};
  state.received=state.sequence=1;
  if(fault==="missing-transfer")delete state.adoption_transfers;
  if(fault==="forged-signature")state.adoption_transfers[0].proof.signature="f".repeat(128);
  if(fault==="changed-request")state.adoption_transfers[0].request.before=s.c;
  if(fault==="duplicate")state.adoption_transfers.push(structuredClone(state.adoption_transfers[0]));
  const path=join(s.directory,"controller.json");writeFileSync(path,JSON.stringify(state));const reopened=JSON.parse(readFileSync(path));
  if(fault==="none"){validate(reopened,config,f.keys);assert.equal(reopened.cursor,f.push.after);assert.deepEqual(reopened.jobs,{});}
  else assert.throws(()=>validate(reopened,config,f.keys));
});

async function round5Final(t) {
  const s=await wired(t);await s.seed();const probes=[];
  async function publish(head,subject,activation=null) {
    const target=await s.target(head,subject);
    const io={...s.io,state:s.root.adoption,plan:s.config.adoption_plan,key:s.keys.control,
      readSource:async()=>s.original(),frontier:()=>adoptionFrontier(s.root),approval:()=>target.record,activation:()=>activation};
    const engine=adoptionAuthority(io);
    io.report=id=>publishAdoption({github:s.api,now:s.now,guard(){},lookup:io.lookup},(m,a)=>engine("reporter",m,a),id);
    await engine("verifier","publish",{subject,event:"pr"});return target;
  }
  const services={...s.services,authority:r=>s.call("controller",r.method,r.args)};
  for(const [n,head]of [s.n1,s.n2].entries()) {
    const subject=s.trials[head],target=await publish(head,subject);
    await enqueue(s.ledger,target.request,services,target.delivery);
    probes.push({subject_sha:subject,missing:scopes[n],checks_digest:digest(s.runs.filter(r=>r.head_sha===subject)),merge_box_digest:digest("Expected witness "+n)});
  }
  const rules=[{type:"required_status_checks",parameters:{strict_required_status_checks_policy:true,required_status_checks:[
    ["ci-gate",15368],["mobile",15368],["mac-pr-install-v1",4739483],["mac-pr-processtree-v1",4739483]
  ].map(([context,integration_id])=>({context,integration_id}))}}];
  const ruleset={id:24712889,enforcement:"active",bypass_actors:[],conditions:{ref_name:{include:[branch],exclude:[]}},rules:[{type:"pull_request",parameters:{allowed_merge_methods:["merge"]}}]};
  const activation={plan_digest:digest(s.plan),rules_digest:digest({rules,ruleset}),probes,branch_scope_digest:digest("branch readiness"),expires_at:s.plan.expires_at};
  s.config.adoption_activation={record:activation,signature:edSign(null,Buffer.from("adoption-activation\n"+JSON.stringify(activation)),s.secrets.control).toString("hex")};
  const actions=["ci-gate","mobile"].map((name,i)=>({name,id:800+i,run_id:900+i,workflow:["ci.yml","mobile-verify.yml"][i],suite:950+i}));
  const subject=s.trials[s.f];await publish(s.f,subject,digest(activation));
  for(const a of actions)s.runs.push({id:a.id,name:a.name,app:{id:15368},head_sha:subject,status:"completed",conclusion:"success",check_suite:{id:a.suite},output:{summary:a.name}});
  const run=a=>({id:a.run_id,run_number:1,run_attempt:1,status:"completed",conclusion:"success",head_sha:s.f,event:"pull_request",path:`.github/workflows/${a.workflow}`,
    repository:{id:repoId},head_repository:{id:repoId},check_suite_id:a.suite,pull_requests:[{number:42,head:{sha:s.f},base:{ref:"qqb_main"}}]});
  const get=s.api.get;
  s.api.get=async path=>{
    if(path==="/rules/branches/qqb_main")return rules;if(path==="/rulesets/24712889")return ruleset;
    const a=actions.find(a=>path.startsWith(`/actions/workflows/${a.workflow}/runs?`));if(a)return {total_count:1,workflow_runs:[run(a)]};
    const detail=actions.find(a=>path===`/actions/runs/${a.run_id}`);return detail?run(detail):get(path);
  };
  return {...s,subject};
}

for(const earlier of [null,"target","activation"])
test("round5 single trusted clock sample preserves merge window: "+earlier,async t=>{
  const s=fixture(t);await s.engine("verifier","seal",{});s.stage(s.f);
  if(earlier==="target") {const get=s.io.approval;s.io.approval=(...a)=>({...get(...a),expires_at:utc(s.now()+5000)});}
  if(earlier==="activation")s.io.activation=()=>({digest:digest("short activation"),expires_at:utc(s.now()+4000)});
  // Pin earlier limits independently of the jittering trusted clock.
  const limit=s.now()+(earlier==="target"?5000:4000);
  if(earlier==="target"){const get=s.io.approval;s.io.approval=(...a)=>({...get(...a),expires_at:utc(limit)});}
  if(earlier==="activation")s.io.activation=()=>({digest:digest("short activation"),expires_at:utc(limit)});
  s.io.mergeGate=async(_target,reports)=>({actions:[],reports_digest:digest(reports)});
  await s.engine("verifier","publish",{subject:s.f,event:"pr"});
  s.io.now=()=>{const at=s.now();s.advance(1);return at;};
  const ready=await s.engine("verifier","merge-ready",{subject:s.f,event:"pr"});
  const issued=Date.parse(ready.decision.issued_at),expires=Date.parse(ready.decision.expires_at);
  assert.equal(earlier?expires:expires-issued,earlier?limit:30000);
  assert.ok(expires>issued&&expires-issued<=30000);
});

for(const [length,mergeOffset,error]of [[30000,1,null],[30001,1,"ADOPTION_MERGE_WINDOW"],[0,0,"ADOPTION_MERGE_WINDOW"],[-1,0,"ADOPTION_MERGE_WINDOW"],
  [30000,30000,"ADOPTION_MERGE_RECEIPT"],[30000,30001,"ADOPTION_MERGE_RECEIPT"],[30000,0,null],[500,0,"ADOPTION_MERGE_RECEIPT"]])
test(`round5 original merge window ${length}ms / offset ${mergeOffset}ms`,async t=>{
  const s=fixture(t);await s.engine("verifier","seal",{});s.stage(s.f);
  s.io.mergeGate=async(_target,reports)=>({actions:[],reports_digest:digest(reports)});
  await s.engine("verifier","publish",{subject:s.f,event:"pr"});await s.engine("verifier","merge-ready",{subject:s.f,event:"pr"});
  const d=s.state.merge_decision;d.expires_at=utc(Date.parse(d.issued_at)+length);
  let merged_at=utc(Date.parse(d.issued_at)+mergeOffset);
  if(mergeOffset===0)merged_at=merged_at.replace(/\.\d{3}Z$/,"Z");
  const check=verifyMergedFinal({state:s.state,p:s.plan,expected:{merge_decision_digest:digest(d)},subject:s.p,now:s.now(),
    frontier:d.revocation_head,activation_digest:d.activation_digest,
    receipt:{decision_digest:digest(d),expected_head:s.f,merge_sha:s.p,method:"merge",merged_at},pr:{merged_at},approval:s.io.approval,runs:s.io.runs,
    action:async()=>{throw new Error("unexpected run");},latestAction:async()=>{throw new Error("unexpected run");}});
  if(error)await assert.rejects(check,e=>e.message===error);else await check;
});

for(const operation of ["arm","merge-ready"])
for(const race of ["normal","closed-reopen","ref-returned","supervisor-stopped","unrelated"])
test(`round5 in-flight ${operation}: ${race}`,async t=>{
  const s=operation==="arm"?await wired(t):await round5Final(t);
  let atWait,release;const waiting=new Promise(r=>atWait=r),resume=new Promise(r=>release=r);
  const get=s.api.get;let held=false;
  s.api.get=async path=>{const response=await get(path);
    if(!held&&path===(operation==="arm"?"/pulls/42":"/rules/branches/qqb_main")){held=true;atWait();await resume;}
    return response;
  };
  let token;
  if(operation==="arm") {
    s.config.templates["install-v1"]="template";s.secrets.template=Buffer.from(JSON.stringify({candidate:{tested_sha:s.c,tree:s.plan.tree,input_digest:s.plan.input_digest,command_id:"install-v1"}}));
    token={tested_sha:s.c,tree:s.plan.tree,input_digest:s.plan.input_digest,command_id:"install-v1",candidate_key:s.job.key,
      task_id:s.job.history.install[0].plan.task_id,issued_at:utc(s.now()),expires_at:utc(s.now()+21600000)};
  }
  const running=operation==="arm"?s.service.rpc("manager","arm",{session:"manager",binding:digest(token),token}):s.call("verifier","merge-ready",{subject:s.subject,event:"pr"});
  // Keep a rejection handler attached while injecting authenticated ingress.
  const outcome=running.then(value=>({value}),error=>({error}));
  await waiting;
  try {
    if(race==="supervisor-stopped") {
      // The trusted supervisor's persisted bit; its deployment is not under test.
      s.root.adoption??={};s.root.adoption.revoked=true;s.root.adoption.stopped_at=utc(s.now());
    } else if(race!=="normal") {
      const head=operation==="arm"?s.c:s.f,raw={action:"closed",number:race==="unrelated"?99:42,
        repository:{id:repoId,full_name:repo},installation:{id:157022661},pull_request:{number:race==="unrelated"?99:42,merged:false,
          base:{repo:{id:repoId,full_name:repo},ref:"qqb_main",sha:s.base},head:{repo:{id:repoId,full_name:repo},ref:s.plan.source_ref.slice(11),sha:head}}};
      if(race==="ref-returned") {raw.action="synchronize";raw.pull_request.head.sha=s.raw(["-c","commit.gpgsign=false","commit-tree",s.sourceTree,"-p",head,"-m","temporary outside head"]);
        s.raw(["update-ref",s.plan.source_ref,raw.pull_request.head.sha]);}
      const {createHmac}=await import("node:crypto");
      const send=(raw,delivery)=>{const body=Buffer.from(JSON.stringify(raw));s.service.webhook({"x-github-event":"pull_request","x-github-delivery":delivery,
        "x-hub-signature-256":"sha256="+createHmac("sha256",s.secrets.webhook).update(body).digest("hex")},body);};
      send(raw,"bbbbbbbb-1234-1234-1234-123456789abc");
      if(race==="closed-reopen"){raw.action="reopened";send(raw,"bbbbbbbb-1234-1234-1234-123456789abd");}
      if(race==="ref-returned") {s.raw(["update-ref",s.plan.source_ref,head]);assert.equal(s.raw(["rev-parse",s.plan.source_ref]),head);}
    }
  } finally {release();}
  const result=await outcome;
  if(["normal","unrelated"].includes(race)) {
    if(result.error)throw result.error;
    if(operation==="arm"){assert.equal(result.value,true);assert.equal(s.root.adoption_executions["install-v1"],digest(token));}
    else {assert.equal(Date.parse(result.value.decision.expires_at)-Date.parse(result.value.decision.issued_at),30000);}
    assert.equal(s.root.adoption?.revoked,undefined);
  } else {
    assert.equal(result.error?.message,"ADOPTION_REVOKED");assert.equal(s.root.adoption.revoked,true);
    if(operation==="arm"){assert.equal(s.root.adoption_executions?.["install-v1"],undefined);assert.equal(s.root.active,undefined);}
    else assert.equal(s.root.adoption.merge_decision,undefined);
  }
});
