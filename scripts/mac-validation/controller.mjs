import { isDeepStrictEqual } from "node:util";
import { commands, configCheck, digest, exact, hex, limits, repoId, requireValid, scopes, sha, task, time, utc } from "./policy.mjs";
import { inspect, resolve, schedule } from "./intake.mjs";
import { exchange, isolation, lease, observation, resultOf, terminalResult } from "./manager.mjs";
import { nativeRun } from "./native.mjs";
import { approval, checkpointBinding, signed } from "./trust.mjs";
import { validateJob } from "./store.mjs";
import { auditRejection, verifyFailure, reconcile, verifyCandidate } from "./checks.mjs";

const auditReasons = new Set(["CHECK_ID", "CHECK_IDENTITY", "READBACK", "UNTRUSTED", "DRIFT", "REVOKED", "FROZEN",
  "INTENT", "AUTHORITY", "SIGNATURE", "SEMANTICS", "MEASUREMENT", "BINDING", "CLEANUP", "GENERATION", "UNSIGNED_CANCEL"]);

/** @import { Scope, Request, Candidate, Services, Result, Entry, Job, Ledger, Save } from "./contracts.js" */

/** @param {Candidate} candidate @param {Scope} scope @param {number} generation @param {number} now */
function attempt(candidate, scope, generation, now) {
  return { plan: task(candidate, scope, generation), queued_at: utc(now), expires_at: utc(now + limits.queue) };
}
/** @param {Job} job */
function latest(job) {
  return scopes.map((scope) => {
    const entry = job.history[scope].at(-1);
    requireValid(entry, "HISTORY");
    return entry;
  });
}
/** @param {Ledger} state @param {Request} request @param {number} now @param {Services} services */
function authorize(state, request, now, services) {
  const job = Object.values(state.jobs).find((item) => item.key === request.subject ||
    latest(item).some((entry) => entry.plan.task_id === request.subject));
  requireValid(job && !job.stale && !job.conflict && !job.revocation && job.request.tested_sha === request.tested_sha, "SUBJECT");
  const grant = { ...request, accepted_at: utc(now) };
  if (request.action === "revoke") {
    requireValid(request.subject === job.key, "SUBJECT");
    job.revocation = grant;
    return;
  }
  if (request.action === "approve") {
    requireValid(request.subject === job.key && job.review && !job.approved, "APPROVAL");
    job.grant = grant;
    job.approved = true;
    for (const entry of latest(job)) {
      entry.queued_at = utc(now);
      entry.expires_at = utc(now + limits.queue);
    }
    return;
  }
  const entry = latest(job).find((item) => item.plan.task_id === request.subject);
  requireValid(entry?.plan.selected, "TASK");
  if (request.action === "cancel") {
    requireValid(entry.result?.reason !== "PASS", "CANCEL");
    entry.cancellation ??= grant;
    entry.cancel = true;
    return;
  }
  requireValid(request.action === "retry" && !state.quarantine && entry.report && entry.result &&
    entry.report.conclusion !== "success" && (entry.result.cleanup_digest || !entry.lease), "RETRY");
  requireValid(!services.config.adoption, "ADOPTION_SINGLE_EXECUTION");
  // Reject this request explicitly. Deferring it in the inbox would also
  // prevent the old generation from completing its outstanding read.
  const held = services.gate.status(job.key);
  requireValid(!held?.conflict, "REPORT_CONFLICT");
  requireValid(!held && services.gate.retryPending(request.request, digest(request)) === false, "REPORT_PENDING");
  const { scope, generation } = entry.plan;
  job.history[scope].push({ ...attempt(job.candidate, scope, generation + 1, now), authorization: grant });
}

