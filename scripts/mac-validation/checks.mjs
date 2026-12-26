import { isDeepStrictEqual } from "node:util";
import { branch, digest, hex, id, limits, repo, requireValid, scopes, sha, time, utc } from "./policy.mjs";
import { validateJob } from "./store.mjs";
import { checkpointBinding, signed, snapshot } from "./trust.mjs";
import { inspect, resolve } from "./intake.mjs";

/** @import { Candidate, Plan, Client, Services, Check, Summary, Entry, Save } from "./contracts.js" */

/** @type {Record<string, string>} */
export const conclusions = {
  WITNESS: "failure", AUTHORITY_UNAVAILABLE: "failure", SUPERVISOR: "failure",
  QUEUE_EXPIRED: "action_required", PREPARATION: "failure", PASS: "success", UNMATCHED: "skipped", NO_EXECUTOR: "action_required", CANCELLED: "cancelled",
  TIMEOUT: "timed_out", TEST: "failure", MISSING: "failure", CLEANUP: "failure", ISOLATION: "failure",
};

// Apply identical recovery rules to the controller's pending row and the
// independent signer's witnessed copy of that row, before it was replaced.
export function verifyFailure(pending, reply, proof, now) {
  requireValid(pending?.failureProof === "pending" && pending.result?.reason === "CLEANUP" &&
    !pending.report && !pending.conflict && id(pending.check_run_id) && pending.lease && pending.revoked &&
    reply.binding === digest(pending.lease) && ["quarantined", "destroyed"].includes(reply.state) &&
    (!pending.isolation || isDeepStrictEqual(reply.isolation, pending.isolation)), "PENDING");
  const start = time(pending.revoked.at);
  const prior = pending.observation;
  requireValid(time(pending.lease.issued_at) <= start && start + limits.destroy <= time(pending.completed_at) &&
    time(pending.completed_at) <= now && (!reply.cleanup || time(reply.cleanup.verified_at) <= start + limits.destroy) &&
    proof.execution !== "unknown" && (!prior || prior.execution === "unknown" || prior.execution === proof.execution) &&
    (prior?.exit_code == null || prior.exit_code === proof.exit_code) &&
    (prior?.signal == null || prior.signal === proof.signal) &&
    (proof.exit_code == null && proof.signal == null || reply.finished_at) &&
    conclusions[proof.reason] === "failure", "PENDING");
  // A passed test with failed cleanup is itself a proved failure.
  if (reply.first_reason === "PASS") requireValid(reply.state === "quarantined" &&
    proof.reason === "CLEANUP" && proof.first_reason === "CLEANUP" && !reply.cleanup, "PENDING");
  return utc(Math.min(start, reply.revoked_at));
}

/** @param {string} readToken @param {string} [checksToken] */
export function github(readToken, checksToken, transport = fetch) {
  requireValid(typeof readToken === "string" && readToken.trim(), "NO_READER");
  /** @param {string} path @param {object} [payload] */
  async function api(path, method = "GET", payload) {
    const write = method !== "GET";
    if (write) {
      requireValid(typeof checksToken === "string" && checksToken.trim() && checksToken !== readToken &&
        ((method === "POST" && path === "/check-runs") ||
        (method === "PATCH" && /^\/check-runs\/[1-9][0-9]*$/.test(path))), "NO_REPORTER");
    }
    const response = await transport("https://api.github.com/repos/" + repo + path, {
      method, headers: { Accept: "application/vnd.github+json", Authorization: "Bearer " + (write ? checksToken : readToken),
        "Content-Type": "application/json" },
      redirect: "error", signal: AbortSignal.timeout(30_000), body: write ? JSON.stringify(payload) : undefined,
    });
    requireValid(response.ok, "GITHUB_" + response.status);
    return response.json();
  }
  return { get: (/** @type {string} */ path) => api(path), write: checksToken ? api : null };
}

