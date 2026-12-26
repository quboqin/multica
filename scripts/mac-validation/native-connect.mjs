// Install as the separately signed /Library/MulticaMac/provider.mjs.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { digest, requireValid, time } from "./policy.mjs";
import { nativeDriver, nativeReclamation, nativeIsolation, nativeResources } from "./native.mjs";
import { objects } from "./objects.mjs";
import { writerSession } from "./journal.mjs";

function protectedFile(path) {
  requireValid(realpathSync(path) === path, "PATH");
  for (let p = path;; p = dirname(p)) {
    const s = lstatSync(p);
    requireValid(s.uid === 0 && !(s.mode & 0o022) && !s.isSymbolicLink(), "OWNERSHIP");
    if (p === "/") break;
  }
  return readFileSync(path);
}

export function rpcClient(clientFile, credential) {
  protectedFile(credential);
  return (operation, args = {}) => {
    const output = execFileSync("/usr/bin/python3", ["-I", "-B", clientFile, credential], {
      input: JSON.stringify({ operation, args }), encoding: "utf8", timeout: 126_000, maxBuffer: 1_048_576,
      env: { PATH: "/usr/bin:/bin", LANG: "C", TZ: "UTC" }, stdio: ["pipe", "pipe", "ignore"],
    });
    return JSON.parse(output);
  };
}

export function executionEndpoints({ token, isolation, resources, primary, independent, git, approved, now = Date.now,
  retirement = () => primary("retirement"), recover = /** @type {((stop:any)=>any)|undefined} */ (undefined) }) {
  let secondary;
  const peer = {
    identity: isolation.observer,
    async list() {
      const snapshot = independent("snapshot");
      requireValid(snapshot.binding === digest(token) && snapshot.tasks === 0 && snapshot.unknown === 0 && snapshot.baseline_unchanged === true, "INVENTORY");
      return [];
    },
    read: async () => secondary,
  };
  let retired;
  const supervisor = {
    identity: isolation.supervisor,
    available: async () => now() < time(token.expires_at),
    inventory: async () => retired ? [] : primary("inventory"),
    async prepare(binding, image) {
      requireValid(binding === digest(token) && image === token.image_digest &&
        token.tested_sha === approved.tested_sha && token.tree === approved.tree && approved.base_sha &&
        token.command_id === approved.command_id && token.input_digest === approved.input_digest, "APPROVAL");
      const commit = git.commit(token.tested_sha);
      requireValid(commit.tree === token.tree && git.commit(approved.base_sha), "TREE");
      git.ancestor(approved.base_sha, token.tested_sha);
      const actual = git.source(token.tree);
      requireValid(actual.input_digest === token.input_digest, "INPUT");
      return primary("prepare", { token });
    },
    async start(binding, input, source) {
      requireValid(binding === digest(token) && input.task_id === token.task_id && input.command_id === token.command_id &&
        source.tree === token.tree && source.input_digest === token.input_digest, "BINDING");
      const actual = git.source(token.tree);
      requireValid(digest(actual.batch) === digest(source.batch), "INPUT");
      return primary("execute", { token });
    },
    observe: async (_binding, final) => primary(final ? "read" : "poll", { token }),
    async destroy(binding, removed, stop) {
      requireValid(binding === digest(token) && (removed === undefined || digest(resources) === digest(removed)) && stop.binding === binding, "BINDING");
      let reclaimed, observer;
      try {
        reclaimed = primary("destroy", { stop });
        observer = independent("observer");
        requireValid(digest(observer) === digest(reclaimed.observer), "INDEPENDENT");
        await peer.list();
        primary("retire");
      } catch(error) {
        if (!recover) throw error;
        reclaimed = recover(stop);
        observer = reclaimed.observer;
      }
      // The independent retirement process removes the service; its root-only
      // record is readable after both protected socket endpoints have exited.
      const until = stop.at + 120000;
      for (;;) {
        try { retired = retirement(); break; }
        catch { requireValid(now() < until, "RETIREMENT"); await new Promise((r) => setTimeout(r, 25)); }
      }
      requireValid(retired.revoked_at <= stop.at && typeof retired.cause === "string", "FENCE");
      const proof = nativeReclamation(token, isolation, resources, Buffer.from(JSON.stringify(reclaimed.processes)),
        Buffer.from(JSON.stringify(observer)), retired, now());
      secondary = proof.secondary;
      peer.list = async () => { requireValid(retired.service_removed && retired.next_clean, "CLEANUP"); return []; };
      return { binding, removed: resources, fenced: true, native: proof, failure:reclaimed.failure };
    },
  };
  const driver = Object.assign(nativeDriver(supervisor, peer), {preparation: async (binding) => {
    nativeIsolation(isolation, token.image_digest, token); nativeResources(resources);
    requireValid(binding === digest(token), "BINDING");
    return { resources, isolation };
  }});
  return { driver, inventoryReader: { list: () => retired ? [] : independent("inventory") },
    fault: () => retired ? { binding: digest(token), at: retired.revoked_at, cause: retired.cause } : primary("fault") ?? undefined };
}

