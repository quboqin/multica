// Public challenge transport only. Approval is computed inside the holder;
// neither artifact contents nor an Actions input can supply a verdict.
import { randomBytes } from "node:crypto";
import { listRuns } from "./checks.mjs";
import { requirePushChecks, releaseAppId, verifyCurrentPush } from "./release.mjs";
import { branch, digest, exact, hex, id, repoId, requireValid, sha, time, utc } from "./policy.mjs";

export const receiptName = "mac-release-authority-v1"; // deliberately not Required
export const workflowPath = ".github/workflows/release.yml";
const root = "https://api.github.com/repos/quboqin/multica";

// External REST accepts GitHub's whole seconds. Internal signed timestamps
// continue to use policy.time unchanged. Reject normalized invalid dates.
export function restTime(value) {
  requireValid(typeof value==="string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value),"REST_TIME");
  const n=Date.parse(value);requireValid(Number.isFinite(n) && new Date(n).toISOString()===(value.includes(".")?value:value.replace("Z",".000Z")),"REST_TIME");return n;
}
function notBefore(value, bound) { return restTime(value)+(value.includes(".")?0:999)>=bound; }
function runIdentity(run,pin,runId,attempt,now) {
  requireValid(run.id===runId && run.run_attempt===attempt && id(attempt) && run.event==="push" && run.head_sha===pin.head &&
    run.head_branch===pin.tag && run.path===workflowPath && run.repository?.id===repoId && run.head_repository?.id===repoId &&
    id(run.workflow_id),"RELEASE_RUN");
  requireValid(restTime(run.created_at)<=now,"RELEASE_RUN");
}
export function runState(run,pin,runId,attempt,opened,now) {
  runIdentity(run,pin,runId,attempt,now);
  requireValid(["queued","in_progress","waiting","pending","requested"].includes(run.status) && run.conclusion===null,"RELEASE_RUN");
  if(run.status==="in_progress")requireValid(notBefore(run.run_started_at,opened) && restTime(run.run_started_at)<=now,"RELEASE_RUN");
  return run.status==="in_progress";
}

export function publicReader(transport = fetch) {
  return { async get(path) {
    requireValid(typeof path === "string" && (path === "" || /^\/[a-zA-Z0-9_/?=&.%+-]+$/.test(path)), "RELEASE_PATH");
    const response = await transport(root + path, { redirect:"error", signal:AbortSignal.timeout(10000),
      headers:{Accept:"application/vnd.github+json", "X-GitHub-Api-Version":"2022-11-28"} });
    requireValid(response.ok, "RELEASE_HTTP_" + response.status);
    return response.json();
  } };
}

// Complete, stable pagination. An incomplete page cannot be mistaken for no challenge.
export async function pages(client, path, field) {
  const rows = []; let total;
  for (let page=1; page<=10; page++) {
    const value = await client.get(path + (path.includes("?")?"&":"?") + `per_page=100&page=${page}`);
    requireValid(Number.isSafeInteger(value.total_count) && value.total_count>=0 && value.total_count<=1000 &&
      (total===undefined || total===value.total_count) && Array.isArray(value[field]), "RELEASE_PAGE");
    total=value.total_count;
    requireValid(value[field].length===Math.min(100,total-rows.length), "RELEASE_PAGE");
    rows.push(...value[field]);
    if (rows.length===total) {
      requireValid(rows.every(r=>id(r.id)) && new Set(rows.map(r=>r.id)).size===rows.length, "RELEASE_CONFLICT");
      return rows;
    }
  }
  throw new Error("RELEASE_PAGE");
}

export async function readFour(client, publicApi, git, head, now=Date.now()) {
  sha(head);
  const actions=[];
  for (const workflow of ["ci.yml","mobile-verify.yml"]) {
    const rows=await pages(publicApi, `/actions/workflows/${workflow}/runs?event=push&branch=qqb_main&head_sha=${head}`, "workflow_runs");
    requireValid(rows.every(r=>r.head_sha===head && r.event==="push" && r.head_branch==="qqb_main" &&
      r.repository?.id===repoId && r.repository.full_name==="quboqin/multica" && r.path===`.github/workflows/${workflow}` &&
      id(r.run_number) && id(r.run_attempt)), "RELEASE_ACTION_SOURCE");
    rows.sort((a,b)=>b.run_number-a.run_number);
    const run=rows[0];
    requireValid(run && rows.filter(r=>r.run_number===run.run_number).length===1 && run.status==="completed" && run.conclusion==="success", "RELEASE_ACTION_RESULT");
    actions.push({workflow,id:run.id,attempt:run.run_attempt,conclusion:run.conclusion});
  }
  const apps=requirePushChecks(await listRuns(client,head), { head,tree:git.commit(head).tree,now,
    files(before,after){git.ancestor(before,after);return git.diff(before,after);} });
  return {actions,apps};
}

export function fourDigest(bundle) {
  return digest({actions:bundle.actions,apps:bundle.apps.map(r=>({scope:r.scope,id:r.id,conclusion:r.conclusion,summary_digest:r.summary_digest}))});
}

export function binding(value, now) {
  exact(value,"head tag until workflow_digest"); sha(value.head);
  requireValid(/^v[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9.-]+)?$/.test(value.tag) &&
    hex(value.workflow_digest) && time(value.until)>now && time(value.until)<=now+300000, "RELEASE_BINDING");
  return value;
}