/** @param {Client} client @param {string} hash */
export async function listRuns(client, hash) {
  const all = [];
  let total;
  do {
    const page = all.length / 100 + 1;
    const data = await client.get("/commits/" + sha(hash) + "/check-runs?filter=all&per_page=100&page=" + page);
    total ??= data.total_count;
    requireValid(Number.isSafeInteger(total) && total >= 0 && total < 1000 && data.total_count === total &&
      Array.isArray(data.check_runs) && data.check_runs.length === Math.min(100, total - all.length), "CHECK_PAGE");
    all.push(...data.check_runs);
  } while (all.length < total);
  requireValid(all.every((run) => id(run.id) && run.head_sha === hash) &&
    new Set(all.map((run) => run.id)).size === total, "CHECK_COUNT");
  return all;
}

/** @param {Plan} p @param {Summary} result */
export function summary(p, result) {
  const executed = result.execution === "unknown" ? null : result.execution === "started";
  return {
    schema: 2, deployment: p.deployment, task_id: p.task_id, generation: p.generation, repo_id: p.repo_id, event: p.event, ref: p.ref,
    before: p.before, after: p.after, tested_sha: p.tested_sha, tree: p.tree, scope: p.scope,
    hits: p.hits, selected: p.selected, policy_digest: p.policy_digest, paths_digest: p.paths_digest,
    first_reason: result.first_reason ?? result.reason, decision_digest: p.decision_digest, reason: result.reason, executed, cleaned: !!result.cleanup_digest,
    cleanup_digest: result.cleanup_digest ?? null, receipt_digest: result.receipt_digest ?? null,
    evidence_digest: result.evidence_digest ?? null,
  };
}

/** @param {Check} run @param {Plan} plan */
function checkIdentity(run, plan) {
  requireValid(run && run.name === plan.name && run.app?.id === plan.app_id && run.head_sha === plan.tested_sha &&
    run.external_id === plan.task_id && id(run.id), "CHECK_IDENTITY");
}

function confirmed(run, entry) {
  const { plan, report, result } = entry;
  checkIdentity(run, plan);
  requireValid(report && result && run.id === entry.check_run_id && run.status === "completed" &&
    run.conclusion === conclusions[result.reason] && report.conclusion === run.conclusion &&
    report.check_run_id === run.id && typeof run.output?.summary === "string" && report.summary_digest === digest(run.output.summary) &&
    run.output.summary === JSON.stringify(summary(plan, result)), "READBACK");
}

export function verify(runs, job) {
  return scopes.map((scope) => {
    const history = job.history[scope];
    const entry = structuredClone(history.at(-1));
    const { plan, result } = entry;
    const matches = runs.filter((r) => r.name === plan.name);
    requireValid(matches.length === history.length, "CHECK_HISTORY");
    for (const item of history) confirmed(matches.find((r) => r.id === item.check_run_id), item);
    requireValid(!entry.cancel && !entry.revoked && (plan.selected ?
      result.reason === "PASS" && result.execution === "started" && hex(result.cleanup_digest) &&
      hex(result.receipt_digest) && hex(result.evidence_digest) :
      result.reason === "UNMATCHED" && result.execution === "not_started" && !entry.lease &&
      !result.receipt_digest && !result.cleanup_digest && !result.evidence_digest), "CHECK_RESULT");
    return { scope, check_run_id: entry.check_run_id, conclusion: entry.report.conclusion,
      summary_digest: entry.report.summary_digest };
  });
}