export function managerEndpoints(invoke, makePorts) {
  let ports;
  const install = material => { ports=makePorts(material);return ports; };
  /** @type {Record<string,any>} */
  const driver=Object.fromEntries(["start","observe","fenceAndDestroy"].map(name=>[name,(...args)=>{
    requireValid(ports,"NOT_ARMED");return ports.driver[name](...args);
  }]));
  driver.nativeExecution=true;
  driver.clone=async(binding,image)=>install(invoke("prepare",{binding})).driver.clone(binding,image);
  driver.preparation=async(binding,token,stop)=>{
    if(!ports){
      const result=invoke("abort",{binding,token,stop});
      if(result.never_claimed===true)return result;
      install(result.material);
    }
    return ports.driver.preparation(binding);
  };
  driver.available=async()=>invoke("available");
  driver.inventory=async()=>ports?ports.driver.inventory():invoke("inventory");
  const fault=binding=>{try{const value=ports?.fault();if(value)return value;}catch{/* Custody reads the protected stop independently. */}return invoke("fault",{binding})??undefined;};
  return {driver,inventoryReader:{list:binding=>ports?ports.inventoryReader.list(binding):invoke("inventory")},
    deadlines:{supervised:true,arm:(binding,token)=>{invoke("arm",{binding,token});ports=undefined;return true;},
      valid:binding=>invoke("leaseValid",{binding}),renew:binding=>invoke("renew",{binding}),
      fence:(binding,cause,at)=>invoke("fence",{binding,cause,at}),disarm:binding=>invoke("disarm",{binding}),fault},
    withdrawals:{check:token=>invoke("withdrawn",{token})}};
}

// All service operations have real transports. Secrets, TLS identities and the
// enabled repository installation are provisioned only by their custodians.
export async function connect(role, grant) {
  const root = "/Library/MulticaMac";
  requireValid(fileURLToPath(import.meta.url) === root+"/bundle/native-connect.mjs" &&
    grant.manifest.roles[role].uid === process.getuid?.() && grant.expiry > Date.now(), "IDENTITY");
  const config = JSON.parse(protectedFile(root+"/connections/"+role+".json").toString());
  requireValid(config.role === role && config.deployment === grant.deployment && config.enabled === true, "UNPROVISIONED");
  const programs=["supervisor","helper","client","stage","prepare","package","launch"].map(n=>root+"/native-"+n+".py").sort();
  requireValid(config.client===root+"/native-client.py" &&
    JSON.stringify(Object.keys(grant.manifest.native.files).sort())===JSON.stringify(programs),"ARTIFACT_LIST");
  for (const [path, expected] of Object.entries(grant.manifest.native.files)) {
    requireValid(createHash("sha256").update(protectedFile(path)).digest("hex") === expected, "ARTIFACT");
  }
  const call = rpcClient(config.client, config.custodian);
  const session = call("open", { nonce: grant.nonce, role, deployment: grant.deployment });
  const invoke = (operation, args = {}) => call(operation, { session: session.id, ...args });
  const lifecycle = writerSession(grant.deployment, (message) => invoke("alert", { message }));
  const witness = lifecycle.watch(role, {
    head: (name) => invoke("head", { name }),
    commit: (name, previous, next, record) => invoke("commit", { name, previous, next, record }),
    retired: (name, owner, head) => invoke("retired", { name, owner, head }),
  });
  const endpoint = { ...config.public, role, uid: process.getuid?.(), deployment: grant.deployment, witness,
    valid: () => invoke("valid") === true };
  const gates = "status candidate begin complete freeze retryPending".split(" ");
  endpoint.gate = Object.fromEntries(gates.map((method) => [method, (...args) => invoke("gate", { method, args })]));
  for (const name of ["delivery", "header", "highWater", "capture", "settle", "authority", "reporter", "source", "read"]) {
    endpoint[name] = (...args) => invoke(name, { args: args.filter((a) => !(a instanceof AbortSignal)) });
  }
  const secrets = invoke("tokens");
  if (["controller", "reporter", "verifier"].includes(role)) endpoint.reader = secrets.reader;
  if (role === "reporter") endpoint.writer = secrets.writer;
  if (role === "intake") endpoint.webhook = Buffer.from(secrets.webhook, "hex");
  if (role === "manager") {
    Object.assign(endpoint, managerEndpoints(invoke, material => executionEndpoints({ ...material,
      primary:rpcClient(config.client,material.primary),independent:rpcClient(config.client,material.observer),
      git:objects(config.public.mirror),retirement:()=>invoke("retirement",{binding:digest(material.token)}),
      recover:stop=>invoke("recover",{binding:digest(material.token),token:material.token,stop}) })));
    // Client-side Node cannot accept self-reported socket credentials.
    endpoint.peerCredentials = (socket) => JSON.parse(execFileSync("/usr/bin/python3", ["-I", "-B", config.client, "--peer"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore", socket._handle.fd], env: { PATH: "/usr/bin:/bin" } }));
    endpoint.managerKey = Buffer.from(secrets.managerKey, "hex");
  } else if (role === "controller") endpoint.managerKey = Buffer.from(secrets.managerKey, "hex");
  return endpoint;
}
