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
const required = ["checks", "controller", "evidence", "guest", "intake", "journal", "manager", "objects",
  "policy", "provider", "service", "store", "trust", "runtime"].map((name) => name + ".mjs").sort();
const bootstrapFailures = new WeakMap();
const structuredCodes = new Set(["AUDIT_INVALID", "AUDIT_UNVERIFIED", "CONTROL_WITNESS_UNAVAILABLE",
  "CONFLICT_UNVERIFIED", "REPORT_CONFLICT", "HANDOFF_UNCERTAIN"]);
const stages = new Set(["audit", "report"]);
const states = new Set(["confirmed", "unknown", "unconfirmed"]);
const withdrawalRoles = new Set(["supervisor", "gate", "approvals", "channel", "controller", "reporter", "intake"]);
const reasonCodes = new Set(["CHECKPOINT_BINDING", "UNTRUSTED", "READBACK", "WITNESS", "CHECK_ID", "REVOKED",
  "ROLLBACK", "UNRESOLVED", "SAVE_FAILED"]);
const digest64 = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value) ? value : null;
const checkNumber = (value) => Number.isSafeInteger(value) && value > 0 ? value : null;

function safeState(value) {
  return states.has(value) ? value : "unconfirmed";
}

function safeReason(value) {
  return reasonCodes.has(value) ? value : null;
}

function safeWithdrawals(value) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object" || !withdrawalRoles.has(entry.role)) return [];
    return [{ role: entry.role, status: safeState(entry.status) }];
  });
}

// This is the only error projection allowed across the pinned bootstrap
// boundary. It accepts evidence already produced by the verified bundle and
// emits only independently bindable fields; arbitrary exception text never
// crosses the process boundary.
export function formatBootstrapFailure(error, { deployment, role } = {}) {
  if (!(error instanceof Error) || role !== "controller" || !structuredCodes.has(error.message)) return null;
  const deploymentId = digest64(deployment);
  const readback = error.readback && typeof error.readback === "object" ? error.readback : {};
  const taskId = digest64(readback.taskId);
  const checkId = checkNumber(readback.checkId);
  const candidateKey = digest64(error.audit?.candidateKey ?? error.controller?.candidateKey);
  if (!deploymentId || !taskId || !checkId || !candidateKey) return null;
  const controller = error.controller && typeof error.controller === "object" ? error.controller : {};
  const rollback = error.rollback && typeof error.rollback === "object" ? error.rollback : {};
  const ownerId = digest64(controller.ownerId ?? rollback.ownerId);
  const stage = stages.has(error.stage ?? controller.stage) ? (error.stage ?? controller.stage) : "audit";
  const freeze = error.freeze && typeof error.freeze === "object" ? error.freeze : {};
  const registration = error.registration && typeof error.registration === "object" ? error.registration : {};
  const response = {
    schema: 1,
    status: "rejected",
    code: error.message,
    source: "controller",
    stage,
    deployment: deploymentId,
    owner_id: ownerId,
    task_id: taskId,
    check_id: checkId,
    candidate_key: candidateKey,
    readback: { status: readback.status === "matched" ? "matched" : "unconfirmed" },
    freeze: { status: safeState(freeze.status) },
    registration: { status: safeState(registration.status) },
    rollback: { owner_id: ownerId, withdrawals: safeWithdrawals(rollback.withdrawals) },
  };
  const reason = safeReason(error.cause?.message ?? error.cause);
  if (reason) response.reason = reason;
  return Object.freeze(response);
}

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

export function approveDeployment({ record, signature }, publicKey, actual, challenge, now) {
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
  return { manifest, deployment: hash(JSON.stringify(manifest)), expiry };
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
  const actual = { role, host: hostname(), uid: process.getuid?.(), node: hash(bytes(process.execPath)),
    bootstrap: hash(bytes(root + "/bootstrap.mjs")), git: hash(bytes("/usr/bin/git")),
    adapter: hash(bytes(root + "/provider.mjs")), modules };
  const nonce = randomBytes(32).toString("hex");
  const key = createPublicKey(bytes(root + "/authority.pem"));
  const grant = approveDeployment(await broker({ role, nonce, actual }), key, actual, nonce, Date.now());
  const { policy, configCheck } = await import(pathToFileURL(join(path, "policy.mjs")).href);
  const { manifest, deployment } = grant;
  const config = { app_id: manifest.app_id, installation_id: manifest.installation_id,
    policy_digest: manifest.policy_digest, image_digest: manifest.image_digest,
    fork_association: manifest.fork_association === true, deployment };
  configCheck(config);
  check(policy === config.policy_digest && Date.now() < grant.expiry);
  const keys = Object.fromEntries(Object.entries(manifest.public_keys).map(([k, v]) => [k, createPublicKey(v)]));
  const { connect } = await import(pathToFileURL(root + "/provider.mjs").href);
  const { provision } = await import(pathToFileURL(join(path, "provider.mjs")).href);
  const { run } = await import(pathToFileURL(join(path, "runtime.mjs")).href);
  const capabilities = await provision(role, grant, connect);
  check(Date.now() < grant.expiry);
  try {
    return await run(role, action, args, { config, keys, capabilities });
  } catch (error) {
    const failure = formatBootstrapFailure(error, { deployment, role });
    if (failure && error && typeof error === "object") bootstrapFailures.set(error, failure);
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { writeSync } = await import("node:fs");
  const broker = async (request) => {
    writeSync(1, JSON.stringify(request) + "\n");
    return JSON.parse(readFileSync(3, "utf8"));
  };
  const [, , role, action, ...args] = process.argv;
  bootstrap(role, action, args, broker).then((value) => {
    console.log(JSON.stringify(value));
    if (value?.alerts?.length) process.exitCode = 1;
  }).catch((error) => {
    const failure = error && typeof error === "object" ? bootstrapFailures.get(error) : null;
    if (failure) console.log(JSON.stringify(failure));
    console.error("BOOT_DENIED");
    process.exitCode = 1;
  });
}
