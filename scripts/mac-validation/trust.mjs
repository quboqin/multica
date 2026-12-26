import { randomBytes, verify } from "node:crypto";
import { branch, digest, exact, hex, id, repoId, requireValid, sha, time } from "./policy.mjs";

// This is the single reviewed operator PR entry, not a general ref launcher.
export function operatorPull(config) {
  const p=config.pr42;
  exact(p,"repo_id pr source_repo_id source_ref ref head_sha base_sha");
  requireValid(p.repo_id===repoId && p.source_repo_id===repoId && p.pr===42 && p.ref===branch &&
    p.source_ref==="refs/heads/agent/kiki/4e0050b72484" && sha(p.head_sha)!==sha(p.base_sha),"PR_BINDING");
  return p;
}

// Domain separation is also used for the signed hook headers and operator approvals.
export function signed(key, domain, body, signature) {
  requireValid(key?.type === "public" && key.asymmetricKeyType === "ed25519" &&
    typeof signature === "string" && /^[a-f0-9]{128}$/.test(signature) &&
    verify(null, Buffer.from(domain + "\n" + JSON.stringify(body)), key, Buffer.from(signature, "hex")), "SIGNATURE");
}

export function approval(request, config, keys, now) {
  const { record, signature } = request.authorization;
  signed(keys.control, "control", record, signature);
  const pr=request.event==="pr";
  if(pr){
    const p=operatorPull(config);
    exact(record,"schema deployment request_id action ref sha target_sha expires_at subject repo_id pr source_repo_id source_ref base_sha");
    requireValid(record.schema===3 && record.action==="pr42" && record.repo_id===p.repo_id && record.pr===p.pr &&
      record.source_repo_id===p.source_repo_id && record.source_ref===p.source_ref && record.base_sha===p.base_sha &&
      record.ref===p.ref && record.sha===p.head_sha && request.pr===p.pr && request.source_repo_id===p.source_repo_id &&
      request.source_ref===p.source_ref && request.base_sha===p.base_sha,"PR_BINDING");
  }
  requireValid(record.deployment === config.deployment && record.schema === (pr?3:2) &&
    record.target_sha === "" && record.action === (pr?"pr42":request.action ?? request.event) &&
    record.sha === request.tested_sha && record.subject === (request.subject ?? null) &&
    record.ref === request.ref && record.request_id === request.request &&
    time(record.expires_at) <= now + 300_000, "AUTHORIZATION");
  requireValid(time(record.expires_at) > now, "EXPIRED");
}

// An independent authority answers a fresh challenge from its own monotonic
// delivery + authorization journal. Never accept a caller's cached snapshot.
const checkpointBindings = new WeakSet();
export function checkpointBinding(error) { return checkpointBindings.has(error); }

export async function snapshot(services, purpose, target) {
  const nonce = randomBytes(32).toString("hex");
  let reply;
  try { reply = await services.authority({ purpose, target, nonce }); }
  catch (cause) {
    throw new Error(cause instanceof Error ? cause.message : "AUTHORITY_UNAVAILABLE", { cause });
  }
  const { record, signature } = reply;
  signed(services.keys.witness, "checkpoint", record, signature);
  const now = services.now();
  if (!(record.nonce === nonce && record.purpose === purpose && record.target === target &&
    record.deployment === services.config.deployment)) {
    const error = new Error("CHECKPOINT_BINDING");
    checkpointBindings.add(error);
    throw error;
  }
  requireValid(record.active === true &&
    time(record.expires_at) > now && time(record.expires_at) <= now + 30_000 &&
    (id(record.sequence) || record.sequence === 0 && record.job?.request?.event === "schedule") && hex(record.head) && record.complete === true && record.revoked === false &&
    record.job && digest(record.job.candidate) === record.job.key, "CHECKPOINT");
  return record;
}