async function trusted(services, purpose, target, expectedId = undefined, recovering = false) {
  const record = await snapshot(services, purpose, target);
  const { job } = record;
  validateJob(job, services.config, services.keys);
  requireValid(!job.stale && !job.conflict && !job.revocation && (!job.review || job.approved) &&
    record.delivery?.key === job.key && record.delivery.id === job.delivery && hex(record.delivery.fingerprint) &&
    record.cursor === await resolve(services.github, branch), "UNTRUSTED");
  if (job.request.event !== "schedule") {
    const { record: header, signature } = record.delivery.proof;
    signed(services.keys.channel, "delivery", header, signature);
    const event = job.request.event==="pr" && job.request.authorization ? "control" :
      { pr: "pull_request", push: "push", manual: "control" }[job.request.event];
    requireValid(header.semantics === record.delivery.semantics && record.delivery.semantics === digest([header.digest, job.request]), "SEMANTICS");
    requireValid(event && header.event === event && header.delivery === job.delivery &&
      header.deployment === services.config.deployment && hex(header.digest) &&
      id(header.sequence) && header.sequence <= record.sequence, "DELIVERY");
  }
  // The witness obtains these high-water marks and measurements from
  // independent grant, Check identity and manager records, even before POST.
  for (const scope of scopes) {
    const { plan, result, check_run_id } = job.history[scope].at(-1);
    requireValid(isDeepStrictEqual(record.latest?.[scope], {
      generation: plan.generation, task_id: plan.task_id, check_run_id: check_run_id ?? (plan.task_id === target ? (recovering ? record.latest[scope].check_run_id : expectedId ?? null) : null),
      execution: result?.execution ?? null, receipt_digest: result?.receipt_digest ?? null,
      cleanup_digest: result?.cleanup_digest ?? null, evidence_digest: result?.evidence_digest ?? null,
    }), "AUTHORITY");
  }
  const fresh = await inspect(job.request, services);
  requireValid(fresh.key === job.key && fresh.review === job.review &&
    isDeepStrictEqual(fresh.candidate, job.candidate), "STALE");
  if (purpose === "report") {
    // The remote PR/ref reads above can outlive the signed prefix. Challenge
    // the independent witness last, with no intervening remote lookups.
    const permit = await snapshot(services, purpose, target);
    requireValid(isDeepStrictEqual(permit.job, job) && isDeepStrictEqual(permit.latest, record.latest) &&
      permit.cursor === record.cursor && isDeepStrictEqual(permit.delivery, record.delivery), "DRIFT");
    if (permit.sequence > record.sequence) throw new Error("DELIVERY_GAP");
    requireValid(permit.sequence === record.sequence && permit.head === record.head, "DRIFT");
    const gate = services.gate.status(job.key);
    requireValid(gate?.task === target && !gate.conflict, "REPORT_CONFLICT");
    requireValid(gate.sequence === permit.sequence, "DELIVERY_GAP");
  }
  return record;
}

export async function verifyCandidate(services, job) {
  const record = await trusted(services, "audit", job.key);
  requireValid(digest(record.job) === digest(job), "DRIFT");
  const reports = verify(await listRuns(services.github, job.candidate.tested_sha), job);
  await unchanged(services, record);
  return reports;
}

export async function verifyPush(services, after) {
  if (services.config.adoption && await services.authority({ operation: "adoption", method: "route", args: { subject: sha(after), event: "push" } })) {
    const reply = await services.authority({ operation: "adoption", method: "verify", args: { subject: sha(after), event: "push" } });
    requireValid(reply.reports?.length === 2 && reply.reports.every(r => r.head_sha === after), "ADOPTION_UNVERIFIED");
    return reply.reports.map(r => ({ scope: r.scope, check_run_id: r.id,
      conclusion: r.conclusion, summary_digest: r.summary_digest }));
  }
  const record = await trusted(services, "release", sha(after));
  const { job } = record;
  requireValid(job.request.event === "push" && job.candidate.after === after &&
    record.delivery.before === job.candidate.before && record.delivery.after === after &&
    sha(record.delivery.before) !== after, "PUSH");
  const result = verify(await listRuns(services.github, after), job);
  await unchanged(services, record);
  return result;
}

async function unchanged(services, record, expectedId = undefined) {
  const fresh = await trusted(services, record.purpose, record.target, expectedId);
  const expected = structuredClone(record.latest);
  if (expectedId) {
    const entry = Object.values(expected).find((row) => row.task_id === record.target);
    requireValid(entry && (!entry.check_run_id || entry.check_run_id === expectedId), "CHECK_ID");
    entry.check_run_id = expectedId;
  }
  services.guard();
  requireValid(record.cursor === fresh.cursor && isDeepStrictEqual(expected, fresh.latest) &&
    isDeepStrictEqual(record.job, fresh.job) && isDeepStrictEqual(record.delivery, fresh.delivery), "DRIFT");
  // Only report RPCs can resume after the controller drains a newer prefix.
  // Audit/release still require one stable snapshot throughout verification.
  if (record.purpose === "report" && fresh.sequence > record.sequence) throw new Error("DELIVERY_GAP");
  requireValid(record.head === fresh.head && record.sequence === fresh.sequence, "DRIFT");
  requireValid(time(record.expires_at) > services.now(), "CHECKPOINT_EXPIRED");
}

