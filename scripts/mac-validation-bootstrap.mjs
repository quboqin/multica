// Install and pin this file independently, outside any checkout. This file
// may import only built-ins until every deployed byte has been verified.
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";

const root = "/Library/MulticaMac";
const hash = (data) => createHash("sha256").update(data).digest("hex");
const permissions = {
  intake: ["hook-verify", "stage"],
  controller: ["read", "ledger", "dispatch", "request-report"],
  reporter: ["read", "checks-write", "intents"],
  manager: ["driver", "manager-journal"],
  verifier: ["read", "snapshot"],
  mirror: ["fetch-public"],
  guest: ["observe"],
};
const required = ["checks", "controller", "evidence", "guest", "intake", "journal", "manager", "native", "native-connect", "native-custodian", "objects",
  "policy", "provider", "release", "release-bridge", "service", "store", "trust", "runtime", "adoption"].map((name) => name + ".mjs").sort();

function check(condition) {
  if (!condition) throw new Error("BOOT_DENIED");
}
function protectedPath(path, directory = false) {
  check(realpathSync(path) === path);
  const stat = lstatSync(path);
  check(stat.uid === 0 && !(stat.mode & 0o022) && (directory ? stat.isDirectory() : stat.isFile()));
  if (path !== "/") protectedPath(dirname(path), true);
}
function bytes(path) {
  protectedPath(path);
  return readFileSync(path);
}

export function approveDeployment({ record, signature }, publicKey, actual, challenge, now,
  operation = /** @type {{action: string, args: string[]} | undefined} */ (undefined)) {
  check(publicKey.type === "public" && publicKey.asymmetricKeyType === "ed25519" &&
    typeof signature === "string" && /^[0-9a-f]{128}$/.test(signature) &&
    verify(null, Buffer.from("deployment\n" + JSON.stringify(record)), publicKey, Buffer.from(signature, "hex")));
  const { manifest, nonce, valid_until, active } = record;
  const { role, host, uid, node, bootstrap, modules, adapter, git } = actual;
  const identity = manifest.roles[role];
  const uids = Object.keys(permissions).map((key) => manifest.roles[key].uid);
  const expiry = Date.parse(valid_until);
  check(active === true && challenge === nonce && /^[a-f0-9]{64}$/.test(nonce) &&
    expiry > now && expiry <= now + 60_000 && record.role === role &&
    manifest.schema === 2 && manifest.repo_id === 1349369744 && (role === "guest" ? identity.host : manifest.host) === host &&
    identity.uid === uid && new Set(uids).size === uids.length &&
    uids.every((id) => Number.isSafeInteger(id) && id >= 0) && (role === "guest" ? uid === 0 : uid > 0) &&
    JSON.stringify(permissions[role]) === JSON.stringify(identity.permissions) &&
    manifest.version && manifest.node === node && manifest.bootstrap === bootstrap && manifest.git === git &&
    manifest.adapter === adapter && JSON.stringify(Object.keys(modules).sort()) === JSON.stringify(required) &&
    required.every((file) => manifest.modules[file] === modules[file]) &&
    [manifest.image_digest, manifest.policy_digest, node, bootstrap, adapter, git, ...Object.values(modules)]
      .every((value) => /^[a-f0-9]{64}$/.test(value) && !/^0+$/.test(value)) &&
    [manifest.app_id, manifest.installation_id].every((id) => Number.isSafeInteger(id) && id > 0) &&
    manifest.app_id !== manifest.installation_id && manifest.app_id !== 15368);
  const keys = Object.values(manifest.public_keys).map((pem) => {
    const key = createPublicKey(pem);
    check(key.asymmetricKeyType === "ed25519");
    return key.export({ format: "der", type: "spki" }).toString("hex");
  });
  check(["control", "channel", "witness"].every((name) => manifest.public_keys[name]) &&
    new Set([...keys, publicKey.export({ format: "der", type: "spki" }).toString("hex")]).size === keys.length + 1);
  const deployment = hash(JSON.stringify(manifest));
  if (manifest.adoption) check(Object.keys(manifest.adoption).sort().join(" ") === "executed_sha nodes" &&
    /^[a-f0-9]{40}$/.test(manifest.adoption.executed_sha) && Array.isArray(manifest.adoption.nodes) &&
    manifest.adoption.nodes.length === 3 && manifest.adoption.nodes.every(v => /^[a-f0-9]{40}$/.test(v)));
  if(manifest.pr42){
    const p=manifest.pr42;
    check(Object.keys(p).sort().join(" ")==="base_sha head_sha pr ref repo_id source_ref source_repo_id" &&
      p.repo_id===1349369744 && p.source_repo_id===1349369744 && p.pr===42 && p.ref==="refs/heads/qqb_main" &&
      p.source_ref==="refs/heads/agent/kiki/4e0050b72484" && p.head_sha!==p.base_sha &&
      [p.head_sha,p.base_sha].every(v=>typeof v==="string"&&/^[a-f0-9]{40}$/.test(v)&&!/^0+$/.test(v)));
  }
  if (manifest.native) check(operation && record.operation &&
    JSON.stringify(record.operation) === JSON.stringify(operation) && Number.isSafeInteger(actual.pid) &&
    record.process?.pid===actual.pid && record.process.uid===uid && record.process.ruid===uid && record.process.svuid===uid &&
    record.process.path===root+"/node" && Array.isArray(record.process.token) && record.process.token.length===8 &&
    record.process.token.every(n=>Number.isInteger(n)&&n>=0&&n<=0xffffffff) && record.process.token[5]===actual.pid);
  let invocation;
  if (actual.role === "controller" && operation?.action === "resume") {
    const request = record.invocation;
    check(operation.args.length === 2 && request && request.action === "resume" &&
      Object.keys(request).sort().join(" ") === "action candidateKey checkId ownerId taskId" &&
      [request.ownerId, request.taskId, request.candidateKey].every((value) => /^[a-f0-9]{64}$/.test(value)) &&
      Number.isSafeInteger(request.checkId) && request.checkId > 0 && request.taskId === operation.args[0] &&
      String(request.checkId) === operation.args[1]);
    invocation = Object.freeze({ ...request, deployment, nonce });
  } else check(record.invocation === undefined);
  return { manifest, deployment, expiry, nonce, ...(invocation ? { invocation } : {}) };
}