export function challenge(attempt, phase, four="0".repeat(64), nonce=randomBytes(32).toString("hex")) {
  requireValid(id(attempt) && ["begin","complete"].includes(phase) && hex(nonce) && /^[a-f0-9]{64}$/.test(four) &&
    (phase!=="begin" || four==="0".repeat(64)), "RELEASE_CHALLENGE");
  return {attempt,phase,nonce,four_digest:four,name:`mrv1-${attempt}-${phase}-${nonce}-${four}`};
}

export function parseChallenge(name) {
  const m=/^mrv1-([1-9][0-9]*)-(begin|complete)-([a-f0-9]{64})-([a-f0-9]{64})$/.exec(name);
  requireValid(m,"RELEASE_CHALLENGE");
  return challenge(Number(m[1]),m[2],m[4],m[3]);
}

// This complete frame is the unit persisted by the holder's atomic switch.
// ready remains false until actual authority succeeds in this generation.
/** @param {any} pin @param {number} now @param {string} owner @param {any} [recovered] */
export function releaseGeneration(pin,now,owner,recovered=undefined) {
  binding(pin,now);
  return {owner,pin:structuredClone(pin),session:randomBytes(32).toString("hex"),opened:now,open:true,closed:false,ready:false,reporters:[],
    highest_attempt:recovered?.retry?.attempt??0,
    ...(recovered?{retry:recovered.retry,seen:{...recovered.seen},...(recovered.retry?{run_id:recovered.retry.run_id}:{})}:{})};
}

export async function checkRun(client, pin, runId, attempt, opened, now, cache={}, observed=undefined) {
  const key=digest([pin.head,pin.workflow_digest]);
  const repo=await client.get("");
  requireValid(repo.id===repoId && repo.full_name==="quboqin/multica" && repo.private===false && repo.default_branch==="qqb_main", "RELEASE_REPOSITORY");
  const run=observed??await client.get(`/actions/runs/${runId}`);
  if(!runState(run,pin,runId,attempt,opened,now))return run;
  const attempted=await client.get(`/actions/runs/${runId}/attempts/${attempt}`);
  requireValid(attempted.id===run.id && attempted.run_attempt===attempt && attempted.head_sha===pin.head &&
    attempted.event===run.event && attempted.path===run.path && attempted.status===run.status &&
    attempted.head_branch===run.head_branch && attempted.repository?.id===repoId && attempted.head_repository?.id===repoId &&
    attempted.workflow_id===run.workflow_id && attempted.conclusion===null &&
    restTime(attempted.run_started_at)===restTime(run.run_started_at), "RELEASE_ATTEMPT");
  const workflow=await client.get(`/actions/workflows/${run.workflow_id}`);
  requireValid(workflow.path===workflowPath && workflow.state==="active", "RELEASE_WORKFLOW");
  const source=cache[key]?.source??await client.get(`/contents/${workflowPath}?ref=${pin.head}`);
  requireValid(source.type==="file" && source.encoding==="base64" && typeof source.content==="string" &&
    digest(Buffer.from(source.content.replace(/\n/g,""),"base64"))===pin.workflow_digest, "RELEASE_WORKFLOW");
  let object=(await client.get(`/git/ref/tags/${pin.tag}`)).object;
  for(let n=0;object?.type==="tag" && n<4;n++) object=(await client.get(`/git/tags/${sha(object.sha)}`)).object;
  requireValid(object?.type==="commit" && object.sha===pin.head, "RELEASE_TAG");
  // Only bytes addressed by the fixed commit are immutable. Repository and
  // workflow state, tag, attempt and artifacts remain fresh reads.
  cache[key]={source};
  return run;
}