/** @param {Ledger} state @param {Request} request @param {Services} services */
export async function enqueue(state, request, services, delivery, accepted = services.now()) {
  const now = accepted;
  if (request.action) {
    if (services.config.adoption && ["cancel", "revoke"].includes(request.action))
      await services.authority({ operation: "adoption", method: "withdraw", args: {} });
    authorize(state, request, now, services);
    return;
  }
  if (request.invalidate) {
    const pull = await services.github.get("/pulls/" + request.invalidate);
    requireValid(pull.number === request.invalidate && pull.base.repo.id === repoId &&
      ["open", "closed"].includes(pull.state), "INVALIDATION");
    if (pull.state === "open" && pull.base.ref === "qqb_main") return;
    for (const job of Object.values(state.jobs)) {
      const prior = job.request;
      if (prior.pr === request.invalidate && prior.tested_sha === request.tested_sha &&
        prior.source_repo_id === request.source_repo_id && prior.source_ref === request.source_ref &&
        pull.head.sha === prior.tested_sha && pull.head.repo?.id === prior.source_repo_id &&
        "refs/heads/" + pull.head.ref === prior.source_ref && pull.base.ref === request.target) job.stale = true;
    }
    return;
  }
  const adoptionTarget = services.config.adoption && ((request.event === "pr" && request.pr === 42 &&
    request.tested_sha !== services.config.adoption.record.executed_sha) || request.event === "push" &&
    await services.authority({ operation: "adoption", method: "route", args: { subject: request.tested_sha, event: "push" } }));
  if (adoptionTarget) {
    // This event belongs to the separate evidence-only verifier. Never create
    // attempts, leases or manager calls for a planned target (or an unknown one).
    const verified = await services.authority({ operation: "adoption", method: "observe",
      args: { request, delivery } });
    requireValid(verified.observed === true && [1, 2].includes(verified.reports?.length), "ADOPTION_UNVERIFIED");
    if (request.event === "push") {
      requireValid(request.before === state.cursor && verified.transfer, "PUSH_GAP");
      const { transfer, ...observation } = verified;
      state.adoption_transfers ??= [];
      state.adoption_transfers.push({ request: structuredClone(request), delivery,
        observation: structuredClone(observation), proof: transfer });
      state.cursor = request.tested_sha;
    }
    return;
  }
  // In this deployment ordinary notifications are observations only. The
  // signed pr42 intent is the sole execution source, independent of arrival order.
  if (services.config.adoption && !request.authorization) return;
  const { candidate, key, review } = await inspect(request, services);
  if (state.jobs[key]) {
    requireValid(!state.jobs[key].stale && !state.jobs[key].conflict, "STALE");
    return key;
  }
  if (request.event === "push") {
    requireValid(request.before === state.cursor, "PUSH_GAP");
    state.cursor = candidate.tested_sha;
  }
  let conflict;
  for (const job of Object.values(state.jobs)) {
    const prior = job.request;
    if (prior.event !== "pr") continue;
    if (request.event === "pr" && prior.tested_sha === request.tested_sha) {
      job.conflict = key;
      conflict = job.key;
    } else if ((request.event === "push" && prior.base_sha !== state.cursor) ||
      (request.event === "pr" && prior.pr === request.pr)) job.stale = true;
  }
  state.jobs[key] = { key, request, candidate, review, approved: false, delivery, created_at: utc(now), conflict,
    history: { install: [attempt(candidate, "install", 1, now)], processtree: [attempt(candidate, "processtree", 1, now)] } };
  return key;
}

/** @param {Job} job @param {Services} services */
async function current(job, services) {
  validateJob(job, services.config, services.keys);
  requireValid(!job.stale && !job.conflict && !job.revocation && (!job.review || job.approved), "UNAPPROVED");
  const fresh = await inspect(job.request, services);
  requireValid(fresh.key === job.key && fresh.review === job.review && isDeepStrictEqual(job.candidate, fresh.candidate), "STALE");
}

