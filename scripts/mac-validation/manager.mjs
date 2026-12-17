import { randomBytes } from "node:crypto";
import { createConnection } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { authenticate, commands, digest, exact, hex, id, limits, requireValid, sha, sign, time, utc } from "./policy.mjs";

/** @import { Source, Plan, Lease, Isolation, Cleanup, Reply, Manager } from "./contracts.js" */

// One authenticated request/response per connection. The manager keeps an
// independent watchdog and tombstones revoked leases, even before VM creation.
/** @param {string} socket @param {Buffer} key @returns {Manager} */
export function manager(socket, key) {
  requireValid(socket?.startsWith("/") && Buffer.byteLength(socket) <= 103 && Buffer.isBuffer(key) && key.length === 32, "MANAGER");
  return (message, source) => new Promise((resolve, reject) => {
    const client = createConnection({ path: socket });
    const timer = setTimeout(() => client.destroy(new Error("MANAGER_TIMEOUT")), 30_000);
    let data = Buffer.alloc(0);
    client.on("error", reject);
    client.on("close", () => {
      clearTimeout(timer);
      if (!client.readableEnded) reject(new Error("MANAGER_DISCONNECTED"));
    });
    client.on("connect", () => {
      const body = JSON.stringify({ message, files: source?.files, bytes: source?.batch.length ?? 0 });
      client.write(JSON.stringify({ body, mac: sign(key, "request\n" + body) }) + "\n");
      if (source) client.write(source.batch);
    });
    client.on("data", (chunk) => {
      if (data.length + chunk.length > 16_384) return client.destroy(new Error("OVERSIZE"));
      data = Buffer.concat([data, Buffer.from(chunk)]);
    });
    client.on("end", () => {
      try {
        const frame = JSON.parse(data.toString());
        exact(frame, "body mac");
        const { body, mac } = frame;
        authenticate(key, "response\n" + body, mac);
        resolve(JSON.parse(body));
      } catch (error) { reject(error); }
    });
  });
}

/** @param {Plan} plan @param {Source} input @param {number} now */
export function lease(plan, input, now) {
  return {
    task_id: plan.task_id, candidate_key: plan.candidate_key, generation: plan.generation, tested_sha: plan.tested_sha, tree: plan.tree,
    command_id: plan.command_id, image_digest: plan.image_digest, input_digest: input.input_digest,
    lease_digest: digest(randomBytes(32)), issued_at: utc(now), expires_at: utc(now + limits.run),
  };
}

/** @param {Manager} call @param {string} operation @param {Lease} token @param {Source} [source] */
export async function exchange(call, operation, token, source) {
  const nonce = randomBytes(32).toString("hex");
  const message = { schema: 1, operation, nonce, ...token };
  const result = await call(message, source);
  requireValid(result.schema === 1 && result.nonce === nonce && result.binding === digest(token), "LEASE");
  return result;
}

/** @param {Cleanup|undefined} cleanup @param {number} issued @param {number} now */
function checkCleanup(cleanup, issued, now) {
  requireValid(cleanup, "CLEANUP");
  let at;
  try {
    exact(cleanup, "stopped unregistered layer_removed media_removed no_residue verified_at inventory_digest");
    at = time(cleanup.verified_at);
  } catch { throw new Error("CLEANUP"); }
  requireValid(hex(cleanup.inventory_digest) && at >= issued && at <= now && cleanup.stopped === true && cleanup.unregistered === true &&
    cleanup.layer_removed === true && cleanup.media_removed === true && cleanup.no_residue === true, "CLEANUP");
  return at;
}

/** @param {Isolation|undefined} proof @param {string} image @returns {asserts proof is Isolation} */
export function isolation(proof, image) {
  requireValid(proof, "ISOLATION");
  exact(proof, "image_digest host_arch os arch offline private_user no_shares no_credentials fresh go_version bash_version bsd_tools os_version no_clipboard no_agent network_devices clean_sentinel");
  requireValid(proof.image_digest === image && proof.host_arch === "arm64" && proof.os === "darwin" &&
    proof.arch === "arm64" && proof.offline === true && typeof proof.os_version === "string" && /^\d+\.\d+(\.\d+)?$/.test(proof.os_version) &&
    proof.no_clipboard === true && proof.no_agent === true && proof.network_devices === 0 &&
    proof.clean_sentinel === true && proof.private_user === true && proof.no_shares === true &&
    proof.no_credentials === true && proof.fresh === true && proof.go_version === "1.27.4" &&
    typeof proof.bash_version === "string" && /^\d+\.\d+\.\d+$/.test(proof.bash_version) && proof.bsd_tools === true, "ISOLATION");
}

