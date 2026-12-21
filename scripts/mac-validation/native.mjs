// Only authenticated, installed supervisor/observer channels supply these
// records. Candidate output is never a source of isolation or test coverage.
import { isDeepStrictEqual } from "node:util";
import { digest, exact, hex, id, limits, policy, requireValid, time } from "./policy.mjs";
import { commands } from "./policy.mjs";

export const nativePolicy = digest({ kind: "native-exec-wait-v1", policy, commands, seal_ms: 5000, manual_only: true });

export function nativeRun(token, proof, receipt, now) {
  exact(receipt, "kind schema task_id generation tested_sha input_digest lease_digest image_digest os os_version arch bash_version go_version cwd argv started_at finished_at collected_at duration_ms exit_code signal timed_out reason evidence_digest execution_policy tools_digest approval_digest executable exec_success waited");
  const command = commands[token.command_id.split("-")[0]];
  requireValid(receipt.kind === "native-exec-wait-v1" && receipt.execution_policy === nativePolicy &&
    proof.execution_policy === nativePolicy && receipt.tools_digest === proof.tools_digest &&
    hex(receipt.approval_digest) && hex(receipt.evidence_digest) && receipt.exec_success === true && receipt.waited === true &&
    ["task_id", "generation", "tested_sha", "input_digest", "lease_digest", "image_digest"].every((k) => receipt[k] === token[k]) &&
    receipt.schema === 1 && receipt.os === "darwin" && receipt.arch === "arm64" && receipt.os_version === proof.os_version &&
    receipt.go_version === "1.27.4" && receipt.bash_version === proof.bash_version && receipt.cwd === command.cwd &&
    isDeepStrictEqual(receipt.argv, command.argv) && typeof receipt.executable === "string" && receipt.executable.startsWith("/") &&
    time(token.issued_at) <= time(receipt.started_at) && time(receipt.started_at) <= time(receipt.finished_at) &&
    time(receipt.finished_at) <= time(receipt.collected_at) && time(receipt.collected_at) <= now &&
    time(receipt.collected_at) - time(receipt.finished_at) <= 5000 &&
    receipt.duration_ms === time(receipt.finished_at) - time(receipt.started_at) && typeof receipt.timed_out === "boolean" &&
    (receipt.exit_code === null || Number.isInteger(receipt.exit_code) && receipt.exit_code >= 0 && receipt.exit_code <= 255) &&
    (receipt.signal === null || id(receipt.signal) && receipt.signal <= 127) &&
    (receipt.exit_code === null) !== (receipt.signal === null), "NATIVE_RUN");
  const passed = receipt.exit_code === 0 && receipt.signal === null && !receipt.timed_out &&
    time(receipt.collected_at) <= time(token.expires_at);
  requireValid(receipt.reason === (passed ? "PASS" : "TEST"), "REASON");
}

export function nativeIsolation(proof, image, token) {
  exact(proof, "kind image_digest host_arch os arch os_version go_version bash_version bsd_tools binding policy_digest identity_digest site_digest supervisor observer offline private_user no_credentials fresh read_only no_delegation exclusive_identity clean_sentinel execution_policy tools_digest");
  requireValid(token && proof.kind === "native-v1" && proof.image_digest === image &&
    proof.binding === digest(token) && proof.policy_digest === policy &&
    [proof.identity_digest, proof.site_digest, proof.supervisor, proof.observer].every(hex) &&
    proof.execution_policy === nativePolicy && hex(proof.tools_digest) &&
    proof.supervisor !== proof.observer && proof.os === "darwin" && proof.arch === "arm64" && proof.host_arch === "arm64" &&
    /^\d+\.\d+(\.\d+)?$/.test(proof.os_version) && proof.go_version === "1.27.4" &&
    /^\d+\.\d+\.\d+$/.test(proof.bash_version) &&
    ["bsd_tools", "offline", "private_user", "no_credentials", "fresh", "read_only", "no_delegation",
      "exclusive_identity", "clean_sentinel"].every((key) => proof[key] === true), "ISOLATION");
}

export function nativeResources(value) {
  exact(value, "kind permit workspace service");
  requireValid(value.kind === "native-v1" && [value.permit, value.workspace, value.service].every(hex) &&
    new Set([value.permit, value.workspace, value.service]).size === 3, "INVENTORY");
  return value;
}