/** @param {Ledger} state @param {Entry} entry @param {Result} result @param {number} now @param {Save} save */
function finish(state, entry, result, now, save) {
  requireValid(!entry.result);
  const observed = entry.observation ?? { execution: entry.lease ? "unknown" : "not_started", exit_code: null, signal: null };
  entry.result = { ...observed, ...result, first_reason: entry.first_reason ?? result.first_reason ?? entry.revoked?.reason ?? result.reason };
  if (result.execution === "unknown" && observed.execution !== "unknown") Object.assign(entry.result, observed);
  entry.completed_at = utc(now);
  if (result.reason === "CLEANUP") {
    state.quarantine = true;
    delete entry.result.cleanup_digest;
  }
  if (state.slot === entry.plan.task_id) state.slot = null;
  save();
}

/** @param {Ledger} state @param {Entry} entry @param {Services} services @param {Save} save @param {string} reason */
async function destroy(state, entry, services, save, reason) {
  const { now, manager } = services;
  entry.revoked ??= { reason, at: utc(now()) };
  save();
  let result;
  try {
    requireValid(manager && entry.lease, "LEASE");
    let response;
    if (entry.recover) {
      try { response = await exchange(manager, "read", entry.lease); }
      catch { /* A crash may have preceded allocation. Tombstone it below. */ }
    }
    response ??= await exchange(manager, "destroy", entry.lease, undefined, entry.isolation?.kind === "native-v1"
      ? { binding: digest(entry.lease), cause: entry.revoked.reason, at: time(entry.revoked.at) } : undefined);
    const observed = observation(response.observation);
    if (observed.execution === "started" && entry.observation?.exit_code == null && entry.observation?.signal == null)
      entry.observation = observed;
    const first = response.first_reason;
    if (first && ["TEST", "TIMEOUT", "CANCELLED", "ISOLATION", "AUTHORITY_UNAVAILABLE", "WITNESS", "SUPERVISOR"].includes(first))
      entry.first_reason ??= first;
    if (typeof response.revoked_at === "number" && Number.isSafeInteger(response.revoked_at) && response.revoked_at <= now() &&
      response.revoked_at >= time(entry.lease.issued_at) && response.revoked_at < time(entry.revoked.at)) {
      entry.revoked.at = utc(response.revoked_at);
    }
    save();
    if (response.state === "cleaning") throw new Error("PENDING");
    if (response.cleanup) requireValid(time(response.cleanup.verified_at) <= time(entry.revoked.at) + limits.destroy, "CLEANUP");
    requireValid(["destroyed", "quarantined"].includes(response.state) &&
      (!entry.isolation || isDeepStrictEqual(response.isolation, entry.isolation)), "RECOVERY");
    result = terminalResult(entry.plan, entry.lease, response, now());
  } catch {
    if (now() < time(entry.revoked.at) + limits.destroy) throw new Error("DESTROY_PENDING");
  }
  if (!result) {
    entry.failureProof = "pending";
    result = { reason: "CLEANUP" };
  } else {
    // A cleaning frame is provisional. Only the validated terminal frame
    // includes the final wait evidence recovered during destruction.
    if (result.first_reason !== "MISSING" || !entry.first_reason) entry.first_reason = result.first_reason;
  }
  finish(state, entry, result, now(), save);
}

// The local deadline has already expired. A fresh read can supply missing
// evidence, never free the slot, reissue work or recover a successful result.
/** @param {Entry} entry @param {Services} services @param {Save} save */
export async function completeFailure(entry, services, save) {
  const { manager, now } = services;
  requireValid(entry.failureProof === "pending" && entry.result?.reason === "CLEANUP" && !entry.report &&
    entry.revoked && entry.lease && manager, "PENDING");
  const reply = await exchange(manager, "read", entry.lease);
  const proof = terminalResult(entry.plan, entry.lease, reply, now());
  entry.revoked.at = verifyFailure(entry, reply, proof, now());
  entry.result = proof;
  entry.observation = observation(reply.observation);
  entry.first_reason = proof.first_reason;
  entry.failureProof = "verified";
  save();
}

