// Public challenge transport only. Approval is computed inside the holder;
// neither artifact contents nor an Actions input can supply a verdict.
import { randomBytes } from "node:crypto";
import { listRuns } from "./checks.mjs";
import { requirePushChecks, releaseAppId, verifyCurrentPush } from "./release.mjs";
import { branch, digest, exact, hex, id, repoId, requireValid, sha, time, utc } from "./policy.mjs";

export const receiptName = "mac-release-authority-v1"; // deliberately not Required
export const workflowPath = ".github/workflows/release.yml";
const root = "https://api.github.com/repos/quboqin/multica";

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

export async function checkRun(client, pin, runId, attempt, opened, now) {
  const repo=await client.get("");
  requireValid(repo.id===repoId && repo.full_name==="quboqin/multica" && repo.private===false && repo.default_branch==="qqb_main", "RELEASE_REPOSITORY");
  const run=await client.get(`/actions/runs/${runId}`);
  requireValid(run.id===runId && run.run_attempt===attempt && run.event==="push" && run.head_sha===pin.head &&
    run.head_branch===pin.tag && run.path===workflowPath && run.repository?.id===repoId &&
    run.head_repository?.id===repoId && run.status==="in_progress" && run.conclusion===null &&
    time(run.created_at)>=opened && time(run.created_at)<=time(run.run_started_at) && time(run.run_started_at)<=now && id(run.workflow_id), "RELEASE_RUN");
  const attempted=await client.get(`/actions/runs/${runId}/attempts/${attempt}`);
  requireValid(attempted.id===run.id && attempted.run_attempt===attempt && attempted.head_sha===pin.head &&
    attempted.event===run.event && attempted.path===run.path && attempted.status===run.status &&
    attempted.head_branch===run.head_branch && attempted.repository?.id===repoId && attempted.head_repository?.id===repoId &&
    attempted.workflow_id===run.workflow_id && attempted.conclusion===null, "RELEASE_ATTEMPT");
  const workflow=await client.get(`/actions/workflows/${run.workflow_id}`);
  requireValid(workflow.path===workflowPath && workflow.state==="active", "RELEASE_WORKFLOW");
  const source=await client.get(`/contents/${workflowPath}?ref=${pin.head}`);
  requireValid(source.type==="file" && source.encoding==="base64" && typeof source.content==="string" &&
    digest(Buffer.from(source.content.replace(/\n/g,""),"base64"))===pin.workflow_digest, "RELEASE_WORKFLOW");
  let object=(await client.get(`/git/ref/tags/${pin.tag}`)).object;
  for(let n=0;object?.type==="tag" && n<4;n++) object=(await client.get(`/git/tags/${sha(object.sha)}`)).object;
  requireValid(object?.type==="commit" && object.sha===pin.head, "RELEASE_TAG");
  return run;
}