// Owned by a separate, witnessed single writer. A pending RPC permits
// reconciliation by that task alone. A conflict is permanent for this
// candidate. Clients never clear it by retrying the other scope.
export function reportGate(db, now) {
  function status(key) {
    requireValid(hex(key) && db.current(), "GATE");
    return structuredClone(db.state[key] ?? null);
  }
  function retryPending(id, identity) {
    requireValid(db.current() && hex(identity), "GATE");
    const row = db.state.retries?.[digest(id)];
    requireValid(row?.identity === identity && typeof row.pending === "boolean", "RETRY_ORDER");
    return row.pending;
  }
  return {
    status,
    retryPending,
    // Only the independent approval owner may register. Serialize this
    // write with complete(), even if delivery or its ACK is interrupted.
    registerRetry(id, task, identity) {
      requireValid(db.current() && hex(task) && hex(identity), "GATE");
      const retries = db.state.retries ??= {};
      const key = digest(id);
      if (!retries[key]) {
        const held = Object.values(db.state).find((row) => row.task === task);
        retries[key] = { identity, pending: !!held, sequence: held?.sequence };
        db.save();
      }
      return retryPending(id, identity);
    },
    /** @param {string} key @param {string} task @param {number} [sequence] */
    begin(key, task, sequence) {
      const row = status(key);
      requireValid(hex(task) && !row?.conflict, "REPORT_CONFLICT");
      if (row) {
        requireValid(row.task === task, "UNRESOLVED");
        if (row.sequence === sequence) return;
        requireValid(sequence !== undefined && sequence >= (row.sequence ?? 0), "ROLLBACK");
      }
      if (sequence !== undefined) requireValid(Number.isSafeInteger(sequence) && sequence >= 0, "SEQUENCE");
      db.state[key] = { task, at: row?.at ?? utc(now()), sequence };
      db.save();
    },
    candidate(task) {
      requireValid(hex(task) && db.current(), "GATE");
      const rows = Object.entries(db.state).filter(([, row]) => row.task === task);
      requireValid(rows.length === 1, "UNRESOLVED");
      return rows[0][0];
    },
    freeze(key, task) {
      const row = status(key);
      if (row?.conflict) return;
      requireValid(row?.task === task, "UNRESOLVED");
      db.state[key] = { ...row, conflict: true, frozen_at: utc(now()) };
      db.save();
    },
    complete(key, task) {
      const row = status(key);
      requireValid(!row?.conflict && row?.task === task, "REPORT_CONFLICT");
      delete db.state[key];
      db.save();
    },
  };
}

function definite(error) {
  return checkpointBinding(error) || error instanceof Error && error.message !== "CHECKPOINT_EXPIRED" && /^(CHECK_|CONFLICT|REPORT_CONFLICT|INTENT|AUTHORITY$|UNTRUSTED|DRIFT|FROZEN|REVOKED|STALE|READBACK|NOT_PENDING|SIGNATURE|SEMANTICS|MEASUREMENT|BINDING|CLEANUP|GENERATION|UNSIGNED_CANCEL)/.test(error.message);
}

// A close may have committed before losing the reply. Do not reopen the
// gate to recheck a known ID. No reporter or Checks write is available here.
const closedFailures = new WeakMap();
const auditReaders = new WeakMap();
export function closedFailure(error) { return closedFailures.get(error); }
export function closedBy(error, services) { return auditReaders.get(error) === services; }

function forwardedRead(error) {
  const seen = new Set();
  for (let n = 0; n < 16 && error instanceof Error && !seen.has(error); n++) {
    if (closedFailure(error)) return true;
    seen.add(error);
    // Inspect only data causes. A diagnostic getter is not read evidence.
    error = Object.getOwnPropertyDescriptor(error, "cause")?.value;
  }
  return false;
}