/** @param {Ledger} state @param {Entry} entry @param {Services} services @param {Save} save */
async function serviceSlot(state, entry, services, save) {
  const { manager, now } = services;
  const token = entry.lease;
  const heartbeat = entry.heartbeat;
  requireValid(manager && token && heartbeat, "LEASE");
  const revoke = (/** @type {string} */ reason) => destroy(state, entry, services, save, reason);
  if (entry.revoked || entry.cancel) return revoke("CANCELLED");
  const expired = () => now() >= time(token.expires_at) ? "TIMEOUT"
    : now() - time(heartbeat) >= limits.heartbeat ? "MISSING" : null;
  const initialFailure = expired();
  if (initialFailure) return revoke(initialFailure);
  if (entry.recover) return revoke("MISSING");
  let reply;
  try {
    reply = await exchange(manager, "poll", token);
  } catch {
    const failure = expired();
    if (failure) return revoke(failure);
    throw new Error("HEARTBEAT_PENDING");
  }
  const failure = expired();
  if (failure) return revoke(failure);
  try {
    if (reply.state === "destroyed" || reply.state === "quarantined" && reply.first_reason) {
      entry.recover = true;
      return revoke("MISSING");
    }
    if (reply.state === "running") {
      entry.heartbeat = utc(now());
      save();
      return;
    }
    isolation(reply.isolation, entry.plan.image_digest, token);
    requireValid(isDeepStrictEqual(reply.isolation, entry.isolation), "ISOLATION");
    const result = resultOf(entry.plan, token, reply, now());
    finish(state, entry, result, now(), save);
  } catch (error) {
    if (error instanceof Error && error.message === "CLEANUP" && reply.receipt) {
      // Validate the measurement separately. Never turn a cleanup failure
      // into a successful receipt or invent a cleanup timestamp.
      try {
        const r = reply.receipt;
        requireValid(r.task_id === token.task_id && r.lease_digest === token.lease_digest &&
          r.input_digest === token.input_digest && r.tested_sha === token.tested_sha && r.generation === token.generation);
        if (reply.isolation?.kind === "native-v1") nativeRun(token, reply.isolation, r, now());
        entry.observation = observation({ execution: "started", exit_code: r.exit_code, signal: r.signal });
        entry.first_reason = r.timed_out ? "TIMEOUT" : r.exit_code !== 0 || r.signal !== null ||
          (reply.isolation?.kind !== "native-v1" && !isDeepStrictEqual(r.cases, commands[entry.plan.scope].cases)) ? "TEST" : "CLEANUP";
      } catch { /* Without a bound measurement the exit remains unknown. */ }
    }
    if ((error instanceof Error && error.message === "CLEANUP") || !reply.cleanup) {
      return revoke("CLEANUP");
    }
    return revoke("MISSING");
  }
}

