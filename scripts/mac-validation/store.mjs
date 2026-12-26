import { isDeepStrictEqual } from "node:util";
import { configCheck, digest, exact, hex, id, limits, repoId, requireValid, scopes, sha, task, time } from "./policy.mjs";
import { journal, withJournal } from "./journal.mjs";
import { approval, signed } from "./trust.mjs";

export function initial(config, checkpoint) {
  configCheck(config);
  return {
    schema: 4, outcomes: {}, received: 0, identity: digest(config), origin: sha(checkpoint), cursor: checkpoint,
    deliveries: {}, jobs: {}, slot: null, quarantine: false, sequence: 0, inbox: {},
  };
}

export function validateJob(job, config, keys) {
  const { candidate, request } = job;
  requireValid(candidate.schema === 1 && candidate.repo_id === repoId && job.key === digest(candidate) && candidate.deployment === config.deployment &&
    candidate.tested_sha === request.tested_sha && candidate.event === request.event &&
    candidate.image_digest === config.image_digest && candidate.policy_digest === config.policy_digest &&
    candidate.installation_id === config.installation_id && candidate.app_id === config.app_id &&
    typeof job.review === "boolean" && job.approved === Boolean(job.grant), "JOB");
  function check(grant, action, subject) {
    approval(grant, config, keys, time(grant.accepted_at));
    requireValid(grant.action === action && grant.subject === subject &&
      grant.tested_sha === candidate.tested_sha, "GRANT");
  }
  if (job.grant) check(job.grant, "approve", job.key);
  if (job.revocation) check(job.revocation, "revoke", job.key);
  if (request.authorization) approval(request, config, keys, time(job.created_at));
  const checkIds = new Set();
  for (const scope of scopes) {
    const entries = job.history[scope];
    requireValid(entries.length > 0, "HISTORY");
    for (const [i, entry] of entries.entries()) {
      const plan = task(candidate, scope, i + 1);
      requireValid(isDeepStrictEqual(entry.plan, plan) &&
        time(entry.expires_at) === time(entry.queued_at) + limits.queue, "PLAN");
      if (i) {
        check(entry.authorization, "retry", entries[i - 1].plan.task_id);
        requireValid(entries[i - 1].report && entries[i - 1].report.conclusion !== "success" &&
          (!entries[i - 1].lease || hex(entries[i - 1].result?.cleanup_digest)), "RETRY");
      }
      if (entry.check_run_id !== undefined) {
        requireValid(id(entry.check_run_id) && !checkIds.has(entry.check_run_id), "CHECK_ID");
        checkIds.add(entry.check_run_id);
      }
      if (entry.cancellation) check(entry.cancellation, "cancel", plan.task_id);
      if (entry.lease) {
        const l = entry.lease;
        requireValid(entry.check_run_id && plan.selected && l.candidate_key === job.key && l.task_id === plan.task_id && l.generation === plan.generation &&
          l.tree === plan.tree && l.tested_sha === plan.tested_sha && l.command_id === plan.command_id &&
          l.image_digest === plan.image_digest && hex(l.lease_digest) && hex(l.input_digest) &&
          time(l.expires_at) === time(l.issued_at) + limits.run && time(entry.heartbeat) >= time(l.issued_at), "LEASE");
      }
      if (entry.conflict) requireValid(job.conflict, "REPORT_CONFLICT");
      if (entry.revoked) time(entry.revoked.at);
      if (entry.cancellation) requireValid(entry.cancel === true, "CANCEL");
      if (entry.dispatched) requireValid(entry.lease && entry.isolation, "DISPATCH");
      if (entry.revoked || entry.cancel) requireValid(entry.result?.reason !== "PASS", "REVOKED");
      if (entry.result?.reason === "PASS") requireValid(entry.dispatched && entry.lease &&
        entry.result.execution === "started" && entry.result.exit_code === 0 && entry.result.signal === null &&
        hex(entry.result.cleanup_digest) && hex(entry.result.receipt_digest) && hex(entry.result.evidence_digest), "RECEIPT");
      if (entry.report) {
        const r = entry.report;
        requireValid(r.schema === 1 && r.status === "completed" && id(r.check_run_id) && entry.result && r.task_id === plan.task_id && r.generation === plan.generation &&
          r.name === plan.name && r.app_id === plan.app_id && r.head_sha === plan.tested_sha &&
          r.external_id === plan.task_id && r.decision_digest === plan.decision_digest &&
          r.reason === entry.result.reason && r.receipt_digest === (entry.result.receipt_digest ?? null) &&
          r.check_run_id === entry.check_run_id && hex(r.summary_digest), "REPORT");
      }
    }
  }
}