function auditFailure(cause, entry, stage, services) {
  const { plan, check_run_id: checkId } = entry;
  const error = new Error("AUDIT_INVALID", { cause });
  Object.defineProperties(error, {
    audit: { value: Object.freeze({ candidateKey: plan.candidate_key }) },
    readback: { value: Object.freeze({ taskId: plan.task_id, checkId, status: "matched" }) },
  });
  closedFailures.set(error, Object.freeze({ taskId: plan.task_id, checkId,
    candidateKey: plan.candidate_key, source: "audit", stage }));
  auditReaders.set(error, services);
  return error;
}

export function auditRejection(error, services, entry) {
  const proof = closedFailure(error);
  return closedBy(error, services) && proof?.source === "audit" &&
    proof.taskId === entry.plan.task_id && proof.checkId === entry.check_run_id &&
    proof.candidateKey === entry.plan.candidate_key;
}

// Diagnostic field evidence alone cannot authorize a handoff or replace audit.
export async function readCheck(services, entry) {
  const { plan, check_run_id } = entry;
  const target = { taskId: plan.task_id, checkId: check_run_id, candidateKey: plan.candidate_key };
  let run;
  services.guard();
  try { run = await services.github.get("/check-runs/" + check_run_id); }
  catch (cause) {
    // A transport error, including a replayed branded error, is not a
    // comparison of this response's fields. Keep its cause, not its brand.
    throw new Error(cause instanceof Error ? cause.message : "CHECK_READ_UNAVAILABLE", { cause });
  }
  services.guard();
  try {
    confirmed(run, entry);
  } catch (cause) {
    entry.conflict = true;
    const error = new Error("REPORT_CONFLICT", { cause });
    closedFailures.set(error, Object.freeze({ ...target, source: "check" }));
    throw error;
  }
}

export async function readClosed(services, entry) {
  await readCheck(services, entry);
  const { plan } = entry;
  try {
    const record = await trusted(services, "audit", plan.candidate_key);
    requireValid(record.job.key === plan.candidate_key && record.sequence === services.sequence() &&
      isDeepStrictEqual(record.job.history[plan.scope].at(-1), entry), "DRIFT");
    await unchanged(services, record);
  } catch (cause) {
    if (forwardedRead(cause)) {
      const error = new Error("AUDIT_UNVERIFIED", { cause });
      closedFailures.set(error, Object.freeze({ taskId: plan.task_id, checkId: entry.check_run_id,
        candidateKey: plan.candidate_key, source: "audit_unverified" }));
      auditReaders.set(error, services);
      throw error;
    }
    if (definite(cause)) {
      // Preserve the controller's conservative candidate stop. This flag
      // does not identify the source of the failed readback.
      entry.conflict = true;
      throw auditFailure(cause, entry, "audit", services);
    }
    throw cause;
  }
}

// Reporter receives only the task ID. Recover the candidate from the
// independent pending record even when the first checkpoint is refused.
export async function publish(services, taskId, db) {
  const gate = services.gate;
  const key = gate.candidate(taskId);
  const intent = db.state[taskId] ??= {};
  try {
    requireValid(db.current() && !intent.conflict && !gate.status(key)?.conflict, "REPORT_CONFLICT");
    return await publishIntent(services, taskId, db, intent, key);
  } catch (error) {
    if (definite(error)) {
      gate.freeze(key, taskId);
      intent.conflict = { candidate: key, task: taskId, at: utc(services.now()), expected: intent.id ?? null };
      db.save();
      throw new Error("REPORT_CONFLICT");
    }
    throw error;
  }
}