/** @param {Ledger} state @param {Job} job @param {Entry} entry @param {Services} services @param {Save} save */
async function start(state, job, entry, services, save) {
  const { now, manager, git } = services;
  const { plan } = entry;
  if (entry.cancel) return finish(state, entry, { reason: "CANCELLED" }, now(), save);
  if (now() >= time(entry.expires_at)) {
    return finish(state, entry, { reason: entry.waiting ? "QUEUE_EXPIRED" : "NO_EXECUTOR" }, now(), save);
  }
  if (state.slot || state.quarantine || !manager) return;
  // The pending Check Run may have taken time to create and reconcile.
  await current(job, services);
  const source = git.source(plan.tree);
  requireValid(source.tree === plan.tree && hex(source.input_digest), "INPUT");
  if (now() >= time(entry.expires_at)) return finish(state, entry, { reason: entry.waiting ? "QUEUE_EXPIRED" : "NO_EXECUTOR" }, now(), save);
  services.guard();
  const token = lease(plan, source, now());
  // Reserve durably before any operation that could allocate a guest. After
  // a crash, a partially dispatched attempt can only be revoked, never re-sent.
  state.slot = plan.task_id;
  entry.lease = token;
  entry.observation = { execution: "not_started", exit_code: null, signal: null };
  entry.heartbeat = token.issued_at;
  save();
  let failure = "PREPARATION";
  try {
    const ready = await exchange(manager, "prepare", token);
    if (ready.state === "unavailable" && ready.allocated === false) {
      state.slot = null;
      delete entry.lease;
      delete entry.heartbeat;
      save();
      return;
    }
    failure = "ISOLATION";
    requireValid(ready.state === "ready");
    isolation(ready.isolation, plan.image_digest, token);
    entry.isolation = ready.isolation;
    save();
    failure = "PREPARATION";
    requireValid(now() < time(entry.expires_at));
    failure = "MISSING";
    requireValid(now() - time(token.issued_at) < limits.heartbeat);
    entry.observation = observation();
    save();
    services.guard();
    const response = await exchange(manager, "execute", token, source);
    requireValid(response.state === "running" && now() - time(token.issued_at) < limits.heartbeat);
    entry.observation = observation(response.observation);
    requireValid(entry.observation.execution === "started", "ACK");
    entry.dispatched = true;
    entry.heartbeat = utc(now());
    save();
  } catch {
    entry.first_reason ??= failure;
    return destroy(state, entry, services, save, failure);
  }
}