/** @param {any[]} runs @param {any} expected @param {number} now @param {any} [begin] */
export function requireReceipt(runs, expected, now, begin=undefined) {
  const matches=runs.filter(r=>r.name===receiptName && r.external_id===digest(expected));
  requireValid(matches.length<=1,"RELEASE_CONFLICT");requireValid(matches.length===1,"RELEASE_RECEIPT_MISSING");
  const run=matches[0];
  requireValid(id(run.id) && run.app?.id===releaseAppId && run.head_sha===expected.head,"RELEASE_RECEIPT_SOURCE");
  if(["queued","in_progress"].includes(run.status) && run.conclusion===null)throw new Error("RELEASE_RECEIPT_MISSING");
  requireValid(run.status==="completed" && run.conclusion==="success","RELEASE_RECEIPT_SOURCE");
  const p=JSON.parse(run.output?.summary);
  exact(p,"schema check_run_id deployment repo_id ref head tag workflow_digest run_id attempt phase nonce artifact_id session_until four_digest session before checks witness issued_at expires_at");
  requireValid(p.schema===2 && p.check_run_id===run.id && Object.entries(expected).every(([k,v])=>p[k]===v) && p.repo_id===repoId && p.ref===branch &&
    hex(p.session) && sha(p.before)!==p.head && hex(p.four_digest) &&
    id(p.witness?.sequence) && hex(p.witness.head) && time(p.issued_at)<=now && now<time(p.expires_at) &&
    time(p.expires_at)<=Math.min(time(p.issued_at)+30000,time(p.session_until)) && Array.isArray(p.checks) && p.checks.length===2 &&
    p.checks.every((r,i)=>r.scope===["install","processtree"][i] && id(r.generation) && id(r.check_run_id) && hex(r.summary_digest) &&
      ["success","skipped"].includes(r.conclusion)), "RELEASE_RECEIPT");
  if (begin) requireValid(p.session===begin.session && p.before===begin.before &&
    digest(p.checks)===digest(begin.checks) && digest(p.witness)===digest(begin.witness) &&
    time(begin.expires_at)>now && p.nonce!==begin.nonce && p.artifact_id!==begin.artifact_id, "RELEASE_CHANGED");
  return p;
}