// FD 3 carries the independent authority's one-use challenge response. The
// protected issuer checks peer identity and current revocations on each grant.
export async function bootstrap(role, action, args, broker) {
  check(import.meta.url === pathToFileURL(root + "/bootstrap.mjs").href);
  check(process.platform === "darwin" && process.arch === "arm64" && process.version === "v22.22.3" &&
    !process.execArgv.length && Object.hasOwn(permissions, role) && process.execPath === root + "/node" &&
    Object.keys(process.env).every((name) => ["PATH", "LANG", "TZ"].includes(name)));
  const modules = {};
  const path = join(root, "bundle");
  for (const name of readdirSync(path).sort()) modules[name] = hash(bytes(join(path, name)));
  const actual = { role, host: hostname(), uid: process.getuid?.(), pid:process.pid, node: hash(bytes(process.execPath)),
    bootstrap: hash(bytes(root + "/bootstrap.mjs")), git: hash(bytes("/usr/bin/git")),
    adapter: hash(bytes(root + "/provider.mjs")), modules };
  const nonce = randomBytes(32).toString("hex");
  const key = createPublicKey(bytes(root + "/authority.pem"));
  const grant = approveDeployment(await broker({ role, nonce, actual, operation: { action, args } }), key, actual, nonce, Date.now(), { action, args });
  const { policy, configCheck } = await import(pathToFileURL(join(path, "policy.mjs")).href);
  const { manifest, deployment } = grant;
  const config = { app_id: manifest.app_id, installation_id: manifest.installation_id,
    policy_digest: manifest.policy_digest, image_digest: manifest.image_digest,
    fork_association: manifest.fork_association === true, deployment,
    ...(manifest.pr42?{pr42:structuredClone(manifest.pr42)}:{}) };
  if (manifest.adoption) config.adoption = { record: structuredClone(manifest.adoption) };
  configCheck(config);
  check(policy === config.policy_digest && Date.now() < grant.expiry);
  const keys = Object.fromEntries(Object.entries(manifest.public_keys).map(([k, v]) => [k, createPublicKey(v)]));
  const { connect } = await import(pathToFileURL(root + "/provider.mjs").href);
  const { provision } = await import(pathToFileURL(join(path, "provider.mjs")).href);
  const { run } = await import(pathToFileURL(join(path, "runtime.mjs")).href);
  const capabilities = await provision(role, grant, connect);
  check(Date.now() < grant.expiry);
  const invoke = () => run(role, action, args, { config, keys, capabilities });
  if (grant.invocation) {
    const { controllerReply } = await import(pathToFileURL(join(path, "evidence.mjs")).href);
    return controllerReply(grant.invocation, invoke);
  }
  return invoke();
}

// The CLI and protected adapters share this final output boundary. Refusals
// and in-flight replies are projected before the generic error handler.
export async function commandResult(invoke, output, diagnostic) {
  try {
    const value = await invoke();
    output(JSON.stringify(value));
    return ["rejected", "in_flight", "release_pending"].includes(value?.status) || value?.alerts?.length ? 1 : 0;
  } catch {
    diagnostic("BOOT_DENIED");
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { writeSync } = await import("node:fs");
  const broker = async (request) => {
    writeSync(1, JSON.stringify(request) + "\n");
    return JSON.parse(readFileSync(3, "utf8"));
  };
  const [, , role, action, ...args] = process.argv;
  process.exitCode = await commandResult(() => bootstrap(role, action, args, broker),
    (line) => console.log(line), (line) => console.error(line));
}