export function nativeInventory(binding, proof) {
  exact(proof, "kind binding task_id generation tested_sha policy_digest identity_digest site_digest supervisor observer revoked_at verified_at resources removed driver independent fenced disarmed permit_removed writes_removed service_removed next_clean primary secondary");
  nativeResources(proof.resources);
  nativeResources(proof.removed);
  requireValid(proof.kind === "native-v1" && proof.binding === binding && hex(proof.task_id) && id(proof.generation) &&
    /^[a-f0-9]{40}$/.test(proof.tested_sha) && proof.policy_digest === policy &&
    [proof.identity_digest, proof.site_digest, proof.supervisor, proof.observer].every(hex) && proof.supervisor !== proof.observer &&
    Number.isSafeInteger(proof.revoked_at) && Number.isSafeInteger(proof.verified_at) &&
    proof.verified_at >= proof.revoked_at && proof.verified_at <= proof.revoked_at + limits.destroy &&
    isDeepStrictEqual(proof.resources, proof.removed) && isDeepStrictEqual(proof.driver, []) && isDeepStrictEqual(proof.independent, []) &&
    ["fenced", "disarmed", "permit_removed", "writes_removed", "service_removed", "next_clean"].every((key) => proof[key] === true), "CLEANUP");
  for (const [key, role] of [["primary", proof.supervisor], ["secondary", proof.observer]]) {
    const read = proof[key];
    exact(read, "role binding identity_digest site_digest at tasks unknown baseline_unchanged inventory_digest evidence_digest");
    requireValid(read.role === role && read.binding === binding && read.identity_digest === proof.identity_digest &&
      read.site_digest === proof.site_digest && Number.isSafeInteger(read.at) && proof.revoked_at <= read.at && read.at <= proof.verified_at &&
      read.tasks === 0 && read.unknown === 0 && read.baseline_unchanged === true &&
      hex(read.inventory_digest) && hex(read.evidence_digest), "CLEANUP");
  }
  requireValid(proof.primary.inventory_digest === proof.secondary.inventory_digest &&
    proof.primary.evidence_digest !== proof.secondary.evidence_digest, "CLEANUP");
  return digest([binding, proof]);
}

// Native evidence cannot be pasted into a VM result, nor into another lease.
export function nativeTerminal(token, reply, now) {
  const p = reply.inventory;
  requireValid(p?.kind === "native-v1" && reply.isolation?.kind === "native-v1" && reply.cleanup?.kind === "native-v1", "CLEANUP");
  nativeIsolation(reply.isolation, token.image_digest, token);
  nativeInventory(digest(token), p);
  requireValid(p.task_id === token.task_id && p.generation === token.generation && p.tested_sha === token.tested_sha &&
    p.identity_digest === reply.isolation.identity_digest && p.site_digest === reply.isolation.site_digest &&
    p.supervisor === reply.isolation.supervisor && p.observer === reply.isolation.observer &&
    p.revoked_at === reply.revoked_at && p.verified_at === time(reply.cleanup.verified_at) &&
    p.verified_at <= now && p.revoked_at >= time(token.issued_at), "BINDING");
}

// Python's private records use sorted JSON. Only scalar maps are hashed here;
// do not reinterpret task output, timing floats, or application log messages.
function recordDigest(record) {
  return digest(Buffer.from(JSON.stringify(Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b))))));
}