// Holder-owned state, not a saved permit supplied by an operator. Every verdict
// is computed here; the reporter is given only the digest of this stored row.
/** @param {any} io */
export function releaseBridge(io) {
  let busy=false,committing=false;const metadata={};
  const guard=()=>{io.guard();requireValid(io.state.open && !io.state.closed && io.now()<time(io.state.pin.until),"RELEASE_CLOSED");};
  const same=(a,b)=>digest(a.witness)===digest(b.witness) && digest(a.bundle.apps)===digest(b.bundle.apps) && fourDigest(a.bundle)===fourDigest(b.bundle);
  async function verify() {
    guard();const stamp=io.current();requireValid(hex(stamp),"RELEASE_AUTHORITY_UNAVAILABLE");
    const result=await io.verify(io.state.pin.head);guard();
    requireValid(io.current()===stamp && time(result.expires_at)>io.now(),"RELEASE_CHANGED");return {...result,stamp};
  }
  async function operation(role, method, args) {
    requireValid(["verifier","reporter"].includes(role),"ROLE");
    if(["record","creating","commit","decision"].includes(method)) {
      exact(args,method==="commit"?"id check_id":"id");
      requireValid(role==="reporter" && hex(args.id),"ROLE");guard();
      requireValid(io.state.ready===true,"RELEASE_NOT_READY");
      const row=io.state.pending;
      requireValid(row && digest(row.expected)===args.id && !io.state.published?.[args.id] &&
        time(row.proof.expires_at)>io.now(),"RELEASE_RECEIPT");
      requireValid(io.current()===row.checked.stamp,"RELEASE_CHANGED");
      if(method==="creating"){
        requireValid(!row.create_started && !row.decision,"RELEASE_CREATE_UNKNOWN");row.create_started=true;io.save();return row;
      }
      if(method==="commit"){
        requireValid(id(args.check_id) && !committing,"RELEASE_BUSY");committing=true;
        try {
          const observed=await io.lookup(row);requireValid(observed?.id===args.check_id,"RELEASE_CHECK_ID");
          checkReceiptRecord(row,observed);
          if(!row.decision){
            const latest=await verify();requireValid(same(latest,row.checked) && latest.stamp===row.checked.stamp,"RELEASE_CHANGED");
            guard();requireValid(time(row.proof.expires_at)>io.now(),"RELEASE_EXPIRED");
            row.proof={...row.proof,check_run_id:args.check_id};
            row.decision={check_id:args.check_id,summary_digest:digest(JSON.stringify(row.proof)),committed_at:utc(io.now()),stamp:latest.stamp};
            // The release decision is durable BEFORE any caller can complete
            // this exact Check. No later acknowledgement creates the verdict.
            io.save();
          }
          requireValid(row.decision.check_id===args.check_id,"RELEASE_CHECK_ID");return row;
        } finally {committing=false;}
      }
      if(method==="decision"){
        requireValid(row.decision,"RELEASE_UNCOMMITTED");
        row.completion_started=true;io.save();return row;
      }
      return row;
    }
    requireValid(role==="verifier" && !busy,"RELEASE_BUSY");busy=true;
    try {
      if(method==="open") {
        const pin=binding(args,io.now());requireValid(digest(pin)===digest(io.pin),"RELEASE_BINDING");
        if(!io.state.session){
          const inherited={retry:io.state.retry??null,seen:io.state.seen??{}};
          Object.assign(io.state,releaseGeneration(pin,io.now(),io.state.owner,inherited));io.save();
        }
        requireValid(io.state.open && !io.state.closed && io.state.ready===false && digest(io.state.pin)===digest(pin),"RELEASE_ONCE");
        const first=await verify();io.state.initial=first;io.state.ready=true;io.save();
        return {ready:true,head:pin.head,tag:pin.tag,until:pin.until};
      }
      requireValid(args?.constructor===Object && Object.keys(args).length===0,"FIELDS");
      if(method==="close"){io.guard();io.state.open=false;io.state.closed=true;io.state.closed_at=io.now();io.save();return {closed:true};}
      requireValid(io.state.ready===true,"RELEASE_NOT_READY");
      guard();
      requireValid(method==="poll","ROLE");
      const s=io.state,pin=s.pin;
      const bound=s.run_id??s.retry?.run_id;
      const runs=bound?[await io.publicApi.get(`/actions/runs/${bound}`)]:await pages(io.publicApi,`/actions/workflows/release.yml/runs?event=push&head_sha=${pin.head}`,"workflow_runs");
      if(bound)requireValid(runs.length===1 && runs[0].id===bound && runs[0].head_branch===pin.tag,"RELEASE_RUN");
      const candidates=runs.filter(r=>r.head_branch===pin.tag);
      requireValid(candidates.length<=1,"RELEASE_CONFLICT");
      if(!candidates.length)return {waiting:true};
      const run=candidates[0];
      const window=s.retry?.started_after??s.opened;
      requireValid(!s.retry?.run_id || s.retry.run_id===run.id,"RELEASE_RUN");
      runIdentity(run,pin,bound??run.id,run.run_attempt,io.now());
      requireValid(run.run_attempt>=(s.highest_attempt??0),"RELEASE_OLD_ATTEMPT");
      if(!s.run_id || run.run_attempt>(s.highest_attempt??0)){
        s.run_id=run.id;s.highest_attempt=run.run_attempt;io.save();
      }
      if(s.retry?.attempt && run.run_attempt<=s.retry.attempt){
        runIdentity(run,pin,bound,run.run_attempt,io.now());
        requireValid(run.run_attempt===s.retry.attempt && run.status==="completed" &&
          ["success","failure","cancelled","timed_out","action_required","neutral","skipped","stale"].includes(run.conclusion),"RELEASE_OLD_ATTEMPT");
        return {waiting:true}; // reconciled old terminal attempt; no receipt
      }
      const started=runState(run,pin,run.id,run.run_attempt,window,io.now());
      requireValid(!s.observed_attempt || run.run_attempt===s.observed_attempt,"RELEASE_NEW_SESSION_REQUIRED");
      if(!s.observed_attempt){s.run_id=run.id;s.observed_attempt=run.run_attempt;io.save();}
      if(!started)return {waiting:true};
      const artifacts=await pages(io.publicApi,`/actions/runs/${run.id}/artifacts`,"artifacts");
      const matches=artifacts.filter(a=>typeof a.name==="string" && a.name.startsWith(`mrv1-${run.run_attempt}-`));
      const phases=matches.map(a=>({a,c:parseChallenge(a.name)}));
      for(const phase of ["begin","complete"])requireValid(phases.filter(x=>x.c.phase===phase).length<=1,"RELEASE_CONFLICT");
      if(!s.attempt){s.attempt=run.run_attempt;io.save();}
      const phase=s.begin?"complete":"begin",item=phases.find(x=>x.c.phase===phase);
      if(!item)return {waiting:true};
      await checkRun(io.publicApi,pin,run.id,run.run_attempt,window,io.now(),metadata,run);
      const {a,c}=item;
      requireValid(a.expired===false && a.size_in_bytes>0 && a.size_in_bytes<=16384 &&
        a.workflow_run?.id===run.id && a.workflow_run.repository_id===repoId && a.workflow_run.head_sha===pin.head &&
        notBefore(a.created_at,Math.max(window,restTime(run.run_started_at))) && restTime(a.created_at)<=io.now() &&
        restTime(a.expires_at)>io.now(),"RELEASE_ARTIFACT");
      if(s.complete) return {complete:true};
      const checked=await verify();
      requireValid(same(checked,s.initial) && !s.seen?.[c.nonce],"RELEASE_CHANGED");
      if(s.begin)requireValid(same(checked,s.begin.checked) && time(s.begin.proof.expires_at)>io.now() && c.nonce!==s.begin.proof.nonce &&
        a.id>s.begin.proof.artifact_id && notBefore(a.created_at,time(s.begin.proof.issued_at)) && c.four_digest===fourDigest(checked.bundle),"RELEASE_CHANGED");
      const expected={deployment:io.deployment,repo_id:repoId,ref:branch,head:pin.head,tag:pin.tag,workflow_digest:pin.workflow_digest,
        run_id:run.id,attempt:run.run_attempt,phase,nonce:c.nonce,artifact_id:a.id,session_until:pin.until};
      const proof={schema:2,...expected,four_digest:fourDigest(checked.bundle),session:s.session,before:checked.bundle.apps[0].before,
        checks:checked.bundle.apps.map(r=>({scope:r.scope,generation:r.generation,check_run_id:r.id,conclusion:r.conclusion,summary_digest:r.summary_digest})),
        witness:checked.witness,issued_at:utc(io.now()),expires_at:utc(Math.min(time(checked.expires_at),time(pin.until),s.begin?time(s.begin.proof.expires_at):Infinity))};
      const row={expected,proof,queued_summary:JSON.stringify(proof),checked};s.pending=row;s.seen??={};s.seen[c.nonce]=a.id;io.save();
      await io.report(digest(expected));
      requireValid(row.decision,"RELEASE_UNCOMMITTED");
      const observed=await io.lookup(row);checkReceiptRecord(row,observed,true);
      s.published??={};s.published[digest(expected)]=true;s[phase]=row;s.pending=null;io.save();
      guard();requireValid(io.current()===checked.stamp && time(row.proof.expires_at)>io.now(),"RELEASE_CHANGED");
      if(phase==="complete"){s.closed=true;s.open=false;s.closed_at=io.now();io.save();}
      return {phase,complete:phase==="complete"};
    } catch(error) {
      if(io.state.open){io.state.open=false;io.state.closed=true;io.state.closed_at=io.now();io.save();}throw error;
    } finally {busy=false;}
  }
  return operation;
}

