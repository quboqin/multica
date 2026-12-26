// Read-only release verification. Only the external App schedules and reports.
import { isDeepStrictEqual } from "node:util";
import { verifyPush } from "./checks.mjs";
import { branch, decide, digest, exact, hex, id, policy, repoId, requireValid, scopes, sha } from "./policy.mjs";
import { readAdoptions } from "./adoption.mjs";

// Public, independently approved App identity, never the installation ID.
export const releaseAppId = 4739483;
const summaryFields = "schema deployment task_id generation repo_id event ref before after tested_sha tree scope hits selected policy_digest paths_digest first_reason decision_digest reason executed cleaned cleanup_digest receipt_digest evidence_digest";

function timestamp(value) {
  requireValid(typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value), "CHECK_TIME");
  const n = Date.parse(value);
  requireValid(Number.isFinite(n), "CHECK_TIME");
  return n;
}

// Every read comes from the exact commit's GitHub Check API, filter=all.
// The trusted App authenticated the original push; Git independently checks
// that reported before->after range and recomputes paths, scope and policy.
export function requirePushChecks(runs, { head, tree, files, now = Date.now() }) {
  sha(head); sha(tree);
  requireValid(Array.isArray(runs) && Number.isFinite(now), "CHECK_INPUT");
  const adopted = runs.some(r => r.name === "mac-push-install-v1" && JSON.parse(r.output?.summary ?? "null")?.schema === 3);
  if (adopted) {
    const rows = readAdoptions(runs, head, "push", now);
    requireValid(rows.every(r => r.record.after === head && r.record.before === rows[0].record.before &&
      r.record.source_digest === rows[0].record.source_digest && r.record.input_digest === rows[0].record.input_digest &&
      hex(r.record.activation_digest)), "ADOPTION_RELEASE");
    requireValid(decide("push", files(rows[0].before, head)).decisions.every(r => r.selected), "ADOPTION_RELEASE_SCOPE");
    return rows.map(({ record: _record, ...row }) => row);
  }
  const selected = scopes.map((scope) => {
    const name = `mac-push-${scope}-v1`;
    const matches = runs.filter((run) => run.name === name);
    requireValid(matches.length > 0, "MISSING_MAC_CHECK");
    const history = matches.map((run) => {
      requireValid(id(run.id) && run.app?.id === releaseAppId && run.head_sha === head, "CHECK_SOURCE");
      const record = JSON.parse(run.output?.summary);
      exact(record, summaryFields);
      requireValid(record.schema === 2 && record.repo_id === repoId && record.event === "push" &&
        record.ref === branch && record.after === head && record.tested_sha === head && record.tree === tree &&
        record.scope === scope && record.policy_digest === policy && id(record.generation) &&
        hex(record.deployment) && hex(record.task_id) && record.task_id === run.external_id &&
        hex(record.decision_digest), "CHECK_BINDING");
      sha(record.before);
      requireValid(record.before !== head, "CHECK_RANGE");
      return { run, record };
    });
    requireValid(new Set(history.map((x) => x.run.id)).size === history.length &&
      new Set(history.map((x) => x.record.generation)).size === history.length, "CHECK_CONFLICT");
    history.sort((a, b) => a.record.generation - b.record.generation);
    requireValid(history.every((x, i) => x.record.generation === i + 1 &&
      (i === 0 || x.run.id > history[i - 1].run.id)), "CHECK_ORDER");
    const latest = history[history.length - 1];
    requireValid(history.every((x) => x.record.before === latest.record.before &&
      x.record.deployment === latest.record.deployment), "CHECK_CONFLICT");
    return latest;
  });
  requireValid(selected[0].record.before === selected[1].record.before &&
    selected[0].record.deployment === selected[1].record.deployment, "CHECK_CONFLICT");
  const decision = decide("push", files(selected[0].record.before, head));
  return selected.map(({ run, record }, index) => {
    const expected = decision.decisions[index];
    requireValid(record.paths_digest === decision.paths_digest && record.hits === expected.hits &&
      record.selected === expected.selected, "CHECK_SCOPE");
    requireValid(run.status === "completed", "CHECK_PENDING");
    const ended = timestamp(run.completed_at), started = timestamp(run.started_at);
    requireValid(started <= ended && ended <= now, "CHECK_TIME");
    requireValid(expected.selected ?
      run.conclusion === "success" && record.reason === "PASS" && record.first_reason === "PASS" &&
        record.executed === true && record.cleaned === true && hex(record.cleanup_digest) &&
        hex(record.receipt_digest) && hex(record.evidence_digest) :
      run.conclusion === "skipped" && record.reason === "UNMATCHED" && record.first_reason === "UNMATCHED" &&
        record.executed === false && record.cleaned === false && record.cleanup_digest === null &&
        record.receipt_digest === null && record.evidence_digest === null, "CHECK_RESULT");
    return { scope: record.scope, name: run.name, id: run.id, generation: record.generation,
      head_sha: head, before: record.before, conclusion: run.conclusion, summary_digest: digest(run.output.summary) };
  });
}

// services must come from the existing authenticated verifier capability
// boundary. No CLI flag, environment variable or serialized report creates it.
export async function verifyCurrentPush(services, head, readChecks) {
  requireValid(services && typeof readChecks === "function", "RELEASE_AUTHORITY_UNAVAILABLE");
  const before = await verifyPush(services, head);
  const observed = await readChecks();
  const comparable = scopes.map((scope) => {
    const matches = observed.filter((r) => r.scope === scope);
    requireValid(matches.length === 1, "RELEASE_RECORDS");
    const r = matches[0];
    requireValid(r.head_sha === head, "RELEASE_SHA");
    return { scope, check_run_id: r.id, conclusion: r.conclusion, summary_digest: r.summary_digest };
  });
  requireValid(observed.length === scopes.length && isDeepStrictEqual(before, comparable), "RELEASE_RECORDS");
  const after = await verifyPush(services, head);
  requireValid(isDeepStrictEqual(before, after), "RELEASE_DRIFT");
  return observed;
}
