import { isDeepStrictEqual } from "node:util";
import { commands, configCheck, digest, exact, hex, limits, repoId, requireValid, scopes, task, time, utc } from "./policy.mjs";
import { inspect, receive, resolve, schedule } from "./intake.mjs";
import { exchange, isolation, lease, observation, resultOf } from "./manager.mjs";
import { signed } from "./trust.mjs";
import { validateJob } from "./store.mjs";
import { reconcile, verifyCandidate } from "./checks.mjs";

/** @import { Scope, Envelope, Request, Candidate, Services, Result, Entry, Job, Ledger, Save } from "./contracts.js" */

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
/** @param {Ledger} state @param {Request} request @param {number} now */
function authorize(state, request, now) {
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
    requireValid(!entry.result);
    entry.cancellation = grant;
    entry.cancel = true;
    return;
  }
  requireValid(request.action === "retry" && !state.quarantine && entry.report && entry.result &&
    entry.report.conclusion !== "success" && (entry.result.cleanup_digest || !entry.lease), "RETRY");
  const { scope, generation } = entry.plan;
  job.history[scope].push({ ...attempt(job.candidate, scope, generation + 1, now), authorization: grant });
}

/** @param {Ledger} state @param {Request} request @param {Services} services */
async function enqueue(state, request, services, delivery) {
  const now = services.now();
  if (request.action) {
    authorize(state, request, now);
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

/** @param {Ledger} state @param {Save} save @param {Services} services @param {Envelope} [envelope] @param {{record: import("./contracts.js").DeliveryHeader,signature:string}} [header] */
export async function accept(state, save, services, envelope, header) {
  const now = services.now();
  let request;
  if (envelope !== undefined) {
    requireValid(services.keys, "KEYS");
    request = receive(envelope, services.config, services.keys, now, header);
  } else request = await schedule(services.github, now);
  const delivery = envelope?.delivery ?? request.request;
  const fingerprint = digest(envelope ? [envelope.event, envelope.body] : delivery);
  requireValid(delivery, "DELIVERY");
  const prior = state.deliveries[delivery];
  if (prior) {
    requireValid(prior.fingerprint === fingerprint, "REPLAY");
    return prior.key;
  }
  try {
    const key = await enqueue(state, request, services, delivery);
    state.deliveries[delivery] = { fingerprint, key, received_at: utc(now) };
    return key;
  } finally { save(); }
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
  entry.result = { ...observed, ...result, first_reason: entry.first_reason ?? entry.revoked?.reason ?? result.reason };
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
    const response = await exchange(manager, "destroy", entry.lease);
    if (response.state === "quarantined") {
      const observed = observation(response.observation);
      if (observed.execution === "started" && entry.observation?.exit_code == null) entry.observation = observed;
      result = { reason: "CLEANUP" };
    } else result = resultOf(entry.plan, entry.lease, response, now(), entry.revoked.reason);
  } catch {
    if (now() < time(entry.revoked.at) + limits.destroy) throw new Error("DESTROY_PENDING");
  }
  if (!result || now() > time(entry.revoked.at) + limits.destroy) result = { reason: "CLEANUP" };
  finish(state, entry, result, now(), save);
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
    if (reply.state === "running") {
      entry.heartbeat = utc(now());
      save();
      return;
    }
    isolation(reply.isolation, entry.plan.image_digest);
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
        entry.observation = observation({ execution: "started", exit_code: r.exit_code, signal: r.signal });
        entry.first_reason = r.timed_out ? "TIMEOUT" : r.exit_code !== 0 || r.signal !== null ||
          !isDeepStrictEqual(r.cases, commands[entry.plan.scope].cases) ? "TEST" : "CLEANUP";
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
    isolation(ready.isolation, plan.image_digest);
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
    return destroy(state, entry, services, save, failure);
  }
}

/** @param {Ledger} state @param {Save} save @param {Services} services */
export async function tick(state, save, services, heartbeatOnly = false) {
  const { github, config, now } = services;
  configCheck(config);
  const jobs = Object.values(state.jobs);
  /** @type {Array<{code: string, task_id?: string}>} */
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
    const pending = latest(job).filter((e) => !e.report);
    if (!pending.length) continue;
    if (job.stale) continue;
    if (job.review && !job.approved) {
      alert("REVIEW", pending[0]);
      continue;
    }
    try {
      await current(job, services);
    } catch {
      for (const e of pending) if (e.lease && !e.result) e.cancel = true;
      save();
      alert("RECHECK", pending[0]);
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
          await current(job, services);
          await reconcile(services, entry, save);
        }
      } catch {
        alert("UNREPORTED", entry);
        if (state.slot) return alerts;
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
  exact(record, "sequence deployment delivery event digest");
  const seq = record.sequence;
  requireValid(record.deployment === services.config.deployment && Number.isSafeInteger(seq) && seq > 0 &&
    seq <= state.sequence + 1024 && hex(record.digest), "DELIVERY");
  const existing = state.deliveries[record.delivery];
  if (seq <= state.sequence) {
    requireValid(existing?.sequence === seq && existing.header === digest(record), "REPLAY");
    return;
  }
  requireValid(!state.inbox[seq] || state.inbox[seq].signature === signature, "CONFLICT");
  state.inbox[seq] = { record, signature };
  save();
}

export async function drain(state, save, services, highWater) {
  requireValid(Number.isSafeInteger(highWater) && highWater >= state.sequence, "ROLLBACK");
  const deadline = services.now() + 15_000;
  for (let n = 0; n < 8 && state.sequence < highWater && services.now() < deadline; n++) {
    const seq = state.sequence + 1;
    const signal = AbortSignal.timeout(5000);
    const item = await Promise.race([services.delivery(seq, signal), new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(new Error("DELIVERY_TIMEOUT")), { once: true }))]);
    requireValid(item.record.sequence === seq, "GAP");
    await stage(state, save, services, item);
    const { record, envelope } = item;
    requireValid(record.delivery === envelope.delivery && record.event === envelope.event &&
      record.digest === digest(envelope) && !state.deliveries[record.delivery], "DELIVERY");
    // Commit receipt, cursor and inbox removal in the same checkpoint.
    if (state.slot && (envelope.event !== "control" ||
      !["cancel", "revoke"].includes(JSON.parse(Buffer.from(envelope.body, "base64").toString()).action))) break;
    await accept(state, () => {}, services, envelope, item);
    Object.assign(state.deliveries[record.delivery], { sequence: seq, header: digest(record), proof: state.inbox[seq] });
    delete state.inbox[seq];
    state.sequence = seq;
    save();
  }
  return state.sequence;
}
