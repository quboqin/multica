import { isDeepStrictEqual } from "node:util";
import { digest, hex, id, repo, requireValid, scopes, sha, task, utc } from "./policy.mjs";
import { inspect } from "./intake.mjs";

/** @import { Candidate, Plan, Client, Services, Check, Summary, Entry, Save } from "./contracts.js" */

/** @type {Record<string, string>} */
const conclusions = {
  PASS: "success", UNMATCHED: "skipped", NO_EXECUTOR: "action_required", CANCELLED: "cancelled",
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
function summary(p, result) {
  const executed = Boolean(result.started_at);
  return {
    schema: 1, task_id: p.task_id, generation: p.generation, repo_id: p.repo_id, event: p.event, ref: p.ref,
    before: p.before, after: p.after, tested_sha: p.tested_sha, tree: p.tree, scope: p.scope,
    hits: p.hits, selected: p.selected, policy_digest: p.policy_digest, paths_digest: p.paths_digest,
    decision_digest: p.decision_digest, reason: result.reason, executed, cleaned: !!result.cleanup_digest,
    cleanup_digest: result.cleanup_digest ?? null, receipt_digest: result.receipt_digest ?? null,
    evidence_digest: result.evidence_digest ?? null,
  };
}

/** @param {Check} run @param {Plan} plan */
function checkIdentity(run, plan) {
  requireValid(run.name === plan.name && run.app?.id === plan.app_id && run.head_sha === plan.tested_sha &&
    run.external_id === plan.task_id && id(run.id), "CHECK_IDENTITY");
}

/** @param {Check[]} runs @param {Candidate} candidate @param {Record<string,number>} generations */
export function verify(runs, candidate, generations) {
  return scopes.map((scope) => {
    const plan = task(candidate, scope, generations[scope]);
    const matches = runs.filter((run) => run.name === plan.name).sort((a, b) => b.id - a.id);
    requireValid(matches.length === plan.generation, "CHECK_HISTORY");
    for (const [i, run] of matches.entries()) {
      checkIdentity(run, task(candidate, scope, plan.generation - i));
      requireValid(run.status === "completed", "INCOMPLETE");
    }
    const current = matches[0];
    const proof = JSON.parse(current.output.summary);
    const expected = plan.selected ? {
      reason: "PASS", started_at: true, receipt_digest: proof.receipt_digest,
      cleanup_digest: proof.cleanup_digest, evidence_digest: proof.evidence_digest,
    } : { reason: "UNMATCHED" };
    if (plan.selected) {
      requireValid(hex(expected.cleanup_digest) && hex(expected.receipt_digest) && hex(expected.evidence_digest), "EVIDENCE");
    }
    requireValid(current.conclusion === conclusions[expected.reason] &&
      isDeepStrictEqual(proof, summary(plan, expected)), "CHECK_RESULT");
    return { scope, check_run_id: current.id, conclusion: current.conclusion, summary_digest: digest(current.output.summary) };
  });
}

// A trusted push checkpoint supplies before, P and the last authorized generations.
// Do not infer any of these from the check runs under examination.
/** @param {Services} services @param {string} before @param {string} after @param {Record<string,number>} generations */
export async function verifyPush(services, before, after, generations) {
  requireValid(sha(before) !== sha(after), "PUSH");
  const request = { event: "push", ref: "refs/heads/qqb_main", before, tested_sha: after };
  const { candidate } = await inspect(request, services);
  const runs = await listRuns(services.github, after);
  return verify(runs, candidate, generations);
}

/** @param {Client} client @param {Entry} entry @param {Save} save @param {()=>number} now */
export async function report(client, entry, save, now) {
  const { plan, result } = entry;
  requireValid(client.write, "NO_REPORTER");
  const list = async () => (await listRuns(client, plan.tested_sha)).filter((run) => run.name === plan.name);
  let runs = await list();
  const matching = () => runs.find((run) => run.external_id === plan.task_id);
  // On an ambiguous POST, subsequent invocations only reconcile. Never blindly
  // issue a second create or adopt an unrelated green run.
  if (!entry.creating && !entry.check_run_id) {
    requireValid(!result && runs.length === plan.generation - 1 &&
      runs.every((r) => r.app?.id === plan.app_id && r.status === "completed"), "CONFLICT");
    entry.creating = true;
    save();
    try {
      const created = await client.write("/check-runs", "POST", {
        name: plan.name, head_sha: plan.tested_sha, external_id: plan.task_id, status: "in_progress", started_at: utc(now()),
      });
      checkIdentity(created, plan);
      entry.check_run_id = created.id;
      save();
    } catch {
      // A lost response can still mean GitHub committed the write.
    }
    runs = await list();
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
    try {
      await client.write("/check-runs/" + run.id, "PATCH", {
        status: "completed", conclusion, output: { title: result.reason, summary: body },
      });
    } catch {
      // Read back before retrying the same immutable result against this ID.
    }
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