export function nativeReclamation(token, isolation, resources, processes, independent, retirement, now) {
  nativeIsolation(isolation, token.image_digest, token);
  nativeResources(resources);
  requireValid(Buffer.isBuffer(processes) && processes.length <= 16384 &&
    Buffer.isBuffer(independent) && independent.length <= 4096, "SIZE");
  const primary = JSON.parse(processes.toString("utf8"));
  const secondary = JSON.parse(independent.toString("utf8"));
  exact(primary, "schema kind binding generation tested_sha policy_digest identity_digest supervisor_digest observer_digest primary started_at verified_at stop exit_code signal processes_clear writes_removed permit_removed");
  exact(primary.primary, "clear inventory_digest");
  exact(secondary, "clear inventory_digest binding at role");
  exact(retirement, "binding supervisor observer verified_at service_removed next_clean driver independent revoked_at cause");
  const binding = digest(token);
  requireValid(primary.schema === 1 && primary.kind === "native-processes" && primary.binding === binding &&
    primary.generation === token.generation && primary.tested_sha === token.tested_sha &&
    primary.policy_digest === policy && primary.identity_digest === isolation.identity_digest &&
    primary.primary.clear === true && primary.processes_clear === true && primary.writes_removed === true && primary.permit_removed === true &&
    primary.supervisor_digest === recordDigest(primary.primary) && primary.observer_digest === recordDigest(secondary) &&
    secondary.clear === true && secondary.role === "observer" && secondary.binding === binding &&
    primary.primary.inventory_digest === secondary.inventory_digest &&
    retirement.binding === binding && retirement.supervisor === isolation.supervisor && retirement.observer === isolation.observer &&
    retirement.service_removed === true && retirement.next_clean === true &&
    Number.isSafeInteger(primary.started_at) && primary.started_at >= time(token.issued_at) &&
    Number.isSafeInteger(primary.verified_at) && primary.verified_at <= retirement.verified_at && retirement.verified_at <= now &&
    primary.stop.binding === binding && Number.isSafeInteger(primary.stop.at) && primary.stop.at >= time(token.issued_at) &&
    [primary.stop.cause, retirement.cause].every(c => ["MISSING", "TIMEOUT", "CANCELLED", "SUPERVISOR", "WITNESS", "WITHDRAWN", "AUTHORITY_UNAVAILABLE"].includes(c)) &&
    Number.isSafeInteger(retirement.revoked_at) && time(token.issued_at) <= retirement.revoked_at && retirement.revoked_at <= primary.stop.at, "BINDING");
  const read = (role, at, inventory, evidence) => ({ role, binding, identity_digest: isolation.identity_digest,
    site_digest: isolation.site_digest, at, tasks: 0, unknown: 0, baseline_unchanged: true,
    inventory_digest: inventory, evidence_digest: evidence });
  const proof = { kind: "native-v1", binding, task_id: token.task_id, generation: token.generation, tested_sha: token.tested_sha,
    policy_digest: policy, identity_digest: isolation.identity_digest, site_digest: isolation.site_digest,
    supervisor: isolation.supervisor, observer: isolation.observer, revoked_at: retirement.revoked_at, verified_at: retirement.verified_at,
    resources, removed: resources, driver: retirement.driver, independent: retirement.independent, fenced: true, disarmed: true,
    permit_removed: true, writes_removed: true, service_removed: true, next_clean: true,
    primary: read(isolation.supervisor, primary.verified_at, primary.primary.inventory_digest, digest(processes)),
    secondary: read(isolation.observer, secondary.at, secondary.inventory_digest, digest(independent)) };
  nativeInventory(binding, proof);
  return proof;
}

// Adapter remains behind the installed provider's authenticated capabilities.
// Both read endpoints must be separate processes outside the test identity.
export function nativeDriver(supervisor, observer) {
  requireValid(supervisor !== observer && hex(supervisor.identity) && hex(observer.identity) &&
    supervisor.identity !== observer.identity, "IDENTITY");
  for (const name of ["available", "inventory", "prepare", "start", "observe", "destroy"]) {
    requireValid(typeof supervisor[name] === "function", "CAPABILITY");
  }
  requireValid(typeof observer.list === "function" && typeof observer.read === "function", "CAPABILITY");
  return {
    nativeExecution: true,
    available: () => supervisor.available(),
    inventory: () => supervisor.inventory(),
    async clone(binding, image) {
      const value = await supervisor.prepare(binding, image);
      nativeResources(value.resources);
      requireValid(value.binding === binding && value.isolation.binding === binding &&
        value.isolation.supervisor === supervisor.identity && value.isolation.observer === observer.identity, "BINDING");
      return value;
    },
    start: (binding, input, source) => supervisor.start(binding, input, source),
    observe: (binding, final) => supervisor.observe(binding, final),
    async fenceAndDestroy(binding, resources, stop) {
      const value = await supervisor.destroy(binding, resources, stop);
      requireValid(value.binding === binding && value.native?.binding === binding &&
        value.native.supervisor === supervisor.identity && value.native.observer === observer.identity, "BINDING");
      // Re-read from the independent endpoint, never copy the driver's claim.
      const read = await observer.list(binding);
      const proof = await observer.read(binding);
      requireValid(value.fenced === true && isDeepStrictEqual(value.removed, resources) &&
        isDeepStrictEqual(read, []) && value.native.service_removed === true &&
        isDeepStrictEqual(proof, value.native.secondary), "CLEANUP");
      return value;
    },
  };
}