export function checkReceiptRecord(row, run, completed=false) {
  requireValid(run && run.app?.id===releaseAppId && run.name===receiptName && run.head_sha===row.proof.head &&
    run.external_id===digest(row.expected) && id(run.id),"RELEASE_CHECK_ID");
  if(run.status==="completed"){
    requireValid(row.decision && row.decision.check_id===run.id && run.conclusion==="success" &&
      run.output?.summary===JSON.stringify(row.proof) && digest(run.output.summary)===row.decision.summary_digest,"RELEASE_UNCOMMITTED");
  }else requireValid(!completed && ["queued","in_progress"].includes(run.status) && run.conclusion===null &&
    run.output?.summary===row.queued_summary,"RELEASE_CHECK_PENDING");
  if(row.decision)requireValid(row.decision.check_id===run.id,"RELEASE_CHECK_ID");
  return run;
}

export async function lookupReceipt(client,row) {
  const matches=(await listRuns(client,row.proof.head)).filter(r=>r.name===receiptName && r.external_id===digest(row.expected));
  requireValid(matches.length<=1,"RELEASE_CONFLICT");return matches[0]??null;
}

// Called only by the protected new-generation entry after real process
// retirement, never by a tag reader. Keep old decisions and unresolved writes.
export async function recoverRelease(io, old, pin) {
  requireValid(old.pin && ["head","tag","workflow_digest"].every(k=>old.pin[k]===pin[k]),"RELEASE_BINDING");
  const retirement=await io.retired(old);
  const rows=[...new Map([old.pending,old.begin,old.complete].filter(Boolean).map(r=>[digest(r.expected),r])).values()];
  const outcomes=[];
  for(const row of rows){
    const observed=await io.lookup(row);
    if(!observed){requireValid(!row.create_started && !row.decision && !row.completion_started,"RELEASE_WRITE_UNKNOWN");outcomes.push({receipt:digest(row.expected),state:"not_started"});continue;}
    checkReceiptRecord(row,observed);
    requireValid(observed.status==="completed" || !row.completion_started,"RELEASE_WRITE_UNKNOWN");
    outcomes.push({receipt:digest(row.expected),id:observed.id,state:observed.status,summary_digest:digest(observed.output.summary)});
  }
  const records=[...(io.history??[]),old],ids=new Set(),attempts=[],seen={};let startedAfter=0;
  for(const record of records){
    requireValid(record.pin && ["head","tag","workflow_digest"].every(k=>record.pin[k]===pin[k]),"RELEASE_BINDING");
    const facts=[record.retry,{run_id:record.run_id,attempt:record.highest_attempt},{run_id:record.run_id,attempt:record.observed_attempt??record.attempt},
      ...[record.pending,record.begin,record.complete].filter(Boolean).map(r=>({run_id:r.expected.run_id,attempt:r.expected.attempt}))];
    for(const fact of facts.filter(Boolean))if(fact.run_id){
      requireValid(id(fact.run_id),"RELEASE_RUN");ids.add(fact.run_id);
      if(fact.attempt!==undefined){requireValid(id(fact.attempt),"RELEASE_OLD_ATTEMPT_UNKNOWN");attempts.push(fact.attempt);}
    }
    const ended=record.closed_at??0,inherited=record.retry?.started_after??0;
    requireValid([record.opened,ended,inherited].every(t=>Number.isSafeInteger(t) && t>=0),"RELEASE_TIME");
    const since=Math.max(record.opened,ended);
    startedAfter=Math.max(startedAfter,inherited,since);
    for(const [nonce,artifact] of Object.entries(record.seen??{})){
      requireValid(seen[nonce]===undefined || seen[nonce]===artifact,"RELEASE_CONFLICT");seen[nonce]=artifact;
    }
  }
  requireValid(ids.size<=1,"RELEASE_CONFLICT");
  const runId=[...ids][0],attempt=Math.max(0,...attempts);
  requireValid(!runId || id(attempt),"RELEASE_OLD_ATTEMPT_UNKNOWN");
  return {retirement,outcomes,retry:runId?{run_id:runId,attempt,started_after:startedAfter}:null,seen};
}