// Never persist unvalidated manager data or candidate output.
/** @param {Plan} plan @param {Lease} token @param {Reply} reply @param {number} now @param {string} [revoked] */
export function resultOf(plan, token, reply, now, revoked) {
  const issued = time(token.issued_at);
  const cleaned = checkCleanup(reply.cleanup, issued, now);
  const index = digest(reply.cleanup);
  if (revoked || ["cancelled", "timeout"].includes(reply.state)) {
    if (revoked) requireValid(reply.state === "destroyed", "CLEANUP");
    const reason = revoked ?? (reply.state === "timeout" ? "TIMEOUT" : "CANCELLED");
    return { reason, cleanup_digest: index, ...observation(reply.observation) };
  }
  requireValid(reply.state === "finished" && cleaned <= time(token.expires_at) + limits.destroy, "MISSING");
  const r = reply.receipt;
  requireValid(r && reply.isolation, "MISSING");
  exact(r, "schema task_id generation tested_sha input_digest lease_digest image_digest os os_version arch bash_version go_version cwd argv started_at finished_at duration_ms exit_code signal timed_out cases reason evidence_digest");
  const fields = /** @type {const} */ (["task_id", "generation", "tested_sha", "lease_digest", "input_digest", "image_digest"]);
  for (const field of fields) {
    requireValid(r[field] === token[field], "BINDING");
  }
  const cmd = commands[plan.scope];
  const start = time(r.started_at);
  const end = time(r.finished_at);
  requireValid(r.schema === 1 && r.os === "darwin" && r.arch === "arm64" && r.go_version === "1.27.4" &&
    r.os_version === reply.isolation.os_version && r.bash_version === reply.isolation.bash_version && r.cwd === cmd.cwd && isDeepStrictEqual(cmd.argv, r.argv) &&
    issued <= start && start < end && end <= cleaned && cleaned - end <= limits.destroy &&
    r.duration_ms === end - start && hex(r.evidence_digest) && typeof r.timed_out === "boolean" &&
    (r.exit_code === null || (Number.isInteger(r.exit_code) && r.exit_code >= 0 && r.exit_code <= 255)) &&
    (r.signal === null || (id(r.signal) && r.signal <= 127)), "MISSING");
  const passed = r.exit_code === 0 && r.signal === null && r.reason === "PASS" && isDeepStrictEqual(r.cases, cmd.cases);
  const reason = r.timed_out || end > time(token.expires_at) ? "TIMEOUT" : passed ? "PASS" : "TEST";
  return {
    reason, execution: "started", os_version: r.os_version, cleanup_digest: index, receipt_digest: digest([r, reply.cleanup]), evidence_digest: r.evidence_digest,
    started_at: r.started_at, finished_at: r.finished_at, duration_ms: r.duration_ms, exit_code: r.exit_code,
    signal: r.signal, go_version: r.go_version, bash_version: r.bash_version,
  };
}

// The manager must atomically claim the lease before cloning or executing.
// Revocation remains available after timeout and after image rotation.
/** @param {string} line @param {Buffer} batch @param {Buffer} key @param {string} image @param {number} now */
export function decodeRequest(line, batch, key, image, now) {
  requireValid(Buffer.byteLength(line) <= 16 * 1024 ** 2 && batch.length <= 256 * 1024 ** 2, "SIZE");
  const frame = JSON.parse(line);
  exact(frame, "body mac");
  authenticate(key, "request\n" + frame.body, frame.mac);
  const packet = JSON.parse(frame.body);
  const { message, bytes, files } = packet;
  if (message.operation === "status") {
    exact(message, "schema operation nonce image_digest");
    exact(packet, "message bytes");
    requireValid(message.schema === 1 && hex(message.nonce) && message.image_digest === image &&
      bytes === 0 && batch.length === 0, "STATUS");
    return { operation: "status", nonce: message.nonce, binding: digest(message) };
  }
  exact(message, "schema operation nonce task_id candidate_key generation tested_sha tree command_id image_digest input_digest lease_digest issued_at expires_at");
  const { schema, nonce, operation, ...token } = message;
  requireValid(schema === 1 && hex(nonce) && id(token.generation) && hex(token.task_id) &&
    hex(token.candidate_key) && hex(token.lease_digest) && hex(token.image_digest) && hex(token.input_digest) &&
    ["install-v1", "processtree-v1"].includes(token.command_id) &&
    ["prepare", "execute", "poll", "destroy", "read"].includes(operation), "MESSAGE");
  sha(token.tested_sha);
  sha(token.tree);
  const issued = time(token.issued_at);
  const expires = time(token.expires_at);
  requireValid(issued <= now && expires - issued === limits.run && bytes === batch.length, "TIME");
  if (!["destroy", "read"].includes(operation)) requireValid(now < expires && token.image_digest === image, "LEASE");
  const execute = operation === "execute";
  exact(packet, execute ? "message bytes files" : "message bytes");
  if (execute) {
    requireValid(bytes > 0 && Array.isArray(files) && files.length > 0 && files.length <= 50000 &&
      files.reduce((n, f) => n + (Number.isSafeInteger(f.size) && f.size >= 0 ? f.size : Infinity), 0) <= 240 * 1024 ** 2 &&
      digest([token.tree, files, digest(batch)]) === token.input_digest, "INPUT");
  } else requireValid(bytes === 0, "INPUT");
  return {
    operation, nonce, token, binding: digest(token),
    source: execute ? { tree: token.tree, files, batch, input_digest: token.input_digest } : undefined,
  };
}

// This is independent of the verdict. Never infer a process exit from an RPC.
export function observation(value) {
  if (!value) return { execution: "unknown", exit_code: null, signal: null };
  exact(value, "execution exit_code signal");
  const { execution, exit_code, signal } = value;
  requireValid(["not_started", "started", "unknown"].includes(execution) &&
    (exit_code === null || (Number.isInteger(exit_code) && exit_code >= 0 && exit_code <= 255)) &&
    (signal === null || (id(signal) && signal <= 127)) &&
    (execution === "started" || (exit_code === null && signal === null)), "OBSERVATION");
  return { execution, exit_code, signal };
}

export async function slotStatus(call, image) {
  const nonce = randomBytes(32).toString("hex");
  const request = { schema: 1, operation: "status", nonce, image_digest: image };
  const result = await call(request);
  requireValid(result.schema === 1 && result.nonce === nonce && result.binding === digest(request) &&
    result.state === "status" && (result.active === null || hex(result.active)) &&
    typeof result.quarantine === "boolean", "STATUS");
  return result;
}