/** @param {any[]} runs @param {any} expected @param {number} now @param {any} [begin] */
export function requireReceipt(runs, expected, now, begin=undefined) {
  const matches=runs.filter(r=>r.name===receiptName && r.external_id===digest(expected));
  requireValid(matches.length===1,"RELEASE_RECEIPT_MISSING");
  const run=matches[0];
  requireValid(run.app?.id===releaseAppId && run.head_sha===expected.head && run.status==="completed" && run.conclusion==="success", "RELEASE_RECEIPT_SOURCE");
  const p=JSON.parse(run.output?.summary);
  exact(p,"schema deployment repo_id ref head tag workflow_digest run_id attempt phase nonce artifact_id four_digest session before checks witness issued_at expires_at");
  requireValid(p.schema===1 && Object.entries(expected).every(([k,v])=>p[k]===v) && p.repo_id===repoId && p.ref===branch &&
    hex(p.session) && sha(p.before)!==p.head && hex(p.four_digest) &&
    id(p.witness?.sequence) && hex(p.witness.head) && time(p.issued_at)<=now && now<time(p.expires_at) &&
    time(p.expires_at)<=time(p.issued_at)+30000 && Array.isArray(p.checks) && p.checks.length===2 &&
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
  let busy=false;
  const guard=()=>{io.guard();requireValid(io.state.open && !io.state.closed && io.now()<time(io.state.pin.until),"RELEASE_CLOSED");};
  const same=(a,b)=>digest(a.witness)===digest(b.witness) && digest(a.bundle.apps)===digest(b.bundle.apps) && fourDigest(a.bundle)===fourDigest(b.bundle);
  async function verify() {
    guard();const stamp=io.current();requireValid(hex(stamp),"RELEASE_AUTHORITY_UNAVAILABLE");
    const result=await io.verify(io.state.pin.head);guard();
    requireValid(io.current()===stamp && time(result.expires_at)>io.now(),"RELEASE_CHANGED");return {...result,stamp};
  }
  async function operation(role, method, args) {
    requireValid(["verifier","reporter"].includes(role),"ROLE");
    if(method==="record") {
      exact(args,"id");
      requireValid(role==="reporter" && hex(args.id),"ROLE");guard();
      const row=io.state.pending;
      requireValid(row && digest(row.expected)===args.id && !io.state.published?.[args.id] &&
        time(row.proof.expires_at)>io.now(),"RELEASE_RECEIPT");
      requireValid(io.current()===row.checked.stamp,"RELEASE_CHANGED");
      return row;
    }
    requireValid(role==="verifier" && !busy,"RELEASE_BUSY");busy=true;
    try {
      if(method==="open") {
        requireValid(!io.state.open,"RELEASE_ONCE");
        const pin=binding(args,io.now());requireValid(digest(pin)===digest(io.pin),"RELEASE_BINDING");
        Object.assign(io.state,{open:true,pin,opened:io.now(),session:randomBytes(32).toString("hex")});io.save();
        const first=await verify();io.state.initial=first;io.save();
        return {ready:true,head:pin.head,tag:pin.tag,until:pin.until};
      }
      requireValid(args?.constructor===Object && Object.keys(args).length===0,"FIELDS");
      if(method==="close"){io.guard();io.state.closed=true;io.save();return {closed:true};}
      guard();
      requireValid(method==="poll","ROLE");
      const s=io.state,pin=s.pin;
      const runs=await pages(io.publicApi,`/actions/workflows/release.yml/runs?event=push&head_sha=${pin.head}`,"workflow_runs");
      const candidates=runs.filter(r=>r.head_branch===pin.tag && time(r.created_at)>=s.opened);
      requireValid(candidates.length<=1,"RELEASE_CONFLICT");
      if(!candidates.length)return {waiting:true};
      const run=candidates[0];await checkRun(io.publicApi,pin,run.id,run.run_attempt,s.opened,io.now());
      const artifacts=await pages(io.publicApi,`/actions/runs/${run.id}/artifacts`,"artifacts");
      const matches=artifacts.filter(a=>typeof a.name==="string" && a.name.startsWith(`mrv1-${run.run_attempt}-`));
      const phases=matches.map(a=>({a,c:parseChallenge(a.name)}));
      for(const phase of ["begin","complete"])requireValid(phases.filter(x=>x.c.phase===phase).length<=1,"RELEASE_CONFLICT");
      if(s.attempt!==run.run_attempt){s.attempt=run.run_attempt;s.begin=null;s.complete=null;io.save();}
      const phase=s.begin?"complete":"begin",item=phases.find(x=>x.c.phase===phase);
      if(!item)return {waiting:true};
      const {a,c}=item;
      requireValid(a.expired===false && a.size_in_bytes>0 && a.size_in_bytes<=16384 &&
        a.workflow_run?.id===run.id && a.workflow_run.repository_id===repoId && a.workflow_run.head_sha===pin.head &&
        time(a.created_at)>=Math.max(s.opened,time(run.run_started_at)) && time(a.created_at)<=io.now() &&
        time(a.expires_at)>io.now(),"RELEASE_ARTIFACT");
      if(s.complete) return {complete:true};
      const checked=await verify();
      requireValid(same(checked,s.initial) && !s.seen?.[c.nonce],"RELEASE_CHANGED");
      if(s.begin)requireValid(same(checked,s.begin.checked) && time(s.begin.proof.expires_at)>io.now() && c.nonce!==s.begin.proof.nonce &&
        time(a.created_at)>=time(s.begin.proof.issued_at) && c.four_digest===fourDigest(checked.bundle),"RELEASE_CHANGED");
      const expected={deployment:io.deployment,repo_id:repoId,ref:branch,head:pin.head,tag:pin.tag,workflow_digest:pin.workflow_digest,
        run_id:run.id,attempt:run.run_attempt,phase,nonce:c.nonce,artifact_id:a.id};
      const proof={schema:1,...expected,four_digest:fourDigest(checked.bundle),session:s.session,before:checked.bundle.apps[0].before,
        checks:checked.bundle.apps.map(r=>({scope:r.scope,generation:r.generation,check_run_id:r.id,conclusion:r.conclusion,summary_digest:r.summary_digest})),
        witness:checked.witness,issued_at:utc(io.now()),expires_at:utc(Math.min(time(checked.expires_at),time(pin.until),s.begin?time(s.begin.proof.expires_at):Infinity))};
      const row={expected,proof,checked};s.pending=row;s.seen??={};s.seen[c.nonce]=a.id;io.save();
      await io.report(digest(expected));
      guard();requireValid(io.current()===checked.stamp && time(proof.expires_at)>io.now(),"RELEASE_CHANGED");
      s.published??={};s.published[digest(expected)]=true;s[phase]=row;s.pending=null;io.save();
      if(phase==="complete"){s.closed=true;io.save();}
      return {phase,complete:phase==="complete"};
    } catch(error) {
      if(io.state.open){io.state.closed=true;io.save();}throw error;
    } finally {busy=false;}
  }
  return operation;
}

export async function publishReceipt(services, authority, receiptId) {
  // Only the holder's fixed record endpoint can supply a success payload.
  const row=await authority({operation:"release",method:"record",args:{id:receiptId}});
  requireValid(digest(row.expected)===receiptId,"RELEASE_RECEIPT");
  requireValid(services.github.write,"NO_REPORTER");services.guard();
  const prior=(await listRuns(services.github,row.proof.head)).filter(r=>r.name===receiptName && r.external_id===receiptId);
  requireValid(prior.length===0,"RELEASE_REPLAY");
  const fresh=await authority({operation:"release",method:"record",args:{id:receiptId}});
  requireValid(digest(fresh)===digest(row),"RELEASE_CHANGED");services.guard();
  await services.github.write("/check-runs","POST",{name:receiptName,head_sha:row.proof.head,external_id:receiptId,
    status:"completed",conclusion:"success",started_at:row.proof.issued_at,completed_at:utc(services.now()),
    output:{title:"Current release authority",summary:JSON.stringify(row.proof)}});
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