/** @param {Ledger} state @param {Save} save @param {Services} services */
export async function tick(state, save, services, heartbeatOnly = false) {
  const { github, config, now } = services;
  configCheck(config);
  const jobs = Object.values(state.jobs);
  /** @type {Array<{code: string, task_id?: string, reason?: string, stage?: string, audit_code?: string,
   * freeze?: {status: string}, registration?: {status: string}}>} */
  const alerts = [];
  /** @param {string} code @param {Entry} [entry] */
  const alert = (code, entry) => alerts.push({ code, task_id: entry?.plan.task_id });
  if (state.slot) {
    const owner = jobs.find((job) => latest(job).some((e) => e.plan.task_id === state.slot));
    requireValid(owner, "OWNER");
    const active = latest(owner).find((e) => e.plan.task_id === state.slot);
    requireValid(active, "TASK");
    if (owner.stale || owner.revocation) active.cancel = true;
    try {
      if (!active.dispatched) await destroy(state, active, services, save, "MISSING");
      else await serviceSlot(state, active, services, save);
    } catch { alert("MANAGER_PENDING", active); }
  }
  // Never enter potentially slow pagination, source extraction or reporting
  // while another task needs a heartbeat. The manager times out independently.
  if (state.quarantine && heartbeatOnly) alert("QUARANTINE");
  if (state.slot || heartbeatOnly) return alerts;
  if (!services.caughtUp() || Object.keys(state.inbox).length) return [{ code: "DELIVERY_GAP" }];
  const deadline = now() + 30_000;
  try {
    if (await resolve(github, "refs/heads/qqb_main") !== state.cursor) {
      alert("PUSH_GAP");
      return alerts;
    }
  } catch {
    alert("RECONCILE");
    return alerts;
  }
  for (const job of jobs) {
    if (now() >= deadline) { alert("BUDGET"); break; }
    if (job.conflict || job.revocation) { alert(job.conflict ? "AMBIGUOUS_HEAD" : "REVOKED"); continue; }
    const gate = services.gate.status(job.key);
    if (gate?.conflict) {
      job.conflict = gate.task;
      save();
      alert("REPORT_CONFLICT");
      continue;
    }
    const pending = latest(job).filter((e) => !e.report || e.plan.task_id === gate?.task);
    if (gate) pending.sort((a, b) => Number(b.plan.task_id === gate.task) - Number(a.plan.task_id === gate.task));
    if (!pending.length) continue;
    if (job.stale) continue;
    if (job.review && !job.approved) {
      alert("REVIEW", pending[0]);
      continue;
    }
    try {
      await current(job, services);
    } catch (error) {
      if (error instanceof Error && ["STALE_PR", "STALE_REF", "STALE_BASE"].includes(error.message)) {
        const held = services.gate.status(job.key);
        const task = held?.task ?? pending[0].plan.task_id;
        if (!held) services.gate.begin(job.key, task, state.sequence);
        services.gate.freeze(job.key, task);
        job.conflict = task;
      }
      for (const e of pending) if (e.lease && !e.result) e.cancel = true;
      save();
      alert(job.conflict ? "REPORT_CONFLICT" : "RECHECK", pending[0]);
      continue;
    }
    for (const entry of pending) {
      const { plan } = entry;
      try {
        requireValid(isDeepStrictEqual(plan, task(job.candidate, plan.scope, plan.generation)), "PLAN");
        if (!entry.result && state.slot !== plan.task_id) {
          await reconcile(services, entry, save);
          if (!plan.selected) finish(state, entry, { reason: "UNMATCHED" }, now(), save);
          else if (now() < deadline) {
            await start(state, job, entry, services, save);
            if (state.slot) {
              for (const other of jobs.flatMap(latest)) {
                if (other !== entry && !other.result && other.plan.selected) other.waiting = true;
              }
              save();
              return alerts;
            }
          } else { alert("BUDGET"); return alerts; }
        }
        if (entry.result) {
          if (!["PASS", "UNMATCHED"].includes(entry.result.reason)) alert(entry.result.reason, entry);
          if (entry.failureProof === "pending") { alert("UNREPORTED", entry); return alerts; }
          await current(job, services);
          await reconcile(services, entry, save);
        }
      } catch (error) {
        if (auditRejection(error, services, entry)) {
          job.conflict = entry.plan.task_id;
          const cause = error instanceof Error ? error.cause : undefined;
          const reason = cause instanceof Error && auditReasons.has(cause.message) ? cause.message : "AUDIT_INVALID";
          let registration = "confirmed";
          try { save(); } catch { registration = "unknown"; }
          // Only bounded status and reason codes leave this ordinary API.
          const freeze = error instanceof Error && "freeze" in error && error.freeze && typeof error.freeze === "object" &&
            "status" in error.freeze && error.freeze.status === "confirmed" ? "confirmed" : "unknown";
          alerts.push({ code: "REPORT_CONFLICT", audit_code: "AUDIT_INVALID", task_id: entry.plan.task_id, stage: "report",
            reason: checkpointBinding(cause) ? "CHECKPOINT_BINDING" : reason,
            freeze: { status: freeze },
            registration: { status: registration } });
          return alerts;
        }
        if (error instanceof Error && error.message === "REPORT_CONFLICT") {
          job.conflict = entry.plan.task_id;
          save();
          alert("REPORT_CONFLICT", entry);
          return alerts;
        }
        alert("UNREPORTED", entry);
        if (state.slot) return alerts;
        break;
      }
    }
  }
  if (state.quarantine) alert("QUARANTINE");
  return alerts;
}

/** @param {Job} job @param {Services} services */
export async function audit(job, services) {
  await current(job, services);
  for (const entry of latest(job)) {
    requireValid(entry.report && entry.result && ["PASS", "UNMATCHED"].includes(entry.result.reason), "UNREPORTED");
  }
  const reports = await verifyCandidate(services, job);
  for (const [i, entry] of latest(job).entries()) {
    requireValid(reports[i].check_run_id === entry.report?.check_run_id &&
      reports[i].summary_digest === entry.report?.summary_digest, "READBACK");
  }
  return reports;
}