export async function publishReceipt(services, authority, receiptId) {
  // Only the holder's fixed record endpoint can supply a success payload.
  const invoke=(method,args={})=>authority({operation:"release",method,args:{id:receiptId,...args}});
  let row=await invoke("record");
  requireValid(digest(row.expected)===receiptId,"RELEASE_RECEIPT");
  requireValid(services.github.write,"NO_REPORTER");services.guard();
  let observed=await lookupReceipt(services.github,row);
  if(!observed){
    requireValid(!row.create_started,"RELEASE_CREATE_UNKNOWN");row=await invoke("creating");services.guard();
    try{await services.github.write("/check-runs","POST",{name:receiptName,head_sha:row.proof.head,external_id:receiptId,
      status:"queued",output:{title:"Release authority pending",summary:row.queued_summary}});}catch{/* Reconcile this create only; never POST twice. */}
    observed=await lookupReceipt(services.github,row);requireValid(observed,"RELEASE_CREATE_UNKNOWN");
  }
  checkReceiptRecord(row,observed);
  row=await invoke("commit",{check_id:observed.id});
  if(observed.status!=="completed"){
    row=await invoke("decision");services.guard();
    try{await services.github.write(`/check-runs/${row.decision.check_id}`,"PATCH",{status:"completed",conclusion:"success",
      started_at:row.proof.issued_at,completed_at:utc(services.now()),output:{title:"Current release authority",summary:JSON.stringify(row.proof)}});}
    catch{/* Only the original ID may now resolve the write outcome. */}
  }
  const actual=await services.github.get(`/check-runs/${row.decision.check_id}`);
  checkReceiptRecord(row,actual,true);
  return requireReceipt(await listRuns(services.github,row.proof.head),row.expected,services.now());
}

export async function runReleaseSession(services, args, publicApi=publicReader(), pause=ms=>new Promise(resolve=>setTimeout(resolve,ms))) {
  requireValid(args.length===3,"RELEASE_BINDING");
  const [head,tag,until]=args;sha(head);
  const source=await publicApi.get(`/contents/${workflowPath}?ref=${head}`);
  requireValid(source.encoding==="base64" && typeof source.content==="string","RELEASE_WORKFLOW");
  const pin=binding({head,tag,until,workflow_digest:digest(Buffer.from(source.content.replace(/\n/g,""),"base64"))},services.now());
  // The pre-tag verifier itself uses its real services in this process. The
  // holder subsequently repeats it independently before granting the session.
  await verifyCurrentPush(services,head,async()=>
    (await readFour(services.github,publicApi,services.git,head,services.now())).apps);
  const invoke=(method,args={})=>services.authority({operation:"release",method,args});
  const ready=await invoke("open",pin);console.log(JSON.stringify(ready));
  try {
    while(services.now()<time(until)){
      services.guard();const result=await invoke("poll");if(result.complete)return result;
      await pause(Math.min(10000,time(until)-services.now()));
    }
    throw new Error("RELEASE_TIMEOUT");
  } finally {await invoke("close");}
}
