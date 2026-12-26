// Dedicated holder service. No private key, token or raw request is logged.
import { createServer } from "node:https";
import { createPrivateKey, createPublicKey, randomBytes, sign as edSign, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { authenticate, configCheck, digest, exact, hex, repoId, requireValid, time, utc } from "./policy.mjs";
import { authorizations, deliverySource, issueCheckpoint } from "./evidence.mjs";
import { github, listRuns, reportGate, verifyCandidate } from "./checks.mjs";
import { receive, inspect } from "./intake.mjs";
import { operatorPull, signed } from "./trust.mjs";
import { adoptionAuthority, approvedPlan, sourceBinding, adoptionFrontier, verifyMergedFinal, readAdoptions, checkAdoption } from "./adoption.mjs";
import { objects } from "./objects.mjs";
import { verifyCurrentPush } from "./release.mjs";
import { binding as releaseBinding, lookupReceipt, publicReader, pages, readFour, recoverRelease, releaseBridge, releaseGeneration } from "./release-bridge.mjs";

export function protectedBytes(path) {
  requireValid(realpathSync(path) === path, "PATH");
  for (let p = path;; p = dirname(p)) {
    const s = lstatSync(p); requireValid(s.uid === 0 && !(s.mode & 0o022) && !s.isSymbolicLink(), "OWNER");
    if (p === "/") break;
  }
  return readFileSync(path);
}

export function holder(config, io = {}) {
  const now = io.now ?? Date.now;
  const execute=io.execFile??execFileSync;
  const bytes = io.bytes ?? protectedBytes;
  const transport = io.fetch ?? fetch;
  const stateFile = join(config.directory, "holder.json");
  const state = io.state ?? JSON.parse(bytes(stateFile).toString());
  let storageUncertain = state.storage_uncertain === true;
  const storageReady = () => requireValid(!storageUncertain, "STORAGE_UNCERTAIN");
  const writeSnapshot = io.save ?? (() => {
    const temp = stateFile+"."+randomUUID(); const fd = openSync(temp, "wx", 0o600);
    try { writeFileSync(fd, JSON.stringify(state)); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temp, stateFile); const parent = openSync(config.directory, "r");
    try { fsyncSync(parent); } finally { closeSync(parent); }
  });
  const persist = () => {
    storageReady();
    try { writeSnapshot(); }
    catch(error) {
      // Rename may have succeeded. Never overwrite that authoritative file
      // using rolled-back memory; only restart/reload can resolve the result.
      storageUncertain = true; state.storage_uncertain = true;
      throw error;
    }
  };
  // Ingress capture is synchronous. Its archive/channel/inbox mutations share
  // the existing atomic holder snapshot, including all nested save requests.
  let receiving = false;
  const save = () => { storageReady(); if (!receiving) persist(); };
  const signing = (name) => createPrivateKey(bytes(config.private_keys[name]));
  const publicKeys = () => Object.fromEntries(Object.entries(config.private_keys).filter(([k]) => k !== "deployment")
    .map(([k]) => [k, createPublicKey(signing(k))]));
  const seal = (name, domain, record) => edSign(null, Buffer.from(domain+"\n"+JSON.stringify(record)), signing(name)).toString("hex");
  const enabled = () => {
    storageReady(); requireValid(config.state === "provisioned" && config.dispatch_enabled === true, "UNPROVISIONED"); configCheck(config.config);
    requireValid(digest(config.manifest?.adoption ?? null) === digest(config.config.adoption?.record ?? null) &&
      (!config.adoption_plan || config.manifest?.adoption), "ADOPTION_DEPLOYMENT");
    if (config.config.adoption) requireValid(config.config.app_id === 4739483 &&
      config.config.installation_id === 157022661, "ADOPTION_APP_IDENTITY");
  };
  const store = (name, initial) => {
    state[name] ??= initial;
    return { state: state[name], current: () => true, save };
  };
  const gate = reportGate(store("gate", {}), now);
  const keys = () => { const k = publicKeys(); return { control:k.control, channel:k.channel, witness:k.witness, webhook:bytes(config.webhook_secret) }; };
  const approvals = () => authorizations(store("approvals", {}), config.config, keys(), gate.registerRetry);
  const archive = { put: (id, raw) => { state.archive ??= {}; state.archive[id] = raw; save(); }, get: (id) => state.archive?.[id] };
  const channel = () => deliverySource({ config: config.config, keys: keys(), now, journal: store("deliveries", []),
    archive, approvals: approvals(), seal: (domain, record) => seal("channel", domain, record) });
  const rootCall = (role, operation, args) => JSON.parse(execute("/usr/bin/python3", ["-I", "-B", config.native_client, config.leases?.[role]??state.active.control],
    { input: JSON.stringify({ operation, args }), encoding: "utf8", maxBuffer: 1048576, timeout: 126000, stdio: ["pipe", "pipe", "ignore"] }));
  const journalKernel=packet=>JSON.parse(execute("/usr/bin/python3",["-I","-B","/Library/MulticaMac/native-helper.py","--journal"],{
    input:JSON.stringify({...packet,node_digest:config.manifest.node}),encoding:"utf8",timeout:1500,maxBuffer:16384,stdio:["pipe","pipe","ignore"]}));
  function journalOwner(role,name) {
    if(io.lock)return io.lock(role,name);
    const path=join(config.roles[role].directory,name+".json.lock");const st=lstatSync(path);
    requireValid(realpathSync(path)===path && st.uid===config.roles[role].uid && !(st.mode&0o077),"LOCK_OWNER");
    return JSON.parse(readFileSync(path,"utf8"));
  }
  function stopLease(active, stop) {
    requireValid(stop?.binding===active.binding && Number.isSafeInteger(stop.at) && time(active.token.issued_at)<=stop.at && stop.at<=now(),"FENCE");
    const causes=["WITHDRAWN","WITNESS","SUPERVISOR","MISSING","TIMEOUT","CANCELLED","AUTHORITY_UNAVAILABLE","ISOLATION","PREPARATION","CLEANUP","PASS","TEST"];
    requireValid(causes.includes(stop.cause),"FENCE");
    const normalized={binding:active.binding,cause:["ISOLATION","PREPARATION","CLEANUP","PASS","TEST"].includes(stop.cause)?"WITHDRAWN":stop.cause,at:stop.at};
    if(!active.fault||normalized.at<active.fault.at)active.fault=normalized;
    save();return active.fault;
  }
  function recoverLease(args) {
    const active=state.active;
    requireValid(active?.binding===args.binding && digest(args.token)===args.binding && digest(active.token)===args.binding,"LEASE");
    const stop=stopLease(active,args.stop);
    const left=stop.at+120000-now();requireValid(left>0,"CLEANUP_TIMEOUT");
    const programs=Object.fromEntries(["helper","supervisor","client"].map(name=>{
      const file="native-"+name+".py";const hash=config.manifest.native.files["/Library/MulticaMac/"+file];requireValid(hex(hash),"ARTIFACT");return [file,hash];
    }));
    const result=JSON.parse(execute("/usr/bin/python3",["-I","-B","/Library/MulticaMac/native-helper.py","--recover"],{
      input:JSON.stringify({token:active.token,stop,programs}),encoding:"utf8",timeout:left,maxBuffer:1048576,stdio:["pipe","pipe","ignore"]}));
    requireValid(result.binding===active.binding && digest(result.material.token)===active.binding,"BINDING");
    Object.assign(active,result.material,{phase:"prepared"});save();return result;
  }
  function witnessed(role, name = role) {
    const directory = config.roles[role].directory;
    let raw;
    if (io.record) raw = io.record(role, name);
    else {
      protectedBytes(dirname(directory)+"/deployment.json");
      const path = join(directory, name+".json");
      for (const item of [directory, path]) {
        const st = lstatSync(item);
        requireValid(realpathSync(item)===item && st.uid===config.roles[role].uid && !(st.mode & 0o077), "JOURNAL_OWNER");
      }
      raw = readFileSync(path,"utf8");
    }
    requireValid(state.heads?.[role]?.[name] === digest([name, raw]), "ROLLBACK");
    return JSON.parse(raw).state;
  }
  async function token(role, write = false) {
    enabled();
    requireValid(["controller", "reporter", "verifier"].includes(role) && (!write || role === "reporter" && config.check_writes_enabled === true), "ROLE");
    const requested=write?{metadata:"read",checks:"write"}:{metadata:"read",contents:"read",pull_requests:"read",checks:"read"};
    const result = await installationToken(requested);
    storageReady();return result.value.token;
  }
  async function installationToken(requested) {
    const seconds = Math.floor(now()/1000);
    const encode = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const unsigned = encode({alg:"RS256",typ:"JWT"})+"."+encode({iat:seconds-30,exp:seconds+300,iss:String(config.config.app_id)});
    const { sign } = await import("node:crypto");
    const jwt = unsigned+"."+sign("RSA-SHA256", Buffer.from(unsigned), createPrivateKey(bytes(config.app_private_key))).toString("base64url");
    const appGet = async path => {
      const response=await transport("https://api.github.com"+path,{redirect:"error",signal:AbortSignal.timeout(10000),
        headers:{Authorization:"Bearer "+jwt,Accept:"application/vnd.github+json"}});
      requireValid(response.ok,"APP_IDENTITY");return response.json();
    };
    const app=await appGet("/app");
    const installation=await appGet("/app/installations/"+config.config.installation_id);
    requireValid(app.id===config.config.app_id && installation.app_id===app.id && installation.id===config.config.installation_id &&
      installation.repository_selection==="selected" && installation.suspended_at===null && installation.account?.login==="quboqin" &&
      installation.permissions?.checks==="write" && installation.permissions?.contents==="read" &&
      installation.permissions?.pull_requests==="read","APP_IDENTITY");
    const granted={metadata:"read",contents:"read",pull_requests:"read",checks:"write"};
    requireValid(Object.keys(installation.permissions).length===4 && Object.entries(granted).every(([k,v])=>installation.permissions[k]===v) &&
      Array.isArray(installation.events) && JSON.stringify([...installation.events].sort())===JSON.stringify(["pull_request","push"]),"APP_SCOPE");
    const result = await transport("https://api.github.com/app/installations/"+config.config.installation_id+"/access_tokens", {
      method:"POST", redirect:"error", signal:AbortSignal.timeout(10000), headers:{Authorization:"Bearer "+jwt,Accept:"application/vnd.github+json","Content-Type":"application/json"},
      body:JSON.stringify({repository_ids:[repoId],permissions:requested}),
    });
    requireValid(result.ok, "TOKEN"); const value = await result.json();
    requireValid(typeof value.token === "string" && Date.parse(value.expires_at)>now()+60000 &&
      value.repository_selection === "selected" && value.repositories?.length === 1 && value.repositories[0].id === repoId, "TOKEN_SCOPE");
    requireValid(value.permissions && Object.keys(value.permissions).length===Object.keys(requested).length &&
      Object.entries(requested).every(([k,v])=>value.permissions[k]===v),"TOKEN_PERMISSIONS");
    const repositories=await transport("https://api.github.com/installation/repositories?per_page=100",{redirect:"error",signal:AbortSignal.timeout(10000),
      headers:{Authorization:"Bearer "+value.token,Accept:"application/vnd.github+json"}});
    requireValid(repositories.ok,"TOKEN_SCOPE");const scope=await repositories.json();
    requireValid(scope.total_count===1 && scope.repositories?.length===1 && scope.repositories[0].id===repoId &&
      scope.repositories[0].full_name==="quboqin/multica","TOKEN_SCOPE");
    return {app,installation,value};
  }
  async function verifyApp() {
    requireValid(config.state === "provisioned", "UNPROVISIONED");configCheck(config.config);
    // Fixed inspection purpose: never return the token or consult dispatch,
    // deployment signing keys, or the separate Checks write capability.
    const requested={metadata:"read"};
    const {app,installation,value}=await installationToken(requested);
    return {deployment:config.config.deployment,app_id:app.id,installation_id:installation.id,
      repository_id:repoId,repository:"quboqin/multica",permissions:installation.permissions,events:installation.events,
      token_permissions:requested,expires_at:value.expires_at,verified_at:utc(now())};
  }
  /** @param {string} role @param {string} action @param {string[]} args @param {any} [generation] */
  async function runRole(role, action, args, generation=undefined) {
    requireValid(role === "reporter" && ["report","release-receipt","adoption-receipt","adoption-withdraw"].includes(action) && args.length === 1 && hex(args[0]), "ROLE");
    const identity = config.roles[role];
    if(action==="release-receipt"){
      requireValid(generation && state.release===generation && !releaseGate(generation).sealed,"RELEASE_DRAINING");
    }
    const saveTracked=()=>generation?saveRelease(generation):save();
    /** @type {any} */ const tracked=action==="release-receipt"?{generation:generation.session,receipt:args[0],at:now(),closed:false,pid:null,instance:null}:null;
    if(tracked){generation.reporters??=[];generation.reporters.push(tracked);saveTracked();}
    const child = spawn("/Library/MulticaMac/node", ["/Library/MulticaMac/bootstrap.mjs",role,action,...args], {
      uid:identity.uid,gid:identity.gid,cwd:"/Library/MulticaMac",env:{PATH:"/usr/bin:/bin",LANG:"C",TZ:"UTC"},stdio:["ignore","pipe","ignore","pipe"],
    });
    return new Promise((resolve,reject) => {
      const output = /** @type {import("node:stream").Readable} */ (child.stdout);
      const control = /** @type {import("node:stream").Writable} */ (child.stdio[3]);
      let data="", granted=false, first;
      const fail = error => { first ??= error; child.kill("SIGTERM"); };
      const timer=setTimeout(()=>fail(new Error("REPORT_TIMEOUT")),30000);
      output.on("data",chunk=>{
        data+=chunk; if(Buffer.byteLength(data)>65536){fail(new Error("SIZE"));return;}
        const lf=data.indexOf("\n"); if(!granted && lf>=0){
          try {const request=JSON.parse(data.slice(0,lf)); data=data.slice(lf+1); const response=grant(request,role); control.end(JSON.stringify(response));granted=true;}
          catch(error){control.end();fail(error);}
        }
      });
      child.once("error",error=>{first??=error;});
      child.once("close",code=>{clearTimeout(timer);try{if(tracked){tracked.closed=true;tracked.closed_at=now();saveTracked();}if(first)throw first;requireValid(granted&&code===0,"REPORT");resolve(JSON.parse(data));}catch(error){reject(error);}});
      if(tracked){tracked.pid=child.pid;try{saveTracked();}catch(error){fail(error);}}
    });
  }
  function grant(request, expectedRole) {
    enabled(); const {role,nonce,actual,operation}=request;
    requireValid(role===expectedRole && hex(nonce) && !state.grants?.[nonce] && actual.uid===config.manifest.roles[role].uid &&
      actual.host===config.manifest.host && actual.node===config.manifest.node && actual.bootstrap===config.manifest.bootstrap &&
      actual.git===config.manifest.git && actual.adapter===config.manifest.adapter && digest(actual.modules)===digest(config.manifest.modules),"GRANT");
    const actions={intake:["init","accept"],mirror:["sync"],manager:["init","serve"],controller:["init","status","tick","audit","drain"],reporter:["init","report","release-receipt","adoption-receipt","adoption-withdraw"],verifier:["verify-push","release-session","release-retry","adoption-seal","adoption-publish","adoption-verify","adoption-ci","adoption-merge-ready"]};
    requireValid(actions[role]?.includes(operation?.action) && Array.isArray(operation.args) &&
      operation.args.every(a=>typeof a==="string"&&a.length<=128) && operation.args.length<=(["release-session","release-retry","adoption-ci"].includes(operation.action)?3:operation.action.startsWith("adoption-")?2:1),"OPERATION");
    if (role === "controller" && operation.action === "tick") adoptionSafety();
    if(["release-session","release-retry"].includes(operation.action)){
      const pin=releaseBinding(config.release,now());
      requireValid(JSON.stringify(operation.args)===JSON.stringify([pin.head,pin.tag,pin.until]),"RELEASE_BINDING");
    }
    if(operation.action==="release-receipt")requireValid(operation.args.length===1 && hex(operation.args[0]),"RELEASE_RECEIPT");
    const instance=config.manifest.native?journalKernel({action:"capture",pid:actual.pid,uid:actual.uid}):undefined;
    if(operation.action==="release-receipt"){
      const tracked=state.release?.reporters?.find(r=>r.pid===actual.pid && r.receipt===operation.args[0] && !r.closed);
      requireValid(tracked && instance && tracked.generation===state.release.session && !releaseGate(state.release).sealed,"RELEASE_REPORTER");tracked.instance=instance;
    }
    state.grants??={};state.grants[nonce]={role,operation,at:now(),instance};save();
    const record={role,nonce,active:true,valid_until:utc(now()+60000),manifest:config.manifest,operation,...(instance?{process:instance}:{})};
    return {record,signature:seal("deployment","deployment",record)};
  }
  async function rpc(role, operation, args) {
    enabled(); requireValid(Object.hasOwn(config.roles,role),"ROLE");
    if(operation==="open"){
      requireValid(hex(args.nonce) && args.role===role && args.deployment===config.config.deployment && state.grants?.[args.nonce]?.role===role &&
        !state.grants[args.nonce].opened && now()-state.grants[args.nonce].at<=60000,"GRANT");
      state.grants[args.nonce].opened=true;const id=randomBytes(32).toString("hex"); state.sessions??={};state.sessions[id]={role,active:true,instance:state.grants[args.nonce].instance,operation:state.grants[args.nonce].operation};save();return {id};
    }
    const maintenance=role==="manager"&&["head","commit","fault","fence","disarm","retirement","inventory","abort","recover"].includes(operation);
    requireValid(state.sessions?.[args.session]?.role===role && (state.sessions[args.session].active||maintenance),"SESSION");
    if(operation==="valid")return true;
    if(operation==="alert"){state.sessions[args.session].active=false;save();return true;}
    if(operation==="head")return state.heads?.[role]?.[args.name]??null;
    if(operation==="commit"){
      requireValid(args.name===role || role==="controller"&&args.name==="clock","PARTITION");
      state.heads??={};state.heads[role]??={};const body=JSON.parse(args.record);
      state.versions??={};state.versions[role]??={};
      requireValid((state.heads[role][args.name]??null)===args.previous && digest([args.name,args.record])===args.next &&
        body.previous===args.previous && body.version===(state.versions[role][args.name]??0)+1,"ROLLBACK");
      if(config.manifest.native){
        const owner=journalOwner(role,args.name);const instance=state.sessions[args.session].instance;
        requireValid(instance && owner.pid===instance.pid && typeof owner.id==="string" &&
          journalKernel({action:"retired",instance,uid:config.roles[role].uid})===false,"JOURNAL_INSTANCE");
        state.writers??={};state.writers[role]??={};state.writers[role][args.name]??={};
        state.writers[role][args.name][digest(owner.id)]={owner,instance,head:args.next,deployment:config.config.deployment};
      }
      if(role==="controller")for(const job of Object.values(body.state.jobs??{}))for(const entry of Object.values(job.history).flat()){
        if(entry.failureProof==="pending"){state.recovery??={};state.recovery[entry.plan.task_id]??=structuredClone(entry);}
      }
      state.versions[role][args.name]=body.version;
      state.heads[role][args.name]=args.next;save();return true;
    }
    if(operation==="retired"){
      requireValid(args.name===role || role==="controller"&&args.name==="clock","PARTITION");
      const row=state.writers?.[role]?.[args.name]?.[digest(args.owner?.id)];
      if(!row)return false;
      requireValid(row.deployment===config.config.deployment && digest(row.owner)===digest(args.owner) &&
        row.head===args.head && state.heads?.[role]?.[args.name]===args.head,"WRITER_BINDING");
      return journalKernel({action:"retired",instance:row.instance,uid:config.roles[role].uid})===true;
    }
    if(operation==="tokens")return {reader:["controller","reporter","verifier"].includes(role)?await token(role):undefined,
      writer:role==="reporter"?await token(role,true):undefined,webhook:role==="intake"?bytes(config.webhook_secret).toString("hex"):undefined,
      managerKey:["controller","manager"].includes(role)?bytes(config.manager_key).toString("hex"):undefined};
    if(operation==="gate"){
      const allowed=role==="reporter"?["status","candidate","freeze"]:role==="controller"?["status","candidate","begin","complete","freeze","retryPending"]:[];
      requireValid(allowed.includes(args.method),"ROLE");return gate[args.method](...args.args);
    }
    if(["header","highWater","delivery","capture","settle","read"].includes(operation)){
      requireValid((role==="intake"&&["header","capture","read"].includes(operation))||role==="controller"&&["delivery","highWater","settle"].includes(operation),"ROLE");
      if(operation==="read"){const value=state.inbox?.shift()??null;save();return value;}
      if(operation==="settle")return approvals().settle(...args.args);
      return channel()[operation](...args.args);
    }
    if(operation==="reporter"){requireValid(role==="controller","ROLE");return runRole("reporter","report",args.args);}
    if(operation==="source"){requireValid(role==="mirror","ROLE");return config.approved_mirror;}
    if(operation==="withdrawn"){requireValid(role==="manager","ROLE");return approvals().check(args.token);}
    if(operation==="available" || operation==="inventory"){requireValid(role==="manager","ROLE");return operation==="available"?!state.active:state.active?[state.active.resources]:[];}
    if(operation==="arm"){
      requireValid(role==="manager" && !state.active && !state.retired?.[args.binding] && args.binding===digest(args.token),"CLAIM");
      const approved=config.templates[args.token.command_id]; requireValid(approved,"COMMAND");
      const candidate=JSON.parse(bytes(approved)).candidate;
      requireValid(["tested_sha","tree","input_digest","command_id"].every(k=>args.token[k]===candidate[k]) &&
        candidate.tested_sha===config.approved_sha && now()<time(args.token.issued_at)+90000 && now()<time(args.token.expires_at),"APPROVAL");
      if (config.config.adoption) {
        adoptionSafety(); requireValid(!state.adoption?.revoked, "ADOPTION_REVOKED");
        const p = approvedPlan(config.adoption_plan, keys().control, now());
        requireValid(p.deployment === config.config.deployment &&
          digest(config.manifest.adoption) === digest({ executed_sha: p.executed_sha, nodes: p.nodes }), "ADOPTION_PLAN_BINDING");
        requireValid(args.token.tested_sha === p.executed_sha && args.token.tree === p.tree && args.token.input_digest === p.input_digest,
          "ADOPTION_EXECUTION_SUBJECT");
        const job = witnessed("controller").jobs[args.token.candidate_key];
        const binding = sourceBinding(job, state.archive?.[job?.delivery], config.config, keys(), p);
        const fresh = await inspect(job.request, { config: config.config,
          github: github(await token("verifier"), undefined, transport),
          git: objects(JSON.parse(bytes("/Library/MulticaMac/connections/verifier.json")).public.mirror) });
        requireValid(fresh.key === job.key && digest(fresh.candidate) === binding.candidate_digest &&
          job.history[args.token.command_id === "install-v1" ? "install" : "processtree"].at(-1).plan.task_id === args.token.task_id,
          "ADOPTION_SOURCE_INTENT");
        requireValid(!state.adoption_source || digest(state.adoption_source) === digest(binding), "ADOPTION_SOURCE_INTENT");
        // No external wait between this authenticated ingress scan and claim.
        adoptionSafety(); requireValid(!state.adoption?.revoked, "ADOPTION_REVOKED");
        const at = now(); approvedPlan(config.adoption_plan, keys().control, at);
        requireValid(!state.active && !state.retired?.[args.binding] &&
          at < time(args.token.issued_at) + 90000 && at < time(args.token.expires_at), "CLAIM");
        state.adoption_source = binding;
        state.adoption_executions ??= {};
        requireValid(!state.adoption_executions[args.token.command_id], "ADOPTION_SINGLE_EXECUTION");
        state.adoption_executions[args.token.command_id] = args.binding; save();
      }
      state.active={binding:args.binding,token:args.token,approved,phase:"reserved"};save();return true;
    }
    if(operation==="prepare"){
      requireValid(role==="manager"&&state.active?.binding===args.binding&&!state.active.control&&!state.active.fault,"CLAIM");
      const {token,approved}=state.active;
      state.active.phase="preparing";save();
      const material=JSON.parse(execute("/usr/bin/python3",["-I","-B",config.prepare,approved],{input:JSON.stringify(token),encoding:"utf8",timeout:24000,stdio:["pipe","pipe","ignore"]}));
      state.active={...material,binding:args.binding,phase:"prepared"};config.leases={manager:material.control};save();return material;
    }
    if(operation==="recover"){requireValid(role==="manager","ROLE");return recoverLease(args);}
    if(operation==="abort"){
      requireValid(role==="manager" && state.active?.binding===args.binding && digest(args.token)===args.binding,"LEASE");
      const active=state.active;const stop=stopLease(active,args.stop);
      if(active.phase==="reserved"){
        state.retired??={};state.retired[args.binding]={...stop,never_claimed:true};state.active=null;save();
        return {binding:args.binding,never_claimed:true};
      }
      if(active.control)return {material:active};
      const recovered=recoverLease({...args,token:active.token,stop});return {material:recovered.material};
    }
    if(["fault","leaseValid","renew","fence","disarm","retirement"].includes(operation)){
      requireValid(role==="manager","ROLE");
      if(!state.active && state.retired?.[args.binding]){
        if(operation==="fault")return {binding:args.binding,cause:state.retired[args.binding].cause,at:state.retired[args.binding].at??state.retired[args.binding].revoked_at};
        if(operation==="disarm")return true;
      }
      requireValid(state.active?.binding===args.binding,"LEASE");
      if(!state.active.control){
        if(operation==="fence")stopLease(state.active,{binding:args.binding,cause:args.cause??"WITHDRAWN",at:args.at??now()});
        save();if(operation==="fault")return state.active.fault??null;
        if(operation==="leaseValid"||operation==="renew")return !state.active.fault&&now()<time(state.active.token.issued_at)+90000;
        throw new Error("UNPREPARED");
      }
      if(operation==="fault"){
        const fault=rootCall("manager","fault",{});const recorded=state.active.fault;
        return recorded && (!fault || recorded.at<=fault.at)?recorded:fault;
      }
      if(state.active.fault && ["leaseValid","renew"].includes(operation))return false;
      if(operation==="leaseValid" || operation==="renew")return rootCall("manager","fault",{})===null;
      if(operation==="fence"){
        const stop=stopLease(state.active,{binding:args.binding,cause:args.cause??"WITHDRAWN",at:args.at??now()});
        try{return rootCall("manager","revoke",{stop});}
        catch{recoverLease({binding:args.binding,token:state.active.token,stop});return state.active.fault;}
      }
      // Each root read checks the locked completion record and failure marker,
      // then independently scans the identity. Compare stable facts (the read
      // timestamps differ); neither a single read nor disarm's caller can
      // release the reservation on a partial or failed publication.
      const first=rootCall("manager","retirement",{}),retired=rootCall("manager","retirement",{});
      const facts=record=>Object.fromEntries(Object.entries(record).filter(([key])=>key!=="verified_at"));
      requireValid(first.binding===args.binding && retired.binding===args.binding &&
        digest(facts(first))===digest(facts(retired)) && retired.service_removed===true && retired.next_clean===true &&
        Number.isSafeInteger(first.verified_at) && Number.isSafeInteger(retired.verified_at) &&
        retired.revoked_at<=first.verified_at && first.verified_at<=retired.verified_at && retired.verified_at<=now() &&
        now()<=retired.revoked_at+120000,"CLEANUP");
      if(operation==="retirement")return retired;
      const active=state.active,prior=state.retired?.[args.binding];
      state.retired??={};state.retired[args.binding]=retired;state.active=null;
      try{save();}catch(error){
        state.active=active;
        if(prior===undefined)delete state.retired[args.binding];else state.retired[args.binding]=prior;
        throw error;
      }
      return true;
    }
    if(operation==="authority"){
      requireValid(["controller","reporter","verifier"].includes(role),"ROLE");
      const request=args.args[0];
      if(request.operation==="release")return releaseOperation(role,request,args.session);
      if(request.operation==="adoption")return adoptionOperation(role,request,args.session);
      const ledger=witnessed("controller");
      const manager=witnessed("manager");const api=github(await token("verifier"));
      const runs=await listRuns(api,config.approved_sha);const byTask=new Map(runs.filter(r=>r.app.id===config.config.app_id).map(r=>[r.external_id,r]));
      const rows=Object.values(ledger.jobs);
      const measures=new Map();for(const job of rows)for(const entry of Object.values(job.history).flat()){
        const row=manager.tasks[entry.plan.task_id];if(!row)continue;
        measures.set(entry.plan.task_id,{token:row.token,reply:{binding:row.binding,state:entry.result?.reason==="PASS"?"finished":"destroyed",
          first_reason:row.reason,fault:row.fault,revoked_at:row.revoked_at,isolation:row.proof,inventory:row.inventory,cleanup:row.cleanup,receipt:row.receipt,
          observation:row.observation,started_at:row.started_at,finished_at:row.finished_at}});
      }
      return issueCheckpoint(request,{config:config.config,keys:keys(),now,origin:config.origin,channel:channel(),approvals:approvals(),measures,
        proposal:r=>rows.find(j=>r.purpose==="audit"?j.key===r.target:r.purpose==="release"?j.request.event==="push"&&j.request.tested_sha===r.target:Object.values(j.history).flat().some(e=>e.plan.task_id===r.target)),
        reports:{status:gate.status,get:task=>{const r=byTask.get(task);return r?{id:r.id,app:r.app.id,name:r.name,sha:r.head_sha,task_id:r.external_id,status:r.status,conclusion:r.conclusion,summary:digest(r.output.summary)}:undefined;}},
        applied:()=>witnessed("controller"),recovery:task=>{const pending=state.recovery?.[task];if(pending)return structuredClone(pending);requireValid(!rows.some(j=>Object.values(j.history).flat().some(e=>e.plan.task_id===task&&e.failureProof!==undefined)),"RECOVERY_UNAVAILABLE");return null;},
        fault:binding=>{const r=state.retired?.[binding];return r?{binding,cause:r.cause,at:r.revoked_at}:undefined;},
        schedule:()=>undefined,seal:(domain,record)=>seal("witness",domain,record)});
    }
    throw new Error("OPERATION");
  }
  // Local safety runs before any token or public reporter IO. The original
  // signed delivery stream remains authoritative even after a PR is reopened.
  function adoptionSafety() {
    if (!config.config.adoption) return;
    const p = approvedPlan(config.adoption_plan, keys().control,
      Math.min(now(), time(config.adoption_plan.record.expires_at) - 1));
    const a = store("adoption", {}).state, origin = time(p.approved_at);
    for (let n = 1; n <= channel().highWater(); n++) {
      const { record } = channel().header(n);
      if (time(record.captured_at) < origin || record.event !== "pull_request") continue;
      const original = channel().delivery(n), envelope = archive.get(record.delivery);
      const raw = JSON.parse(Buffer.from(envelope.body, "base64"));
      if (raw.number !== 42) continue;
      const pull = raw.pull_request, planned = [p.executed_sha, ...p.nodes].includes(pull.head.sha);
      const bound = pull.base.sha === p.base_sha && pull.base.ref === "qqb_main" &&
        pull.head.repo?.id === repoId && "refs/heads/" + pull.head.ref === p.source_ref;
      const ended = raw.action === "closed" && !(pull.merged === true && pull.head.sha === p.nodes[2] && bound);
      if (!bound || !planned || ended) {
        a.termination ??= { plan_digest: digest(p), delivery: record.delivery, sequence: record.sequence,
          request_digest: digest(original.request), header: digest(record), reason: "PR_TERMINATED" };
      }
    }
    const expired = now() >= time(p.expires_at) || Object.values(a.rows ?? {}).some(r => !r.ci && now() >= time(r.proof.expires_at));
    if ((a.termination || expired) && !a.revoked) { a.revoked = true; a.stopped_at = utc(now()); save(); }
  }
  let adoptionBusy = false;
  async function adoptionOperation(role, request, session) {
    adoptionSafety();
    if (!request.method.startsWith("withdraw") && request.method !== "expire")
      requireValid(!state.adoption?.revoked, "ADOPTION_REVOKED");
    if (request.method === "expire") requireValid(role === "controller", "ROLE");
    if (request.method === "route") {
      requireValid(["controller", "verifier"].includes(role), "ROLE");
      exact(request.args, "subject event"); requireValid(request.args.event === "push", "ADOPTION_EVENT");
      const pr = await github(await token("verifier"), undefined, transport).get("/pulls/42");
      requireValid(["open", "closed"].includes(pr.state) && typeof pr.merged === "boolean", "ADOPTION_ROUTE_UNKNOWN");
      return pr.state === "closed" && pr.merged && pr.merge_commit_sha === request.args.subject;
    }
    if (role !== "reporter") { requireValid(!adoptionBusy, "ADOPTION_BUSY"); adoptionBusy = true; }
    try {
      const result = await adoptionRequest(role, request, session);
      if (request.method === "observe" && request.args.request.event === "push") {
        const record = { schema: 1, deployment: config.config.deployment, before: request.args.request.before,
          after: request.args.request.tested_sha, delivery: request.args.delivery,
          request_digest: digest(request.args.request), observation_digest: digest(result) };
        return { ...result, transfer: { record, signature: seal("witness", "adoption-transfer", record) } };
      }
      return result;
    }
    finally { if (role !== "reporter") adoptionBusy = false; }
  }
  async function adoptionRequest(role, request, session) {
    storageReady();
    requireValid(config.config.adoption && digest(config.manifest.adoption) === digest(config.config.adoption.record), "ADOPTION_UNPROVISIONED");
    const negative = request.method.startsWith("withdraw") || request.method === "expire";
    const at = negative ? Math.min(now(), time(config.adoption_plan.record.expires_at) - 1) : now();
    const p = approvedPlan(config.adoption_plan, keys().control, at);
    requireValid(digest(config.manifest.adoption) === digest({ executed_sha: p.executed_sha, nodes: p.nodes }), "ADOPTION_PLAN_BINDING");
    requireValid(p.deployment === config.config.deployment && p.executed_sha === config.approved_sha, "ADOPTION_DEPLOYMENT");
    const connection = JSON.parse(bytes("/Library/MulticaMac/connections/verifier.json"));
    requireValid(connection.enabled === true && connection.role === "verifier" &&
      connection.deployment === p.deployment, "ADOPTION_UNPROVISIONED");
    const api = github(await token("verifier"), undefined, transport), git = objects(connection.public.mirror);
    const ledger = () => witnessed("controller");
    const guard = () => {
      enabled(); requireValid(state.sessions[session]?.active, "SESSION");
      adoptionSafety();
      if (!negative) requireValid(!state.adoption?.revoked, "ADOPTION_REVOKED");
    };
    const approval = (subject, event) => {
      const targets = config.adoption_targets_path ? JSON.parse(bytes(config.adoption_targets_path)) : config.adoption_targets;
      const envelope = targets?.[subject + ":" + event];
      requireValid(envelope, "ADOPTION_TARGET_APPROVAL_MISSING");
      signed(keys().control, "adoption-target", envelope.record, envelope.signature);
      const a = envelope.record;
      exact(a, "plan_digest subject_sha event pr_head merge_sha before after independent_digest expires_at" +
        (event === "push" ? " merge_decision_digest" : ""));
      requireValid(a.plan_digest === digest(p) && a.subject_sha === subject && a.event === event &&
        hex(a.independent_digest) && time(a.expires_at) > now() && time(a.expires_at) <= time(p.expires_at), "ADOPTION_TARGET_APPROVAL");
      return a;
    };
    async function original(source) {
      const job = ledger().jobs[source.job_key]; requireValid(job, "ADOPTION_ORIGINAL_MISSING");
      requireValid(digest(sourceBinding(job, state.archive?.[job.delivery], config.config, keys(), p)) ===
        digest(state.adoption_source), "ADOPTION_SOURCE_INTENT");
      const manager = witnessed("manager"), runs = await listRuns(api, p.executed_sha);
      return source.scopes.map(s => {
        const entry = job.history[s.scope].at(-1), measure = manager.tasks[s.task_id];
        requireValid(entry.plan.task_id === s.task_id && entry.check_run_id === s.check_id && measure,
          "ADOPTION_SOURCE_GENERATION");
        const run = runs.find(r => r.id === s.check_id);
        requireValid(run?.app.id === config.config.app_id && run.status === "completed" && run.conclusion === "success" &&
          digest(run.output.summary) === s.summary_digest && runs.filter(r => r.name === run.name).length === 1 &&
          job.history[s.scope].length === 1,
          "ADOPTION_SOURCE_CHECK");
        return { plan: entry.plan, result: entry.result, report: entry.report, lease: entry.lease, measure, run };
      });
    }
    const adoptionState = store("adoption", {}).state;
    const engine = adoptionAuthority({ state: adoptionState, plan: config.adoption_plan, key: keys().control,
      now, guard, git, github: api, config: config.config, save, sequence: () => channel().highWater(),
      frontier: () => adoptionFrontier(state),
      revoked: source => {
        if (!source) return false;
        const job = ledger().jobs[source.job_key];
        return state.adoption?.termination || !job || job.revocation || job.conflict || state.active ||
          approvals().all().some(row => row.status === "pending" ||
            row.request.tested_sha === p.executed_sha && ["cancel", "revoke", "retry"].includes(row.request.action));
      },
      approval, readSource: original,
      observation: async (request, delivery) => {
        const envelope = state.archive?.[delivery];
        requireValid(envelope && digest(receive(envelope, config.config, keys(), now())) === digest(request), "ADOPTION_TARGET_DELIVERY");
        if (request.event === "push") return { subject: request.tested_sha, event: "push" };
        requireValid(request.event === "pr" && request.pr === 42, "ADOPTION_TARGET_DELIVERY");
        const pr = await api.get("/pulls/42");
        requireValid(request.tested_sha === pr.head.sha && request.base_sha === p.base_sha &&
          request.source_ref === p.source_ref && request.source_repo_id === repoId, "ADOPTION_TARGET_DELIVERY");
        const subjects = [...new Set([pr.head.sha, pr.merge_commit_sha])].filter(subject => {
          const targets = config.adoption_targets_path ? JSON.parse(bytes(config.adoption_targets_path)) : config.adoption_targets;
          return targets?.[subject + ":pr"];
        });
        requireValid(subjects.length === 1, "ADOPTION_EVALUATION_AMBIGUOUS");
        const a = approval(subjects[0], "pr");
        requireValid(a.pr_head === request.tested_sha && a.merge_sha === pr.merge_commit_sha, "ADOPTION_TARGET_DELIVERY");
        return { subject: subjects[0], event: "pr" };
      },
      mergeGate: async (target, reports) => {
        const pr = await api.get("/pulls/42");
        requireValid(pr.state === "open" && pr.mergeable === true && pr.head.sha === p.nodes[2] &&
          [pr.head.sha, pr.merge_commit_sha].includes(target.subject_sha), "ADOPTION_MERGE_GATE");
        const publicApi = publicReader(transport), actions = [];
        const runs = await listRuns(api, target.subject_sha);
        for (const [name, workflow] of [["ci-gate", "ci.yml"], ["mobile", "mobile-verify.yml"]]) {
          const histories = await pages(publicApi, `/actions/workflows/${workflow}/runs?event=pull_request&head_sha=${p.nodes[2]}`, "workflow_runs");
          requireValid(histories.every(r => r.event === "pull_request" && r.head_sha === p.nodes[2] &&
            r.path === `.github/workflows/${workflow}` && r.repository?.id === repoId && r.head_repository?.id === repoId), "ADOPTION_MERGE_ACTION");
          histories.sort((a,b) => b.run_number - a.run_number);
          const run = histories[0];
          requireValid(run && Number.isSafeInteger(run.run_number) && Number.isSafeInteger(run.run_attempt) &&
            run.pull_requests?.some(r => r.number === 42 && r.head?.sha === p.nodes[2] && r.base?.ref === "qqb_main") &&
            run.status === "completed" && run.conclusion === "success" &&
            histories.filter(r => r.run_number === run.run_number).length === 1, "ADOPTION_MERGE_ACTION");
          const checks = runs.filter(r => r.name === name).sort((a,b) => b.id - a.id), check = checks[0];
          requireValid(check?.app?.id === 15368 && check.status === "completed" && check.conclusion === "success" &&
            check.head_sha === target.subject_sha && check.check_suite?.id === run.check_suite_id, "ADOPTION_MERGE_ACTION");
          const actual = await publicApi.get(`/actions/runs/${run.id}`);
          requireValid(actual.run_attempt === run.run_attempt && actual.status === "completed" && actual.conclusion === "success",
            "ADOPTION_MERGE_ACTION");
          actions.push({ name, id: check.id, summary_digest: digest(check.output?.summary ?? null), run_id: run.id, attempt: run.run_attempt });
        }
        return { actions, reports_digest: digest(reports) };
      },
      verifyMerge: async (expected, subject) => {
        const envelope = config.adoption_merge_path ? JSON.parse(bytes(config.adoption_merge_path)) : config.adoption_merge;
        requireValid(envelope, "ADOPTION_MERGE_RECEIPT_MISSING");
        signed(keys().control, "adoption-merge", envelope.record, envelope.signature);
        const activation = config.adoption_activation_path ? JSON.parse(bytes(config.adoption_activation_path)) : config.adoption_activation;
        requireValid(activation, "ADOPTION_ACTIVATION_MISSING");
        signed(keys().control, "adoption-activation", activation.record, activation.signature);
        await verifyMergedFinal({ state: adoptionState, p, expected, subject, now: now(),
          frontier: adoptionFrontier(state), activation_digest: digest(activation.record), approval,
          receipt: envelope.record, pr: await api.get("/pulls/42"),
          runs: head => listRuns(api, head),
          action: async action => publicReader(transport).get(`/actions/runs/${action.run_id}`),
          latestAction: async action => {
            const workflow = { "ci-gate": "ci.yml", mobile: "mobile-verify.yml" }[action.name];
            requireValid(workflow, "ADOPTION_MERGE_ACTION");
            const rows = await pages(publicReader(transport), `/actions/workflows/${workflow}/runs?event=pull_request&head_sha=${p.nodes[2]}`, "workflow_runs");
            requireValid(rows.every(r => r.head_sha === p.nodes[2] && r.event === "pull_request" &&
              r.path === `.github/workflows/${workflow}` && r.repository?.id === repoId && r.head_repository?.id === repoId &&
              Number.isSafeInteger(r.run_number)), "ADOPTION_MERGE_ACTION");
            rows.sort((a,b) => b.run_number - a.run_number);
            requireValid(rows[0] && rows.filter(r => r.run_number === rows[0].run_number).length === 1, "ADOPTION_MERGE_ACTION");
            return rows[0];
          } });
      },
      capture: async () => {
        const job = ledger().jobs[state.adoption_source?.job_key];
        requireValid(job && digest(sourceBinding(job, state.archive?.[job.delivery], config.config, keys(), p)) ===
          digest(state.adoption_source), "ADOPTION_SOURCE_JOB");
        const services = { config: config.config, keys: keys(), github: api, git, now, guard,
          authority: r => rpc("verifier", "authority", { session, args: [r] }) };
        await verifyCandidate(services, job);
        const entries = ["install", "processtree"].map(scope => job.history[scope].at(-1));
        const manager = witnessed("manager");
        const environment = entries.map(e => {
          const m = manager.tasks[e.plan.task_id];
          requireValid(m?.receipt?.kind === "native-exec-wait-v1" && m.receipt.exec_success && m.receipt.waited &&
            m.receipt.exit_code === 0 && m.receipt.signal === null && m.cleanup?.no_residue &&
            m.token.input_digest === p.input_digest && time(p.expires_at) <= time(m.token.expires_at) &&
            state.adoption_executions?.[e.plan.command_id] === digest(m.token), "ADOPTION_NATIVE_SOURCE");
          const prepare = JSON.parse(bytes(config.templates[e.plan.command_id]));
          return { scope: e.plan.scope, tools: m.receipt.tools_digest, execution_policy: m.receipt.execution_policy,
            argv: m.receipt.argv, cwd: m.receipt.cwd, bash: m.receipt.bash_version, go: m.receipt.go_version,
            template: prepare.template_digest, modules: config.manifest.modules, native: config.manifest.native,
            bootstrap: config.manifest.bootstrap, node: config.manifest.node, image: e.plan.image_digest };
        });
        return { executed_sha: p.executed_sha, job_key: job.key, input_digest: p.input_digest,
          environment_digest: digest(environment), deployment: p.deployment, policy_digest: config.config.policy_digest,
          scopes: entries.map(e => ({ scope: e.plan.scope, check_id: e.check_run_id, generation: e.plan.generation,
            summary_digest: e.report.summary_digest, task_id: e.plan.task_id, receipt_digest: e.result.receipt_digest,
            cleanup_digest: e.result.cleanup_digest, evidence_digest: e.result.evidence_digest })) };
      },
      push: subject => {
        const rows = Object.values(state.archive ?? {}).filter(e => e.event === "push").map(e => {
          const request = receive(e, config.config, keys(), now());
          const raw = JSON.parse(Buffer.from(e.body, "base64"));
          return { ...request, after: raw.after, forced: raw.forced, deleted: raw.deleted };
        }).filter(r => r.after === subject);
        requireValid(rows.length === 1, "ADOPTION_PUSH_DELIVERY"); return rows[0];
      },
      activation: async target => {
        if (![p.nodes[2]].includes(target.pr_head)) return null;
        const envelope = config.adoption_activation_path ? JSON.parse(bytes(config.adoption_activation_path)) : config.adoption_activation;
        requireValid(envelope, "ADOPTION_ACTIVATION_MISSING");
        signed(keys().control, "adoption-activation", envelope.record, envelope.signature);
        const a = envelope.record;
        exact(a, "plan_digest rules_digest probes branch_scope_digest expires_at");
        requireValid(a.plan_digest === digest(p) && hex(a.branch_scope_digest) && time(a.expires_at) > now(), "ADOPTION_BRANCH_SCOPE_UNPROVED");
        const rules = await api.get("/rules/branches/qqb_main");
        const ruleset = await api.get("/rulesets/24712889");
        requireValid(ruleset.id === 24712889 && ruleset.enforcement === "active" &&
          Array.isArray(ruleset.bypass_actors) && ruleset.bypass_actors.length === 0 &&
          ruleset.conditions?.ref_name?.include?.includes("refs/heads/qqb_main") &&
          ruleset.conditions.ref_name.exclude.length === 0 &&
          ruleset.rules.some(r => r.type === "pull_request" && r.parameters.allowed_merge_methods.includes("merge")), "ADOPTION_RULESET");
        const required = rules.find(r => r.type === "required_status_checks")?.parameters;
        requireValid(required?.strict_required_status_checks_policy === true &&
          [["ci-gate",15368],["mobile",15368],["mac-pr-install-v1",4739483],["mac-pr-processtree-v1",4739483]]
          .every(([context, integration_id]) => required.required_status_checks.some(c => c.context === context && c.integration_id === integration_id)) &&
          digest({ rules, ruleset }) === a.rules_digest && Array.isArray(a.probes) && a.probes.length === 2, "ADOPTION_RULES");
        for (let n = 0; n < 2; n++) {
          const probe = a.probes[n], expected = approval(probe.subject_sha, "pr");
          requireValid(expected.pr_head === p.nodes[n] && hex(probe.merge_box_digest) &&
            probe.missing === ["install", "processtree"][n], "ADOPTION_PROBE");
          const rows = await listRuns(api, probe.subject_sha), observation = adoptionState.observations?.[probe.subject_sha];
          requireValid(observation && observation.head === p.nodes[n] && observation.missing === probe.missing &&
            observation.approval_digest === digest(expected) && observation.checks_digest === digest(rows) &&
            digest(rows) === probe.checks_digest && !rows.some(r => r.name === `mac-pr-${probe.missing}-v1`), "ADOPTION_PROBE_CHANGED");
          const reports = readAdoptions(rows, probe.subject_sha, "pr", now(), [["processtree"], ["install"]][n]);
          requireValid(digest(reports) === digest(observation.reports), "ADOPTION_PROBE_SOURCE");
          for (const report of reports) {
            const stored = adoptionState.rows?.[report.record.target_digest];
            const history = Object.values(adoptionState.rows ?? {}).filter(r => !r.ci && r.proof.subject_sha === probe.subject_sha && r.proof.scope === report.scope);
            requireValid(history.length === report.generation && history.every(r => r.delivered), "ADOPTION_PRIVATE_PENDING");
            checkAdoption(stored, rows.find(r => r.id === report.id), true);
          }
        }
        return { digest: digest(a), expires_at: a.expires_at };
      },
      runs: subject => listRuns(api, subject),
      ci: async (subject, event, runId) => {
        requireValid(Number.isSafeInteger(runId) && runId > 0, "ADOPTION_CI_RUN");
        const publicApi = publicReader(transport);
        const run = await publicApi.get(`/actions/runs/${runId}`), a = approval(subject, event);
        requireValid(run.id === runId && Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0 &&
          run.path === ".github/workflows/ci.yml" && run.repository?.id === repoId && run.head_repository?.id === repoId &&
          run.event === (event === "pr" ? "pull_request" : "push") && run.status === "in_progress" &&
          run.head_sha === (event === "pr" ? a.pr_head : subject) &&
          run.head_branch === (event === "pr" ? p.source_ref.slice(11) : "qqb_main"), "ADOPTION_CI_RUN");
        const artifacts = [];
        let total;
        for (let page = 1; total === undefined || artifacts.length < total; page++) {
          const response = await publicApi.get(`/actions/runs/${runId}/artifacts?per_page=100&page=${page}`);
          total ??= response.total_count;
          requireValid(Number.isSafeInteger(total) && total < 1000 && response.total_count === total &&
            response.artifacts?.length === Math.min(100, total - artifacts.length), "ADOPTION_CI_PAGE");
          artifacts.push(...response.artifacts);
        }
        const prefix = `maci1-${run.run_attempt}-${subject}-`;
        const completed = Object.values(adoptionState.rows ?? {}).filter(r => r.ci && r.delivered).map(r => r.ci.nonce);
        const matches = artifacts.filter(x => x.name?.startsWith(prefix) && !completed.includes(x.name.split("-").at(-1)));
        requireValid(matches.length === 1, "ADOPTION_CI_CHALLENGE");
        const item = matches[0], suffix = item.name.slice(prefix.length);
        const match = /^(changes|ci-gate)-([a-f0-9]{64})$/.exec(suffix); requireValid(match, "ADOPTION_CI_STAGE");
        const [, stage, nonce] = match;
        requireValid(hex(nonce) && item.expired === false && item.size_in_bytes > 0 && item.size_in_bytes < 16384 &&
          item.workflow_run?.id === runId && item.workflow_run.repository_id === repoId &&
          Date.parse(item.created_at) >= Date.parse(run.run_started_at) && Date.parse(item.created_at) <= now() &&
          Date.parse(item.expires_at) > now(), "ADOPTION_CI_CHALLENGE");
        const content = await publicApi.get(`/contents/.github/workflows/ci.yml?ref=${subject}`);
        requireValid(content.encoding === "base64", "ADOPTION_CI_WORKFLOW");
        const file = git.source(p.tree).files.find(x => x.path === ".github/workflows/ci.yml");
        requireValid(file && content.sha === file.hash, "ADOPTION_CI_WORKFLOW");
        return { run_id: runId, attempt: run.run_attempt, stage, nonce, artifact_id: item.id,
          workflow_digest: digest(Buffer.from(content.content.replace(/\n/g, ""), "base64")) };
      },
      lookup: async row => {
        const matches = (await listRuns(api, row.proof.subject_sha)).filter(r => r.external_id === row.proof.target_digest);
        requireValid(matches.length <= 1, "ADOPTION_DUPLICATE"); return matches[0] ?? null;
      },
      report: id => runRole("reporter", "adoption-receipt", [id]),
      withdraw: id => runRole("reporter", "adoption-withdraw", [id]) });
    // Retraction remains possible after the positive plan has expired. This
    // capability can only create failure Checks for previously stored targets.
    return engine(role, request.method, request.args);
  }
  // Existing verifier transport and separate reporter identity; no new socket,
  // operator credential or write token is exposed to tag Actions.
  let releaseOpening=false;
  /** @type {WeakMap<object,any>} */ const releaseCalls=new WeakMap();
  function releaseGate(frame){
    let gate=releaseCalls.get(frame);
    if(!gate){
      gate={sealed:frame.call_fence?.closed===true,pending:new Set(),waiters:new Set(),
        uncertain:Object.values(frame.calls??{}).some(call=>call.completed!==true)};
      releaseCalls.set(frame,gate);
    }
    return gate;
  }
  function saveRelease(frame){
    requireValid(state.release===frame,"RELEASE_GENERATION");save();
  }
  async function admittedRelease(frame,role,method,invoke){
    const gate=releaseGate(frame);requireValid(!gate.sealed && !gate.uncertain,"RELEASE_DRAINING");
    const ticket=randomUUID();frame.calls??={};
    frame.calls[ticket]={generation:frame.session,role,method,entered_at:now(),completed:false};
    gate.pending.add(ticket);
    let result,failure,failed=false;
    try{saveRelease(frame);result=await invoke();}
    catch(error){failure=error;failed=true;}
    try{frame.calls[ticket].completed=true;frame.calls[ticket].returned_at=now();saveRelease(frame);}
    catch(error){gate.uncertain=true;failure=error;failed=true;}
    finally{gate.pending.delete(ticket);for(const notify of gate.waiters)notify();}
    if(failed)throw failure;
    return result;
  }
  async function drainRelease(frame){
    const gate=releaseGate(frame);gate.sealed=true;
    frame.call_fence??={closed:true,at:now()};frame.call_fence.closed=true;saveRelease(frame);
    requireValid(!gate.uncertain,"RELEASE_CALLS_UNKNOWN");
    if(gate.pending.size){
      const deadline=Math.min(time(frame.pin.until),time(config.release.until));
      requireValid(now()<deadline,"RELEASE_CALLS_PENDING");
      await new Promise((resolve,reject)=>{
        const done=()=>{
          if(!gate.pending.size || gate.uncertain){clearTimeout(timer);gate.waiters.delete(done);resolve(undefined);}
        };
        const timer=setTimeout(()=>{gate.waiters.delete(done);reject(new Error("RELEASE_CALLS_PENDING"));},Math.max(0,deadline-now()));
        gate.waiters.add(done);done();
      });
      requireValid(now()<deadline,"RELEASE_CALLS_PENDING");
    }
    requireValid(!gate.uncertain && gate.pending.size===0 &&
      Object.values(frame.calls??{}).every(call=>call.completed===true),"RELEASE_CALLS_UNKNOWN");
    frame.call_fence.drained_at=now();saveRelease(frame);
  }
  const oldRelease=state.release;
  if(oldRelease?.open){oldRelease.open=false;oldRelease.closed=true;oldRelease.closed_at??=now();save();}
  async function releaseOperation(role, request, session) {
    exact(request,"operation method args");
    requireValid(role==="verifier"?["open","poll","close"].includes(request.method):
      role==="reporter" && ["record","creating","commit","decision"].includes(request.method),"ROLE");
    const action=state.sessions[session].operation;
    requireValid(role==="reporter"?action?.action==="release-receipt":["release-session","release-retry"].includes(action?.action),"ROLE");
    const caller=state.sessions[session].instance;
    requireValid(caller && journalKernel({action:"retired",instance:caller,uid:config.roles[role].uid})===false,"RELEASE_CALLER_RETIRED");
    if(request.method==="open") {
      requireValid(!releaseOpening && role==="verifier" && config.check_writes_enabled===true,"RELEASE_ONCE");
      releaseBinding(config.release,now());
      requireValid(digest(request.args)===digest(config.release),"RELEASE_BINDING");
      releaseOpening=true;
    }
    try{
      if(request.method==="open"){
        let recovered,archived;
        if(state.release){
          requireValid(action.action==="release-retry","RELEASE_RETRY_REQUIRED");
          const old=state.release;
          requireValid(old.owner!==session,"RELEASE_OWNER_ALIVE");
          await drainRelease(old);
          recovered=await recoverRelease({history:state.release_history,lookup:async row=>lookupReceipt(github(await token("verifier"),undefined,transport),row),retired:async record=>{
            const owner=state.sessions[record.owner];
            requireValid(owner?.instance && journalKernel({action:"retired",instance:owner.instance,uid:config.roles.verifier.uid})===true,"RELEASE_OWNER_ALIVE");
            /** @type {{owner:any,reporters:any[],verified_at:number}} */
            const retirement={owner:owner.instance,reporters:[],verified_at:now()};
            const receipts=[record.pending,record.begin,record.complete].filter(Boolean).map(r=>digest(r.expected));
            if(!record.reporters && receipts.length)throw new Error("RELEASE_OLD_REPORTER_UNKNOWN");
            for(const row of record.reporters??[]){
              requireValid(row.instance?journalKernel({action:"retired",instance:row.instance,uid:config.roles.reporter.uid})===true:row.closed===true,"RELEASE_REPORTER_ALIVE");
              retirement.reporters.push({instance:row.instance,closed:row.closed,closed_at:row.closed_at});
            }
            return retirement;
          }},old,config.release);
          archived={...structuredClone(old),recovery:{...recovered,at:now()},open:false,closed:true};
        }else requireValid(action.action==="release-session" && !state.release_history?.length,"RELEASE_NO_PREVIOUS");
        const next=releaseGeneration(config.release,now(),session,recovered);
        if(archived)state.release_history=[...(state.release_history??[]),archived];
        state.release=next;save();
      }
      const frame=state.release;
      requireValid(frame && (role==="reporter"?action.args[0]===request.args.id:frame.owner===session),"RELEASE_OWNER");
      return await admittedRelease(frame,role,request.method,async()=>{
        const gate=releaseGate(frame);
        if(!gate.handler) {
          const publicApi=publicReader(transport);
          const guard=()=>{
            enabled();requireValid(state.release===frame && !gate.sealed,"RELEASE_DRAINING");
            const owner=state.sessions[frame.owner];
            requireValid(owner?.active && owner.role==="verifier" && owner.instance &&
              journalKernel({action:"retired",instance:owner.instance,uid:config.roles.verifier.uid})===false,"RELEASE_OWNER");
          };
          gate.handler=releaseBridge({state:frame,pin:frame.pin,deployment:config.config.deployment,now,save:()=>saveRelease(frame),guard,publicApi,
            lookup:async row=>{requireValid(state.release===frame,"RELEASE_GENERATION");const result=await lookupReceipt(github(await token("verifier"),undefined,transport),row);requireValid(state.release===frame,"RELEASE_GENERATION");return result;},
            // Excludes this read session's own grants/receipts. Includes every
            // authoritative intake/control/ledger/gate/recovery mutation; a stable
            // local order check costs no extra GitHub request or signing ability.
            current:()=>{guard();return digest([state.heads,witnessed("controller"),witnessed("manager"),state.deliveries,state.approvals,
              state.accepted,state.gate,state.recovery,state.active,state.retired]);},
            report:id=>{guard();return runRole("reporter","release-receipt",[id],frame);},
            verify:async head=>{
              guard();const connection=JSON.parse(bytes("/Library/MulticaMac/connections/verifier.json").toString());
              requireValid(connection.enabled===true && connection.role==="verifier" && connection.deployment===config.config.deployment,"UNPROVISIONED");
              const git=objects(connection.public.mirror),client=github(await token("verifier"),undefined,transport);
              /** @type {any} */ let checkpoint;
              const services={config:config.config,keys:keys(),git,github:client,now,guard,authority:async request=>{
                const reply=await rpc("verifier","authority",{session:frame.owner,args:[request]});
                checkpoint=request.operation==="adoption"?{...reply.witness,expires_at:reply.expires_at}:reply.record;
                return reply;
              }};
              let bundle;
              await verifyCurrentPush(services,head,async()=>{bundle=await readFour(client,publicApi,git,head,now());return bundle.apps;});
              guard();requireValid(checkpoint && bundle,"RELEASE_AUTHORITY_UNAVAILABLE");
              return {bundle,witness:{sequence:checkpoint.sequence,head:checkpoint.head},expires_at:checkpoint.expires_at};
            }});
        }
        return gate.handler(role,request.method,request.args);
      });
    }finally{if(request.method==="open")releaseOpening=false;}
  }
  function webhook(headers, raw) {
    enabled();const event=headers["x-github-event"];
    requireValid(["pull_request","push"].includes(event),"EVENT");
    const envelope={delivery:headers["x-github-delivery"],event,body:raw.toString("base64"),signature:headers["x-hub-signature-256"]};
    authenticate(bytes(config.webhook_secret),raw,envelope.signature?.slice(7));
    receive(envelope,config.config,keys(),now());
    return acceptEnvelope(envelope);
  }
  function acceptEnvelope(envelope) {
    storageReady();
    const fingerprint=digest(envelope),prior=state.archive?.[envelope.delivery];
    requireValid(!prior||digest(prior)===fingerprint,"REPLAY");
    const accepted=state.accepted?.[envelope.delivery];
    requireValid(!accepted || accepted.fingerprint===fingerprint && prior &&
      state.deliveries?.[accepted.sequence-1]?.record.delivery===envelope.delivery,"RECEIPT");
    requireValid(!receiving,"RECEIVING");
    const fields=["archive","deliveries","approvals","inbox","accepted","gate"];
    const before=Object.fromEntries(fields.filter(key=>Object.hasOwn(state,key)).map(key=>[key,structuredClone(state[key])]));
    receiving=true;
    try{
      // capture repairs an archived intent or returns the original signed
      // delivery. An archive alone never acknowledges a processable receipt.
      const row=channel().capture(envelope,fingerprint,config.config.deployment);
      if(!accepted){
        state.inbox??=[];
        const queued=state.inbox.filter(item=>item.delivery===envelope.delivery);
        requireValid(queued.length<=1 && queued.every(item=>digest(item)===fingerprint),"REPLAY");
        if(!queued.length)state.inbox.push(envelope);
        state.accepted??={};state.accepted[envelope.delivery]={fingerprint,sequence:row.record.sequence};
      }
      // Persist even an exact duplicate. A failed or uncertain prior save
      // cannot be acknowledged from an in-memory accepted marker.
      persist();
    }catch(error){
      // Control retry capture can also mutate the existing report gate. Keep
      // its object identity, including when rolling back a failed transaction.
      for(const key of fields){
        if(key==="gate"){for(const name of Object.keys(state.gate))delete state.gate[name];Object.assign(state.gate,before.gate);}
        else if(Object.hasOwn(before,key))state[key]=before[key];else delete state[key];
      }
      throw error;
    }finally{receiving=false;}
    return {accepted:true,duplicate:!!prior};
  }
  function control(packet) {
    enabled();
    exact(packet,"action sha subject");
    if (config.config.adoption) requireValid(!["manual", "retry"].includes(packet.action), "ADOPTION_SINGLE_EXECUTION");
    requireValid(["manual","pr42","approve","cancel","revoke","retry"].includes(packet.action) && packet.sha===config.approved_sha &&
      (["manual","pr42"].includes(packet.action)?packet.subject===null:hex(packet.subject)),"APPROVAL");
    const pr=packet.action==="pr42"?operatorPull(config.config):undefined;
    if(pr)requireValid(pr.head_sha===config.approved_sha,"PR_BINDING");
    // One manual intent per approved deployment/SHA. An acknowledgement lost
    // across restart must not create another request or renew the old grant.
    const intent=digest(pr?[config.config.deployment,packet.sha,"pr42",pr]:[config.config.deployment,packet.sha,"manual"]).slice(0,32);
    const delivery=["manual","pr42"].includes(packet.action)?[intent.slice(0,8),intent.slice(8,12),intent.slice(12,16),intent.slice(16,20),intent.slice(20)].join("-"):randomUUID();
    const prior=state.archive?.[delivery];
    if(prior){
      const original=JSON.parse(Buffer.from(prior.body,"base64").toString("utf8"));
      requireValid(prior.event==="control" && prior.delivery===delivery && original.request_id===delivery &&
        original.deployment===config.config.deployment && original.action===packet.action && original.sha===packet.sha &&
        original.ref==="refs/heads/qqb_main" && original.subject===null,"REPLAY");
      if(pr)requireValid(["repo_id","pr","source_repo_id","source_ref","base_sha"].every(k=>original[k]===pr[k]),"PR_BINDING");
      acceptEnvelope(prior);return {accepted:true,delivery};
    }
    const record={schema:pr?3:2,deployment:config.config.deployment,request_id:delivery,action:packet.action,ref:"refs/heads/qqb_main",
      sha:packet.sha,target_sha:"",expires_at:utc(now()+60000),subject:packet.subject,
      ...(pr?{repo_id:pr.repo_id,pr:pr.pr,source_repo_id:pr.source_repo_id,source_ref:pr.source_ref,base_sha:pr.base_sha}:{})};
    const envelope={delivery:record.request_id,event:"control",body:Buffer.from(JSON.stringify(record)).toString("base64"),signature:seal("control","control",record)};
    acceptEnvelope(envelope);
    return {accepted:true,delivery:envelope.delivery};
  }
  return {rpc,webhook,grant,control,verifyApp};
}

export async function authenticatedRequest(config, service, route, socket, packet) {
  const cert=socket.getPeerCertificate();requireValid(socket.authorized&&cert?.fingerprint256,"TLS_IDENTITY");
  const role=config.certificates[cert.fingerprint256];requireValid(role,"TLS_ROLE");
  if(route==="/verify-app"){
    requireValid(role==="verifier","ROLE");exact(packet,"deployment");
    requireValid(packet.deployment===config.config.deployment,"DEPLOYMENT");
    return service.verifyApp();
  }
  if(route==="/control"){requireValid(role==="operator","ROLE");return service.control(packet);}
  if(route==="/grant"){requireValid(role==="operator","ROLE");return service.grant(packet,packet.role);}
  requireValid(route==="/rpc" && packet.role===role&&packet.deployment===config.config.deployment,"ROLE");
  return service.rpc(role,packet.operation,packet.args);
}

export function intakeServer(config, service) {
  const server=createServer({key:protectedBytes(config.tls.key),cert:protectedBytes(config.tls.cert),ca:protectedBytes(config.tls.ca),requestCert:true,rejectUnauthorized:false});
  server.on("request",(req,res)=>{
    if(req.method!=="POST"||!req.url||!["/webhook","/rpc","/grant","/control","/verify-app"].includes(req.url)){res.writeHead(404).end();return;}
    let size=0;const chunks=[];
    req.on("data",c=>{size+=c.length;if(size>16*1024**2)req.destroy();else chunks.push(c);});
    req.on("end",async()=>{
      try{
        let value;
        if(req.url==="/webhook")value=service.webhook(req.headers,Buffer.concat(chunks));
        else{
          const socket=/** @type {import("node:tls").TLSSocket} */ (req.socket);
          const packet=JSON.parse(Buffer.concat(chunks).toString("utf8"));
          value=await authenticatedRequest(config,service,req.url,socket,packet);
        }
        res.writeHead(200,{"Content-Type":"application/json"}).end(JSON.stringify({ok:true,value:value===undefined?null:value}));
      }catch{res.writeHead(403,{"Content-Type":"application/json"}).end('{"ok":false}');}
    });
  });
  return server;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  const config=JSON.parse(protectedBytes(process.argv[2]).toString());
  requireValid(config.repository_id===repoId && config.manifest?.native && digest(config.manifest)===config.config.deployment &&
    config.manifest.app_id===config.config.app_id && config.manifest.installation_id===config.config.installation_id &&
    JSON.stringify(config.manifest.pr42??null)===JSON.stringify(config.config.pr42??null) &&
    process.getuid?.()===0 && process.platform==="darwin" && process.arch==="arm64" &&
    process.execPath==="/Library/MulticaMac/node" && !process.execArgv.length &&
    Object.keys(process.env).every(name=>["PATH","LANG","TZ"].includes(name)),"DEPLOYMENT");
  requireValid(typeof process.setgroups==="function","GROUPS");
  process.setgroups([]); // Ordinary reporter children must not inherit root supplementary groups.
  mkdirSync(config.directory,{recursive:true,mode:0o700});
  const service=holder(config);
  await service.verifyApp(); // No intake or dispatch before real App provenance.
  const server=intakeServer(config,service);server.listen(config.port,config.host);
}