/** @param {Ledger} state */
export function statistics(state) {
  return Object.values(state.jobs).flatMap((job) => scopes.flatMap((scope) => job.history[scope].map((entry) => ({
    candidate: job.key, task_id: entry.plan.task_id, scope, generation: entry.plan.generation,
    command: commands[scope], reason: entry.result?.reason ?? "PENDING", reported: Boolean(entry.report),
    queued_ms: entry.lease || entry.completed_at ? time(entry.lease?.issued_at ?? entry.completed_at ?? entry.queued_at) - time(entry.queued_at) : null,
    first_reason: entry.result?.first_reason, execution: entry.result?.execution ?? entry.observation?.execution,
    signal: entry.result?.signal ?? null, cleanup: entry.result?.cleanup_digest ?? null,
    duration_ms: entry.result?.duration_ms ?? null, exit_code: entry.result?.exit_code ?? null,
  }))));
}

// Only the external ingress retains raw webhook bytes. The signed header
// binds them by digest; a gap is filled from the same authenticated source.
export async function stage(state, save, services, item) {
  const { record, signature } = item;
  signed(services.keys.channel, "delivery", record, signature);
  exact(record, "sequence deployment delivery event digest captured_at semantics");
  const seq = record.sequence;
  requireValid(record.deployment === services.config.deployment && Number.isSafeInteger(seq) && seq > 0 &&
    seq <= state.received + 1024 && hex(record.digest), "DELIVERY");
  const existing = state.deliveries[record.delivery];
  if (existing || seq <= state.sequence) {
    requireValid(existing?.sequence === seq && existing.header === digest(record), "REPLAY");
    return;
  }
  requireValid(!state.inbox[seq] || state.inbox[seq].signature === signature, "CONFLICT");
  state.inbox[seq] ??= { record, signature };
  save();
}

// The transport prefix and applied prefix are distinct. Only persist decoded,
// allow-listed facts. A predecessor can arrive at a higher delivery number.
async function collect(state, save, services, highWater, deadline) {
  requireValid(Number.isSafeInteger(highWater) && highWater >= state.received, "ROLLBACK");
  for (let n = 0; n < 8 && state.received < highWater && services.now() < deadline; n++) {
    const seq = state.received + 1;
    const signal = AbortSignal.timeout(Math.min(5000, Math.max(1, deadline - services.now())));
    const item = await Promise.race([services.delivery(seq, signal), new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(new Error("DELIVERY_TIMEOUT")), { once: true }))]);
    requireValid(item.record.sequence === seq, "GAP");
    const { record, request } = item;
    requireValid(!item.envelope && request && record.semantics === digest([record.digest, request]) &&
      time(record.captured_at) <= services.now() && !state.deliveries[record.delivery] &&
      !Object.values(state.inbox).some((p) => p.record.delivery === record.delivery && p.record.sequence !== seq), "DELIVERY");
    exact(item, "record request signature");
    exact(request, request.action ? "action subject ref tested_sha request authorization" : request.invalidate ?
      "invalidate tested_sha source_repo_id source_ref target" : ({
        pr: "event ref pr source_repo_id source_ref tested_sha base_sha"+(request.authorization?" request authorization":""), push: "event ref before tested_sha",
        manual: "event ref tested_sha request authorization",
      })[request.event]);
    if (request.authorization) {
      exact(request.authorization, "record signature");
      exact(request.authorization.record, "schema deployment request_id action ref sha target_sha expires_at subject"+
        (request.event==="pr"?" repo_id pr source_repo_id source_ref base_sha":""));
      approval(request, services.config, services.keys, time(record.captured_at));
    }
    await stage(state, save, services, item);
    Object.assign(state.inbox[seq], { request, received_at: utc(services.now()), fingerprint: record.digest });
    state.received = seq;
    save();
  }
}

function applied(state, save, item, key, rejection, at) {
  const { record, signature, fingerprint, received_at } = item;
  state.deliveries[record.delivery] = {
    fingerprint, received_at, key, rejection, sequence: record.sequence,
    header: digest(record), proof: { record, signature },
  };
  if (item.request.action) state.outcomes[record.delivery] = {
    record, signature, rejected: rejection ?? null, decided_at: utc(at),
  };
  delete state.inbox[record.sequence];
  while (state.sequence < state.received && !state.inbox[state.sequence + 1]) state.sequence++;
  save();
}

