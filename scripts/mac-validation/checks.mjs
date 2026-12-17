import { isDeepStrictEqual } from "node:util";
import { branch, digest, hex, id, repo, requireValid, scopes, sha, time, utc } from "./policy.mjs";
import { validateJob } from "./store.mjs";
import { signed, snapshot } from "./trust.mjs";
import { inspect, resolve } from "./intake.mjs";

/** @import { Candidate, Plan, Client, Services, Check, Summary, Entry, Save } from "./contracts.js" */

/** @type {Record<string, string>} */
export const conclusions = {
  QUEUE_EXPIRED: "action_required", PREPARATION: "failure", PASS: "success", UNMATCHED: "skipped", NO_EXECUTOR: "action_required", CANCELLED: "cancelled",
  TIMEOUT: "timed_out", TEST: "failure", MISSING: "failure", CLEANUP: "failure", ISOLATION: "failure",
};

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
    report.check_run_id === run.id && report.summary_digest === digest(run.output.summary) &&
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

async function trusted(services, purpose, target, expectedId = undefined) {
  const record = await snapshot(services, purpose, target);
  const { job } = record;
  validateJob(job, services.config, services.keys);
  requireValid(!job.stale && !job.conflict && !job.revocation && (!job.review || job.approved) &&
    record.delivery?.key === job.key && record.delivery.id === job.delivery && hex(record.delivery.fingerprint) &&
    record.cursor === await resolve(services.github, branch), "UNTRUSTED");
  if (job.request.event !== "schedule") {
    const { record: header, signature } = record.delivery.proof;
    signed(services.keys.channel, "delivery", header, signature);
    const event = { pr: "pull_request", push: "push", manual: "control" }[job.request.event];
    requireValid(record.delivery.semantics === digest([header.digest, job.request]), "SEMANTICS");
    requireValid(event && header.event === event && header.delivery === job.delivery &&
      header.deployment === services.config.deployment && hex(header.digest) &&
      id(header.sequence) && header.sequence <= record.sequence, "DELIVERY");
  }
  // The witness obtains these high-water marks and measurements from
  // independent grant, Check identity and manager records, even before POST.
  for (const scope of scopes) {
    const { plan, result, check_run_id } = job.history[scope].at(-1);
    requireValid(isDeepStrictEqual(record.latest?.[scope], {
      generation: plan.generation, task_id: plan.task_id, check_run_id: check_run_id ?? (plan.task_id === target ? expectedId ?? null : null),
      execution: result?.execution ?? null, receipt_digest: result?.receipt_digest ?? null,
      cleanup_digest: result?.cleanup_digest ?? null, evidence_digest: result?.evidence_digest ?? null,
    }), "AUTHORITY");
  }
  const fresh = await inspect(job.request, services);
  requireValid(fresh.key === job.key && fresh.review === job.review &&
    isDeepStrictEqual(fresh.candidate, job.candidate), "STALE");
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
  requireValid(time(record.expires_at) > services.now() && record.head === fresh.head && record.sequence === fresh.sequence &&
    record.cursor === fresh.cursor && isDeepStrictEqual(expected, fresh.latest) &&
    isDeepStrictEqual(record.job, fresh.job) && isDeepStrictEqual(record.delivery, fresh.delivery), "DRIFT");
}

// Reporter-side only. The caller supplies just the ID. The private reporter
// journal owns create intents even if the controller never hears the reply.
export async function publish(services, taskId, db) {
  requireValid(hex(taskId) && db.current(), "INTENT");
  const intent = db.state[taskId] ??= {};
  requireValid(!intent.conflict && !db.state.frozen, "FROZEN");
  const record = await trusted(services, "report", taskId, intent.id);
  const { job } = record;
  const history = Object.values(job.history).find((items) => items.at(-1).plan.task_id === taskId);
  requireValid(history, "TASK");
  const entry = structuredClone(history.at(-1));
  requireValid(!entry.report && (!entry.check_run_id || entry.check_run_id === intent.id) &&
    (!intent.result || intent.result === digest(entry.result)), "INTENT");
  if (entry.result) {
    requireValid(entry.check_run_id, "PENDING");
    intent.result = digest(entry.result);
    db.save();
  }
  entry.creating = intent.creating;
  entry.check_run_id = intent.id;
  const persist = () => {
    intent.creating = entry.creating;
    db.save();
  };
  const recheck = async (afterWrite = false) => {
    requireValid(db.current(), "ROLLBACK");
    await unchanged(services, record, afterWrite ? entry.check_run_id : intent.id);
  };
  try {
    await report(services.github, entry, history, persist, services.now, recheck);
    await recheck(true);
    intent.id = entry.check_run_id;
    entry.creating = false;
    persist();
  } catch (error) {
    if (entry.writing || intent.creating && entry.check_run_id) {
      intent.conflict = { candidate: job.key, task: taskId, at: utc(services.now()), expected: entry.check_run_id ?? null };
      db.state.frozen = intent.conflict;
      persist();
      throw new Error("REPORT_CONFLICT");
    }
    throw error;
  }
  return { check_run_id: entry.check_run_id, report: entry.report };
}

// Controller-side readback. No Checks token and no arbitrary write RPC.
export async function reconcile(services, entry, save) {
  const taskId = entry.plan.task_id;
  const { check_run_id, report } = await services.reporter(taskId);
  requireValid(id(check_run_id) && (!entry.check_run_id || entry.check_run_id === check_run_id), "CHECK_ID");
  // The controller's own readback is a second race window.
  try {
    const run = await services.github.get("/check-runs/" + check_run_id);
    checkIdentity(run, entry.plan);
    requireValid(run.id === check_run_id, "CHECK_ID");
    if (entry.result) confirmed(run, { ...entry, check_run_id, report });
    else requireValid(!report && run.status === "in_progress" && run.conclusion === null, "PENDING");
    const record = await trusted(services, "report", taskId, check_run_id);
    requireValid(record.job.key && Object.values(record.latest).some((r) =>
      r.task_id === taskId && r.check_run_id === check_run_id), "CHECK_ID");
  } catch {
    entry.conflict = true;
    throw new Error("REPORT_CONFLICT");
  }
  entry.check_run_id = check_run_id;
  if (report) entry.report = report;
  save();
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
    await guard();
    entry.creating = true;
    save();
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
      await client.write("/check-runs/" + run.id, "PATCH", {
        status: "completed", conclusion, output: { title: result.reason, summary: body },
      });
    } catch {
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