export function validate(state, config, keys) {
  configCheck(config);
  requireValid(state.schema === 4 && state.outcomes && state.identity === digest(config) && typeof state.quarantine === "boolean", "LEDGER");
  const ids = new Set();
  let cursor = sha(state.origin);
  const edges = [];
  let slot = null;
  for (const [key, job] of Object.entries(state.jobs)) {
    validateJob(job, config, keys);
    requireValid(job.key === key && state.deliveries[job.delivery]?.key === key, "DELIVERY");
    if (job.request.event === "push") {
      requireValid(job.request.before === job.candidate.before, "PUSH_GAP");
      edges.push({ before: sha(job.candidate.before), after: sha(job.candidate.after), order: "job" });
    }
    for (const entry of Object.values(job.history).flat()) {
      if (entry.check_run_id !== undefined) {
        requireValid(id(entry.check_run_id) && !ids.has(entry.check_run_id), "CHECK_ID");
        ids.add(entry.check_run_id);
      }
      if (entry.lease && !entry.result) {
        requireValid(slot === null && entry === job.history[entry.plan.scope].at(-1), "SLOT");
        slot = entry.plan.task_id;
      }
      if (entry.result?.reason === "CLEANUP") requireValid(state.quarantine, "QUARANTINE");
    }
  }
  for (const transfer of state.adoption_transfers ?? []) {
    const { record, signature } = transfer.proof;
    exact(record, "schema deployment before after delivery request_digest observation_digest");
    signed(keys.witness, "adoption-transfer", record, signature);
    const receipt = state.deliveries[transfer.delivery], request = transfer.request;
    requireValid(config.adoption && record.schema === 1 && record.deployment === config.deployment &&
      record.delivery === transfer.delivery && record.request_digest === digest(request) &&
      record.observation_digest === digest(transfer.observation) && transfer.observation.observed === true &&
      transfer.observation.subject_sha === record.after && request.event === "push" && request.ref === "refs/heads/qqb_main" &&
      request.before === record.before && request.tested_sha === record.after && receipt?.proof && !receipt.rejection &&
      receipt.fingerprint === receipt.proof.record.digest && receipt.proof.record.event === "push" && receipt.proof.record.semantics === digest([receipt.fingerprint, request]), "ADOPTION_TRANSFER");
    edges.push({ before: sha(record.before), after: sha(record.after), order: "adoption" });
  }
  const remaining = [...edges], seen = new Set([cursor]);
  while (remaining.length) {
    const matches = remaining.filter(e => e.before === cursor);
    requireValid(matches.length === 1, "PUSH_GAP");
    const edge = matches[0];
    requireValid(remaining.find(e => e.order === edge.order) === edge && !seen.has(edge.after), "PUSH_GAP");
    cursor = edge.after; seen.add(cursor); remaining.splice(remaining.indexOf(edge), 1);
  }
  requireValid(state.cursor === cursor && state.slot === slot, "RECOVERY");
  requireValid(Number.isSafeInteger(state.sequence) && state.sequence >= 0, "SEQUENCE");
  requireValid(Number.isSafeInteger(state.received) && state.received >= state.sequence, "RECEIVED");
  const sequences = new Set();
  for (const [delivery, item] of Object.entries(state.deliveries)) {
    requireValid(hex(item.fingerprint) && (!item.key || state.jobs[item.key]), "DELIVERY");
    time(item.received_at);
    if (!item.sequence) {
      requireValid(state.jobs[item.key]?.candidate.event === "schedule", "SEQUENCE");
      continue;
    }
    const { record, signature } = item.proof;
    signed(keys.channel, "delivery", record, signature);
    requireValid(id(record.sequence) && record.sequence === item.sequence && record.sequence <= state.received &&
      !sequences.has(record.sequence) && record.delivery === delivery && digest(record) === item.header &&
      record.deployment === config.deployment && hex(record.digest), "SEQUENCE");
    sequences.add(record.sequence);
  }

  for (const [seq, item] of Object.entries(state.inbox)) {
    requireValid(Number(seq) > state.sequence && item.record.sequence === Number(seq), "INBOX");
    signed(keys.channel, "delivery", item.record, item.signature);
    const n = Number(seq);
    requireValid(!sequences.has(n) && item.record.deployment === config.deployment, "INBOX");
    if (n <= state.received) {
      requireValid(item.request && item.received_at && item.fingerprint && item.record.semantics === digest([item.record.digest, item.request]), "PENDING");
      sequences.add(n);
    }
  }
  requireValid(sequences.size === state.received &&
    (state.sequence === state.received || state.inbox[state.sequence + 1]), "GAP");
}

export async function locked(directory, config, work, checkpoint, witness, keys, observe = /** @type {((record: {status: string, error: unknown, release: {status: string, writer?: string, cause?: unknown}}) => void) | undefined} */ (undefined)) {
  if (observe) {
    let db;
    let value;
    let business = { status: "completed", error: /** @type {unknown} */ (undefined) };
    let release = /** @type {any} */ ({ status: "not_acquired" });
    const resources = new Map();
    const cleanupHistory = [];
    try {
      db = journal(directory, "controller", witness, checkpoint ? initial(config, checkpoint) : undefined, {
        acquired: (writer, resource = "main") => {
          release = { ...release, status: "unknown", writer }; resources.set(resource, "unknown");
        },
        released: (writer, resource = "main") => {
          release = { ...release, writer }; resources.set(resource, "confirmed");
          cleanupHistory.push(Object.freeze({ resource, status: "confirmed" }));
        },
        failed: (cause, resource, descriptorClose) => {
          release = { ...release, status: "unknown", cause: release.cause ?? cause };
          cleanupHistory.push(Object.freeze({ resource, status: "unknown", cause,
            ...(descriptorClose === undefined ? {} : { descriptorClose }) }));
        },
      });
      validate(db.state, config, keys);
      value = await work(db.state, db.save, db.current);
    } catch (error) { business = { status: "rejected", error }; }
    finally {
      if (db) try { db.close(); } catch (cause) { release = { ...release, status: "unknown", cause: release.cause ?? cause }; }
      release.status = resources.size ? ([...resources.values()].includes("unknown") ? "unknown" : "confirmed") : "not_acquired";
      release.locks = Object.freeze([...resources].map(([resource, status]) => Object.freeze({ resource, status })));
      release.cleanupHistory = Object.freeze([...cleanupHistory]);
      observe(Object.freeze({ ...business, release: Object.freeze(release) }));
    }
    if (business.status === "rejected") throw business.error;
    if (release.status === "unknown") throw release.cause ?? new Error("RELEASE_UNKNOWN");
    return value;
  }
  const db = journal(directory, "controller", witness, checkpoint ? initial(config, checkpoint) : undefined);
  return withJournal(db, async () => {
    validate(db.state, config, keys);
    return await work(db.state, db.save, db.current);
  });
}