async function publishIntent(services, taskId, db, intent, key) {
  const record = await trusted(services, "report", taskId, intent.id, intent.creating === true);
  const applied = services.gate.status(key)?.sequence;
  requireValid(record.sequence === applied, "DELIVERY_GAP");
  const { job } = record;
  const history = Object.values(job.history).find((items) => items.at(-1).plan.task_id === taskId);
  requireValid(history && key === job.key, "INTENT");
  const entry = structuredClone(history.at(-1));
  const identity = digest([job.key, entry.plan]);
  if (intent.identity || intent.creating || intent.id) requireValid(identity === intent.identity, "INTENT");
  requireValid(!entry.report && (!entry.check_run_id || entry.check_run_id === intent.id) &&
    (!intent.result || intent.result === digest(entry.result)), "INTENT");
  if (entry.result) {
    requireValid(entry.check_run_id, "INTENT");
    intent.result = digest(entry.result);
    db.save();
  }
  entry.creating = intent.creating;
  entry.check_run_id = intent.id;
  if (intent.creating) {
    const independent = record.latest[entry.plan.scope].check_run_id;
    requireValid(id(independent), "UNRESOLVED");
    entry.check_run_id = independent;
  }
  const persist = () => {
    intent.identity = identity;
    intent.creating = entry.creating;
    db.save();
  };
  const recheck = async (afterWrite = false) => {
    const held = services.gate.status(key);
    requireValid(db.current() && held?.task === taskId && !held.conflict, "REPORT_CONFLICT");
    await unchanged(services, record, afterWrite ? entry.check_run_id : intent.id);
  };
  await report(services.github, entry, history, persist, services.now, recheck);
  await recheck(true);
  intent.id = entry.check_run_id;
  entry.creating = false;
  persist();
  return { check_run_id: entry.check_run_id, report: entry.report };
}

// The shared gate also survives a generic BOOT_DENIED, a failed response,
// and a controller process dying after the reporter returned.
export async function reconcile(services, entry, save) {
  const { task_id: task, candidate_key: key } = entry.plan;
  const gate = services.gate;
  let reportAudit;
  try {
    // A cancellation can be pending even before its channel append.
    // Do not turn it into an in-flight revocation by opening a new gate.
    if (!gate.status(key)) {
      const ready = await snapshot(services, "report", task);
      requireValid(ready.sequence === services.sequence(), "DELIVERY_GAP");
    }
    gate.begin(key, task, services.sequence());
    // A crash may have left a witnessed report and an outstanding gate.
    // Finish the second read only, without invoking the writer again.
    const { check_run_id, report } = entry.report ? entry : await services.reporter(task);
    requireValid(check_run_id && id(check_run_id) && (!entry.check_run_id || entry.check_run_id === check_run_id), "CHECK_ID");
    const run = await services.github.get("/check-runs/" + check_run_id);
    checkIdentity(run, entry.plan);
    requireValid(run.id === check_run_id, "CHECK_ID");
    if (entry.result) confirmed(run, { ...entry, check_run_id, report });
    else requireValid(!report && run.status === "in_progress" && run.conclusion === null, "NOT_PENDING");
    try {
      const record = await trusted(services, "report", task, check_run_id);
      requireValid(record.job.key === key && Object.values(record.latest).some((r) =>
        r.task_id === task && r.check_run_id === check_run_id), "CHECK_ID");
      requireValid(services.caughtUp() && record.sequence === services.sequence(), "DELIVERY_GAP");
    } catch (cause) {
      if (entry.result && definite(cause)) reportAudit = auditFailure(cause, { ...entry, check_run_id }, "report", services);
      throw reportAudit ?? cause;
    }
    entry.check_run_id = check_run_id;
    if (report) entry.report = report;
    save();
    gate.complete(key, task);
  } catch (error) {
    if (reportAudit) {
      entry.conflict = true;
      /** @type {{status: string, cause?: unknown}} */
      let freeze = { status: "confirmed" };
      try {
        if (!gate.status(key)) gate.begin(key, task, services.sequence());
        gate.freeze(key, task);
      } catch (cause) { freeze = { status: "unknown", cause }; }
      Object.defineProperty(reportAudit, "freeze", { value: Object.freeze(freeze) });
      throw reportAudit;
    }
    if (gate.status(key)?.conflict || definite(error)) {
      if (!gate.status(key)) gate.begin(key, task, services.sequence());
      gate.freeze(key, task);
      entry.conflict = true;
      throw new Error("REPORT_CONFLICT");
    }
    throw error;
  }
}