export async function drain(state, save, services, highWater) {
  const deadline = services.now() + 15_000;
  async function settle() {
    for (const [id, outcome] of Object.entries(state.outcomes)) {
      await services.settle(outcome);
      delete state.outcomes[id];
      save();
    }
  }
  await settle();
  await collect(state, save, services, highWater, deadline);
  const deferred = new Set();
  const pending = () => Object.values(state.inbox).filter((p) => p.request && !deferred.has(p));
  const stop = ({ request }) => Object.values(state.jobs).some((job) =>
    request.action === "revoke" && job.key === request.subject ||
    request.action === "cancel" && latest(job).some((e) => e.plan.task_id === request.subject));
  for (let n = 0; n < 8 && services.now() < deadline; n++) {
    const items = pending();
    const item = items.find(stop) ?? (!state.slot && items.find(({ request: r }) =>
      r.event !== "push" || r.before === state.cursor || Object.values(state.jobs).some((j) =>
        j.request.event === "push" && j.request.before === r.before && j.request.tested_sha === r.tested_sha)));
    if (!item) break;
    const { request, record } = item;
    let key;
    let rejection;
    const at = services.now();
    // A withdrawal was already effective at the signed capture time.
    const accepted = ["cancel", "revoke"].includes(request.action) ? time(record.captured_at) : at;
    {
      try {
        if (request.authorization) approval(request, services.config, services.keys, accepted);
        if (request.event === "pr") {
          requireValid(request.source_repo_id === repoId || services.config.fork_association === true, "FORK_ASSOCIATION");
          // Distinguish a proven supersession from unavailable merge metadata.
          const pull = await services.github.get("/pulls/" + request.pr);
          requireValid(pull.number === request.pr && pull.base.repo.id === repoId &&
            ["open", "closed"].includes(pull.state) && typeof pull.base.ref === "string" &&
            sha(pull.head.sha) && sha(pull.base.sha), "PULL");
          if (pull.state === "closed" || pull.head.sha !== request.tested_sha ||
            pull.base.ref !== "qqb_main" || pull.base.sha !== request.base_sha ||
            pull.head.repo?.id !== request.source_repo_id || "refs/heads/" + pull.head.ref !== request.source_ref)
            rejection = "SUPERSEDED";
        }
        if (!rejection) key = await enqueue(state, request, services, record.delivery, accepted);
      } catch (error) {
        if (!(error instanceof Error) || !["EXPIRED", "STALE", "STALE_REF", "SUBJECT", "TASK", "RETRY",
          "REPORT_PENDING", "REPORT_CONFLICT", "APPROVAL", "CANCEL", "FORK_ASSOCIATION"].includes(error.message)) {
          deferred.add(item);
          continue;
        }
        rejection = error.message;
      }
    }
    applied(state, save, item, key, rejection, at);
    await settle();
  }
  return state.sequence;
}

// Called by the independent clock even while the controller lock is busy.
export async function captureSlot(db, services) {
  const now = services.now();
  const slot = utc(now).slice(0, 10) + "T03:23:00.000Z";
  requireValid(now >= time(slot) && now < time(slot) + 60_000, "SLOT");
  if (!db.state[slot]) {
    const request = await schedule(services.github, now);
    requireValid(services.now() < time(slot) + 60_000, "SLOT");
    db.state[slot] = request;
    db.save();
  }
  return db.state[slot];
}

export async function consumeSlots(state, save, services, slots) {
  for (const [slot, request] of Object.entries(slots)) {
    if (state.deliveries[slot]) continue;
    requireValid(request.event === "schedule" && request.request === slot &&
      slot.endsWith("T03:23:00.000Z") && time(slot) <= services.now(), "SLOT");
    const key = await enqueue(state, request, services, slot);
    state.deliveries[slot] = { key, fingerprint: digest(slot), received_at: slot };
    save();
  }
}