async function report(client, entry, history, save, now, guard) {
  const { plan, result } = entry;
  requireValid(client.write, "NO_REPORTER");
  const list = async () => (await listRuns(client, plan.tested_sha)).filter((run) => run.name === plan.name);
  let runs = await list();
  for (const previous of history.slice(0, -1)) {
    confirmed(runs.find((r) => r.id === previous.check_run_id), previous);
  }
  const matching = () => runs.find((run) => run.external_id === plan.task_id);
  // On an ambiguous POST, subsequent invocations only reconcile. Never blindly
  // issue a second create or adopt an unrelated green run.
  if (!entry.creating && !entry.check_run_id) {
    requireValid(!result && runs.length === plan.generation - 1 &&
      runs.every((r) => r.app?.id === plan.app_id && r.status === "completed"), "CONFLICT");
    entry.creating = true;
    save();
    // The journal fsync and witness commit may outlive the checked prefix.
    // Only a failed preflight proves no request was sent. A crash or a
    // transport failure leaves creating set for read-only reconciliation.
    try { await guard(); }
    catch (error) {
      entry.creating = false;
      save();
      throw error;
    }
    let response;
    entry.writing = true;
    try {
      response = await client.write("/check-runs", "POST", {
        name: plan.name, head_sha: plan.tested_sha, external_id: plan.task_id, status: "in_progress", started_at: utc(now()),
      });
    } catch {
      // A lost response can still mean GitHub committed the write.
    }
    if (response) {
      checkIdentity(response, plan);
      entry.check_run_id = response.id;
      await guard(true);
    }
    runs = await list();
    const created = matching();
    if (created) {
      entry.writing = true;
      requireValid(!entry.check_run_id || entry.check_run_id === created.id, "CHECK_ID");
      entry.check_run_id = created.id;
      await guard(true);
    }
  }
  const run = matching();
  if (!run && entry.creating && runs.length === plan.generation - 1) throw new Error("UNRESOLVED");
  requireValid(run && runs.length === plan.generation && runs.every((r) => r.app?.id === plan.app_id &&
    (r.id === run.id || (r.id < run.id && r.external_id !== plan.task_id && r.status === "completed"))), "CONFLICT");
  checkIdentity(run, plan);
  requireValid(!entry.check_run_id || run.id === entry.check_run_id, "CHECK_ID");
  entry.check_run_id = run.id;
  save();
  if (!result) {
    requireValid(run.status === "in_progress" && run.conclusion === null, "NOT_PENDING");
    return;
  }
  const conclusion = conclusions[result.reason];
  requireValid(conclusion && (plan.selected ? conclusion !== "skipped" : conclusion === "skipped"), "CONCLUSION");
  const body = JSON.stringify(summary(plan, result));
  if (run.status === "in_progress") {
    await guard();
    entry.writing = true;
    try {
      const updated = await client.write("/check-runs/" + run.id, "PATCH", {
        status: "completed", conclusion, output: { title: result.reason, summary: body },
      });
      checkIdentity(updated, plan);
      requireValid(updated.id === run.id, "CHECK_ID");
    } catch (error) {
      if (definite(error)) throw error;
      // Read back before retrying the same immutable result against this ID.
    }
    await guard(true);
  }
  const updated = await client.get("/check-runs/" + run.id);
  checkIdentity(updated, plan);
  requireValid(updated.id === run.id && updated.status === "completed" && updated.conclusion === conclusion &&
    updated.output?.summary === body, "READBACK");
  entry.report = {
    schema: 1, task_id: plan.task_id, generation: plan.generation, app_id: plan.app_id, check_run_id: run.id,
    external_id: plan.task_id, name: plan.name, head_sha: plan.tested_sha, status: updated.status, conclusion,
    reason: result.reason, decision_digest: plan.decision_digest, receipt_digest: result.receipt_digest ?? null,
    summary_digest: digest(body), reported_at: utc(now()),
  };
  save();
}
