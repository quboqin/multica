// Installed with the holder. This protocol adopts evidence; it never leases,
// prepares, or executes a target. Its IO belongs to the existing verifier.
import { isDeepStrictEqual } from "node:util";
import { branch, decide, digest, exact, hex, id, policy, repoId, requireValid, scopes, sha, time, utc } from "./policy.mjs";
import { signed } from "./trust.mjs";
import { receive, inspect, resolve } from "./intake.mjs";

export const adoptionApp = 4739483;
export const ciAuthorityName = "mac-ci-authority-v1";
export const adoptionFields = "schema kind repo_id deployment executed_sha subject_sha executed_on_subject event before after pr_head merge_sha scope source_check_id source_generation source_summary_digest source_task_id source_receipt_digest source_cleanup_digest source_evidence_digest source_digest input_digest environment_digest policy_digest plan_digest target_approval_digest target_digest generation check_run_id issued_at expires_at revocation_head activation_digest";

export function approvedPlan(envelope, key, now) {
  signed(key, "adoption-plan", envelope.record, envelope.signature);
  const p = envelope.record;
  exact(p, "schema repo_id pr source_ref base_sha executed_sha nodes tree input_digest environment_digest deployment approved_at expires_at");
  requireValid(p.schema === 1 && p.repo_id === repoId && p.pr === 42 &&
    p.source_ref === "refs/heads/agent/kiki/4e0050b72484" && sha(p.base_sha) !== sha(p.executed_sha) &&
    sha(p.tree) && [p.input_digest, p.environment_digest, p.deployment].every(hex) &&
    time(p.approved_at) <= now && time(p.expires_at) > now, "ADOPTION_PLAN");
  requireValid(Array.isArray(p.nodes) && p.nodes.length === 3 && p.nodes.every(sha) &&
    new Set([p.base_sha, p.executed_sha, ...p.nodes]).size === 5, "ADOPTION_NODES");
  return p;
}

export function equalInput(git, p, subject) {
  const hashes = [p.executed_sha, ...p.nodes];
  for (let n = 0; n < hashes.length; n++) {
    const c = git.commit(hashes[n]);
    if (n) requireValid(isDeepStrictEqual(c.parents, [hashes[n - 1]]), "ADOPTION_PARENT");
    requireValid(c.tree === p.tree, "ADOPTION_TREE");
  }
  const a = git.source(p.tree), b = git.source(git.commit(sha(subject)).tree);
  requireValid(a.input_digest === p.input_digest && b.input_digest === p.input_digest &&
    isDeepStrictEqual(a.files, b.files) && Buffer.compare(a.batch, b.batch) === 0, "ADOPTION_INPUT");
  // Original source rejects .git, symlinks and submodules. Target SHA is never
  // supplied to the guest; only the sealed C token/template is executable.
  requireValid(a.files.every(f => !f.path.split("/").some(x => x.toLowerCase() === ".git")), "ADOPTION_METADATA");
  return decide("pr", git.diff(p.base_sha, subject));
}

export async function targetObject(io, p, subject, event) {
  const final = p.nodes[2];
  if (event === "pr") {
    const pr = await io.github.get("/pulls/42");
    const head = sha(pr.head?.sha);
    requireValid([p.executed_sha, ...p.nodes].includes(head) && [head, pr.merge_commit_sha].includes(subject), "ADOPTION_TARGET");
    const request = { event: "pr", ref: branch, pr: 42, source_repo_id: repoId,
      source_ref: p.source_ref, tested_sha: head, base_sha: p.base_sha };
    requireValid(await resolve(io.github, p.source_ref) === head, "ADOPTION_SOURCE_REF");
    const result = await inspect(request, io);
    requireValid(await resolve(io.github, p.source_ref) === head, "ADOPTION_SOURCE_REF");
    requireValid(result.candidate.base_sha === p.base_sha && result.candidate.merge_sha === pr.merge_commit_sha,
      "ADOPTION_MERGE");
    // An exact, externally approved evaluation subject is mandatory. A run's
    // head_sha alone never establishes GitHub's merge-box evaluation object.
    const expected = io.approval(subject, event);
    requireValid(expected.pr_head === head && expected.merge_sha === pr.merge_commit_sha &&
      expected.before === null && expected.after === null, "ADOPTION_EVALUATION");
    equalInput(io.git, p, subject);
    return { subject_sha: subject, event, before: null, after: null, pr_head: head,
      merge_sha: pr.merge_commit_sha, selected: result.candidate.decisions,
      approval_digest: digest(expected), approval_expires_at: expected.expires_at };
  }
  requireValid(event === "push", "ADOPTION_EVENT");
  const delivery = io.push(subject); // authenticated original, not API inference
  requireValid(delivery && delivery.event === "push" && delivery.before === p.base_sha &&
    delivery.after === subject && delivery.ref === branch && delivery.forced === false && delivery.deleted === false,
  "ADOPTION_PUSH");
  const pr = await io.github.get("/pulls/42");
  requireValid(pr.number === 42 && pr.state === "closed" && pr.merged === true && pr.merge_commit_sha === subject &&
    pr.head?.sha === final && pr.base?.ref === "qqb_main" && pr.base.repo.id === repoId &&
    pr.head.repo.id === repoId && "refs/heads/" + pr.head.ref === p.source_ref &&
    await resolve(io.github, p.source_ref) === final && await resolve(io.github, branch) === subject &&
    isDeepStrictEqual(io.git.commit(subject).parents, [p.base_sha, final]), "ADOPTION_PUSH_OBJECT");
  const expected = io.approval(subject, event);
  requireValid(expected.pr_head === final && expected.before === p.base_sha && expected.after === subject,
    "ADOPTION_PUSH_APPROVAL");
  await io.verifyMerge(expected, subject);
  const d = equalInput(io.git, p, subject);
  requireValid(d.decisions.every(x => x.selected), "ADOPTION_SCOPE");
  return { subject_sha: subject, event, before: p.base_sha, after: subject, pr_head: final,
    merge_sha: subject, selected: d.decisions, approval_digest: digest(expected), approval_expires_at: expected.expires_at };
}

// Reused at the actual arm boundary and source seal. Expired control grants
// are checked at their original accepted time, never renewed for sealing.
// Webhook order is not a revocation. All control/gate/recovery authority is
// retained here; current() separately rechecks live PR, source ref and branch.
export function adoptionFrontier(state) {
  return digest([state.approvals, state.gate, state.recovery, state.active, state.retired]);
}

export function sourceBinding(job, envelope, config, keys, p) {
  requireValid(job && envelope?.event === "control" && job.delivery === envelope.delivery, "ADOPTION_SOURCE_INTENT");
  const request = receive(envelope, config, keys, time(job.created_at));
  requireValid(request.authorization?.record.action === "pr42" && request.pr === 42 &&
    digest(request) === digest(job.request) && job.key === digest(job.candidate) &&
    job.candidate.request === request.request && request.tested_sha === p.executed_sha &&
    request.base_sha === p.base_sha && request.source_ref === p.source_ref &&
    job.candidate.tree === p.tree && sha(job.candidate.merge_sha) &&
    !job.stale && !job.conflict && !job.revocation && (!job.review || job.approved), "ADOPTION_SOURCE_INTENT");
  return { job_key: job.key, delivery: job.delivery, request_id: request.request,
    request_digest: digest(request), candidate_digest: digest(job.candidate), merge_sha: job.candidate.merge_sha };
}

export function readAdoptions(runs, subject, event, now = Date.now(), selected = scopes) {
  return selected.map(scope => {
    const name = `mac-${event}-${scope}-v1`;
    const rows = runs.filter(r => r.name === name);
    requireValid(rows.length > 0, "ADOPTION_MISSING");
    const parsed = rows.map(run => {
      requireValid(run.app?.id === adoptionApp && run.head_sha === subject && id(run.id), "ADOPTION_SOURCE");
      const r = JSON.parse(run.output?.summary);
      exact(r, adoptionFields);
      requireValid(r.schema === 3 && r.kind === "adopted-execution-v1" && r.repo_id === repoId &&
        r.subject_sha === subject && r.event === event && r.scope === scope && r.policy_digest === policy &&
        r.executed_on_subject === (r.executed_sha === subject) && sha(r.executed_sha) &&
        (r.check_run_id === run.id || r.check_run_id === null && ["queued", "in_progress"].includes(run.status)) && run.external_id === r.target_digest && id(r.generation) &&
        id(r.source_check_id) && id(r.source_generation) &&
        [r.source_summary_digest, r.source_task_id, r.source_receipt_digest, r.source_cleanup_digest,
          r.source_evidence_digest, r.source_digest, r.input_digest, r.environment_digest,
          r.plan_digest, r.target_approval_digest, r.target_digest, r.revocation_head, r.deployment].every(hex), "ADOPTION_RECORD");
      requireValid(time(r.issued_at) <= now, "ADOPTION_EXPIRED");
      return { run, r };
    }).sort((a, b) => a.r.generation - b.r.generation);
    requireValid(parsed.every((x, i) => x.r.generation === i + 1 && (!i || x.run.id > parsed[i - 1].run.id)), "ADOPTION_ORDER");
    const { run, r } = parsed.at(-1);
    requireValid(time(r.expires_at) > now, "ADOPTION_EXPIRED");
    if (["queued", "in_progress"].includes(run.status)) {
      requireValid(run.conclusion === null, "ADOPTION_RESULT"); throw new Error("ADOPTION_PENDING");
    }
    requireValid(run.status === "completed" && run.conclusion === "success", "ADOPTION_RESULT");
    return { scope, name, id: run.id, generation: r.generation, head_sha: subject,
      before: r.before, conclusion: run.conclusion, summary_digest: digest(run.output.summary), record: r };
  });
}

export function adoptionAuthority(io) {
  let busy = false;
  const plan = () => approvedPlan(io.plan, io.key, io.now());
  function guard() {
    io.guard();
    const p = plan();
    requireValid(!io.state.revoked && !io.revoked(io.state.source), "ADOPTION_REVOKED");
    return p;
  }
  async function current(subject, event) {
    const p = guard(), saved = io.state.source;
    requireValid(saved && saved.executed_sha === p.executed_sha && saved.plan_digest === digest(p) &&
      saved.environment_digest === p.environment_digest && saved.input_digest === p.input_digest &&
      saved.deployment === p.deployment && saved.policy_digest === policy, "ADOPTION_UNSEALED");
    const original = await io.readSource(saved);
    requireValid(digest(original) === saved.original_digest, "ADOPTION_ORIGINAL_CHANGED");
    const stamp = io.frontier();
    const target = await targetObject(io, p, sha(subject), event);
    guard();
    requireValid(io.frontier() === stamp, "ADOPTION_FRONTIER");
    return { p, saved, target, stamp };
  }
  async function activationFor(target, p) {
    const record = await io.activation(target, p);
    const value = record?.digest ?? record, until = record?.expires_at ? time(record.expires_at) : time(p.expires_at);
    requireValid((value === null || hex(value)) && until > io.now() && until <= time(p.expires_at), "ADOPTION_ACTIVATION_TIME");
    return { value, until };
  }
  async function targets(subject, event, live, activation, selected = scopes) {
    const runs = await io.runs(subject), records = readAdoptions(runs, subject, event, io.now(), selected);
    for (const r of records) {
      const history = Object.values(io.state.rows ?? {}).filter(row => !row.ci &&
        row.proof.subject_sha === subject && row.proof.event === event && row.proof.scope === r.scope)
        .sort((a, b) => a.proof.generation - b.proof.generation);
      requireValid(history.length === r.generation && history.every((row, i) =>
        row.delivered === true && row.proof.generation === i + 1) &&
        history.at(-1)?.proof.target_digest === r.record.target_digest, "ADOPTION_PRIVATE_PENDING");
      const stored = io.state.rows?.[r.record.target_digest];
      requireValid(stored?.delivered === true && r.record.source_digest === digest(live.saved) &&
        r.record.revocation_head === live.stamp && r.record.plan_digest === digest(live.p) &&
        r.record.target_approval_digest === live.target.approval_digest && r.record.activation_digest === activation,
      "ADOPTION_CHANGED");
      checkAdoption(stored, runs.find(run => run.id === r.id), true);
    }
    return records;
  }
  async function unchanged(live, activation) {
    const next = await current(live.target.subject_sha, live.target.event);
    const active = await activationFor(next.target, next.p);
    requireValid(digest(next) === digest(live) && digest(active) === digest(activation), "ADOPTION_CHANGED");
    guard(); requireValid(io.frontier() === live.stamp, "ADOPTION_FRONTIER");
  }
  async function verified(subject, event, selected = scopes) {
    const live = await current(subject, event), activation = await activationFor(live.target, live.p);
    const reports = await targets(subject, event, live, activation.value, selected);
    await unchanged(live, activation);
    const again = await targets(subject, event, live, activation.value, selected);
    requireValid(digest(again) === digest(reports), "ADOPTION_CHANGED");
    await unchanged(live, activation);
    return { live, activation, reports };
  }
  return async (role, method, args) => {
    requireValid(["verifier", "reporter", "controller"].includes(role), "ROLE");
    if (method.startsWith("withdraw") || method === "expire") {
      if (role === "reporter") {
        exact(args, "id"); const row = io.state.withdrawals?.[args.id];
        requireValid(row && io.state.revoked === true, "ADOPTION_WITHDRAWAL");
        if (method === "withdraw-start") { requireValid(!row.create_started, "ADOPTION_WRITE_UNKNOWN"); row.create_started = true; io.save(); }
        else requireValid(method === "withdraw-record", "ROLE");
        return structuredClone(row);
      }
      requireValid(method === "withdraw" || method === "expire", "ADOPTION_WITHDRAWAL");
      if (!io.state.source) return { withdrawn: false };
      if (method === "expire") {
        const expired = io.now() >= time(io.plan.record.expires_at) ||
          Object.values(io.state.rows ?? {}).some(r => !r.ci && io.now() >= time(r.proof.expires_at));
        if (!expired && !io.revoked(io.state.source)) return { withdrawn: false };
      } else requireValid(io.revoked(io.state.source), "ADOPTION_WITHDRAWAL");
      io.state.revoked = true; io.save();
      io.state.withdrawals ??= {};
      for (const row of Object.values(io.state.rows ?? {}).filter(r => !r.ci)) {
        const id = digest(["withdraw", row.proof.target_digest]);
        io.state.withdrawals[id] ??= { id, subject: row.proof.subject_sha,
          name: `mac-${row.proof.event}-${row.proof.scope}-v1`, original_target: row.proof.target_digest,
          source_digest: row.proof.source_digest, revoked_at: utc(io.now()) };
        io.save(); await io.withdraw(id);
      }
      return { withdrawn: true };
    }
    if (method === "route") {
      requireValid(role !== "reporter", "ROLE"); exact(args, "subject event");
      return io.route(args.subject, args.event);
    }
    if (method === "record" || method === "commit" || method === "complete" || method === "creating") {
      requireValid(role === "reporter", "ROLE");
      exact(args, method === "commit" ? "id check_id" : "id");
      const row = io.state.rows?.[args.id]; requireValid(row, "ADOPTION_ROW");
      const live = await current(row.proof.subject_sha, row.proof.event);
      const activation = await activationFor(live.target, live.p);
      requireValid(activation.value === row.proof.activation_digest && activation.until >= time(row.proof.expires_at), "ADOPTION_CHANGED");
      if (row.ci) requireValid(digest(await io.ci(row.proof.subject_sha, row.proof.event, row.ci.run_id)) === digest(row.ci), "ADOPTION_CI_CHANGED");
      requireValid(row.stamp === live.stamp && row.proof.target_digest === args.id &&
        row.proof.target_approval_digest === live.target.approval_digest &&
        time(row.proof.expires_at) <= time(live.target.approval_expires_at) &&
        time(row.proof.expires_at) > io.now(), "ADOPTION_CHANGED");
      if (method === "creating") { requireValid(!row.create_started, "ADOPTION_WRITE_UNKNOWN"); row.create_started = true; io.save(); }
      if (method === "commit") {
        const observed = await io.lookup(row); checkAdoption(row, observed);
        requireValid(observed.id === args.check_id, "ADOPTION_CHECK_ID");
        await unchanged(live, activation);
        if (!row.decision) { row.proof.check_run_id = args.check_id; row.decision = { check_id: args.check_id,
          summary_digest: digest(JSON.stringify(row.proof)) }; io.save(); }
        requireValid(row.decision.check_id === args.check_id, "ADOPTION_CHECK_ID");
      }
      if (method === "complete") { requireValid(row.decision, "ADOPTION_UNCOMMITTED"); row.completion_started = true; io.save(); }
      return structuredClone(row);
    }
    requireValid((role === "verifier" || role === "controller" && ["verify", "observe"].includes(method)) && !busy, "ADOPTION_BUSY"); busy = true;
    try {
      if (method === "seal") {
        requireValid(args?.constructor === Object && Object.keys(args).length === 0, "FIELDS"); const p = guard();
        requireValid(!io.state.source, "ADOPTION_ONCE");
        const source = await io.capture(); // original witnessed C exec + cleanup only
        requireValid(source.executed_sha === p.executed_sha && source.input_digest === p.input_digest &&
          source.environment_digest === p.environment_digest && source.deployment === p.deployment &&
          source.policy_digest === policy && source.scopes.length === 2 && source.scopes.every((s, i) =>
          s.scope === scopes[i] && id(s.check_id) && id(s.generation) &&
          [s.summary_digest, s.task_id, s.receipt_digest, s.cleanup_digest, s.evidence_digest].every(hex)), "ADOPTION_CAPTURE");
        equalInput(io.git, p, p.executed_sha); guard();
        io.state.source = { ...source, plan_digest: digest(p), original_digest: digest(await io.readSource(source)) };
        io.save(); return { sealed: true, executed_sha: p.executed_sha, source_digest: digest(io.state.source) };
      }
      if (method === "observe") {
        exact(args, "request delivery");
        const object = await io.observation(args.request, args.delivery);
        const p = plan(), target = await targetObject(io, p, object.subject, object.event);
        const index = p.nodes.indexOf(target.pr_head), probe = object.event === "pr" && index < 2;
        requireValid(index >= 0, "ADOPTION_TARGET");
        const selected = probe ? [["processtree"], ["install"]][index] : scopes;
        const { live, reports } = await verified(object.subject, object.event, selected);
        const runs = await io.runs(object.subject), missing = probe ? scopes[index] : null;
        requireValid(!missing || !runs.some(r => r.name === `mac-pr-${missing}-v1`), "ADOPTION_PROBE_NOT_MISSING");
        io.state.observations ??= {};
        io.state.observations[object.subject] = { subject_sha: object.subject, head: target.pr_head,
          delivery: args.delivery, request_digest: digest(args.request), approval_digest: live.target.approval_digest,
          missing, reports, checks_digest: digest(runs), observed_at: utc(io.now()) };
        io.save(); return { observed: true, merge_allowed: false, reports, subject_sha: object.subject };
      }
      if (method === "merge-ready") {
        exact(args, "subject event");
        requireValid(args.event === "pr", "ADOPTION_MERGE_GATE");
        const { live, activation, reports } = await verified(args.subject, "pr");
        requireValid(live.target.pr_head === live.p.nodes[2] && hex(activation.value), "ADOPTION_MERGE_GATE");
        const four = await io.mergeGate(live.target, reports);
        await unchanged(live, activation);
        requireValid(digest(await io.mergeGate(live.target, reports)) === digest(four), "ADOPTION_MERGE_GATE_CHANGED");
        const finalRead = await verified(args.subject, "pr");
        requireValid(digest(finalRead.live) === digest(live) && digest(finalRead.activation) === digest(activation) &&
          digest(finalRead.reports) === digest(reports), "ADOPTION_MERGE_GATE_CHANGED");
        guard(); requireValid(io.frontier() === live.stamp, "ADOPTION_FRONTIER");
        const issued = io.now();
        const expires = Math.min(time(live.p.expires_at), time(live.target.approval_expires_at), activation.until, issued + 30000);
        requireValid(expires > issued && expires - issued <= 30000, "ADOPTION_MERGE_WINDOW");
        const decision = { schema: 1, plan_digest: digest(live.p), source_digest: digest(live.saved),
          subject_sha: args.subject, expected_head: live.p.nodes[2], base_sha: live.p.base_sha,
          target_approval_digest: live.target.approval_digest, activation_digest: activation.value,
          revocation_head: live.stamp, reports, four, issued_at: utc(issued), expires_at: utc(expires) };
        io.state.merge_decision = decision; io.save();
        return { decision_digest: digest(decision), decision }; // read-only permit for the existing trusted merge actor
      }
      exact(args, method === "ci" ? "subject event run_id" : "subject event");
      const { p, saved, target, stamp } = await current(args.subject, args.event);
      const activationProof = await activationFor(target, p);
      const activation = activationProof.value; // signed approval + real probes/rules, or null
      if (method === "ci") {
        requireValid(hex(activation), "ADOPTION_NOT_ACTIVATED");
        const ci = await io.ci(args.subject, args.event, args.run_id);
        const reports = await targets(args.subject, args.event, { p, saved, target, stamp }, activation);
        const key = digest([digest(p), ci, stamp, reports.map(r => r.summary_digest)]);
        const proof = { schema: 1, kind: "current-ci-authority-v1", repo_id: repoId, deployment: p.deployment,
          executed_sha: p.executed_sha, subject_sha: args.subject, event: args.event, ...ci,
          checks_digest: digest(reports), source_digest: digest(saved), activation_digest: activation,
          target_approval_digest: target.approval_digest, revocation_head: stamp, target_digest: key, issued_at: utc(io.now()),
          expires_at: utc(Math.min(time(p.expires_at), time(target.approval_expires_at), activationProof.until, io.now() + 30000)), check_run_id: null };
        io.state.rows ??= {};
        requireValid(!Object.values(io.state.rows).some(r => r.ci?.nonce === ci.nonce), "ADOPTION_CI_REPLAY");
        const row = { proof, ci, check_name: ciAuthorityName, queued_summary: JSON.stringify(proof), stamp };
        io.state.rows[key] = row; io.save(); await io.report(key);
        checkAdoption(row, await io.lookup(row), true); await unchanged({ p, saved, target, stamp }, activationProof);
        row.delivered = true; io.save(); return { verified: true, subject_sha: args.subject };
      }
      if (method === "verify") {
        const { live, activation: active, reports } = await verified(args.subject, args.event);
        return { reports: reports.map(({ record: _record, ...r }) => r),
          witness: { sequence: io.sequence(), head: live.stamp },
          expires_at: utc(Math.min(time(live.p.expires_at), time(live.target.approval_expires_at), active.until, io.now() + 30000)) };
      }
      requireValid(method === "publish", "ADOPTION_METHOD");
      requireValid(target.pr_head !== p.executed_sha, "ADOPTION_SOURCE_ALREADY_EXECUTED");
      const allowed = target.pr_head === p.nodes[0] ? ["processtree"] :
        target.pr_head === p.nodes[1] ? ["install"] : scopes;
      io.state.rows ??= {};
      for (const scope of allowed) {
        const source = saved.scopes.find(s => s.scope === scope);
        const previous = Object.values(io.state.rows).filter(r => !r.ci && r.proof.subject_sha === args.subject &&
          r.proof.event === args.event && r.proof.scope === scope);
        requireValid(!previous.some(r => !r.delivered), "ADOPTION_WRITE_UNKNOWN");
        const generation = previous.length + 1;
        const targetDigest = digest([digest(p), target, scope, generation, stamp]);
        const proof = { schema: 3, kind: "adopted-execution-v1", repo_id: repoId, deployment: p.deployment,
          executed_sha: p.executed_sha, subject_sha: args.subject, executed_on_subject: args.subject === p.executed_sha,
          event: args.event, before: target.before, after: target.after, pr_head: target.pr_head, merge_sha: target.merge_sha,
          scope, source_check_id: source.check_id, source_generation: source.generation, source_summary_digest: source.summary_digest,
          source_task_id: source.task_id, source_receipt_digest: source.receipt_digest,
          source_cleanup_digest: source.cleanup_digest, source_evidence_digest: source.evidence_digest,
          source_digest: digest(saved), input_digest: p.input_digest, environment_digest: p.environment_digest,
          policy_digest: policy, plan_digest: digest(p), target_approval_digest: target.approval_digest,
          target_digest: targetDigest, generation, check_run_id: null,
          issued_at: utc(io.now()), expires_at: utc(Math.min(time(p.expires_at), time(target.approval_expires_at), activationProof.until)),
          revocation_head: stamp, activation_digest: activation };
        const row = { proof, queued_summary: JSON.stringify(proof), stamp };
        io.state.rows[targetDigest] = row; io.save();
        await io.report(targetDigest);
        const observed = await io.lookup(row); checkAdoption(row, observed, true);
        await unchanged({ p, saved, target, stamp }, activationProof); row.delivered = true; io.save();
      }
      return { adopted: true, executed_sha: p.executed_sha, subject_sha: args.subject, event: args.event };
    } finally { busy = false; }
  };
}

export function checkAdoption(row, run, completed = false) {
  requireValid(run && run.app?.id === adoptionApp && id(run.id) && run.head_sha === row.proof.subject_sha &&
    run.name === (row.ci ? ciAuthorityName : `mac-${row.proof.event}-${row.proof.scope}-v1`) &&
    run.external_id === row.proof.target_digest, "ADOPTION_CHECK_ID");
  if (run.status === "completed") requireValid(row.decision && row.decision.check_id === run.id &&
    run.conclusion === "success" && run.output?.summary === JSON.stringify(row.proof) &&
    row.decision.summary_digest === digest(run.output.summary), "ADOPTION_UNCOMMITTED");
  else requireValid(!completed && ["queued", "in_progress"].includes(run.status) && run.conclusion === null &&
    run.output?.summary === row.queued_summary, "ADOPTION_PENDING");
  return run;
}

export async function publishAdoption(services, invoke, receiptId) {
  let row = await invoke("record", { id: receiptId });
  requireValid(row.proof.target_digest === receiptId && services.github.write, "NO_REPORTER");
  let run = await services.lookup(row);
  if (!run) {
    row = await invoke("creating", { id: receiptId }); services.guard();
    try { await services.github.write("/check-runs", "POST", { name: row.ci ? ciAuthorityName : `mac-${row.proof.event}-${row.proof.scope}-v1`,
      head_sha: row.proof.subject_sha, external_id: receiptId, status: "queued",
      output: { title: "Evidence adoption pending", summary: row.queued_summary } }); } catch { /* Original ID reconciliation only. */ }
    run = await services.lookup(row); requireValid(run, "ADOPTION_WRITE_UNKNOWN");
  }
  checkAdoption(row, run);
  row = await invoke("commit", { id: receiptId, check_id: run.id });
  if (run.status !== "completed") {
    row = await invoke("complete", { id: receiptId }); services.guard();
    try { await services.github.write(`/check-runs/${row.decision.check_id}`, "PATCH", { status: "completed", conclusion: "success",
      started_at: row.proof.issued_at, completed_at: utc(services.now()),
      output: { title: `Adopts execution at ${row.proof.executed_sha}`, summary: JSON.stringify(row.proof) } }); } catch { /* No new success ID. */ }
  }
  checkAdoption(row, await services.github.get(`/check-runs/${row.decision.check_id}`), true);
  return { check_id: row.decision.check_id };
}

export async function publishWithdrawal(services, invoke, id) {
  let row = await invoke("withdraw-record", { id });
  const lookup = async () => {
    const found = (await services.runs(row.subject)).filter(r => r.external_id === id);
    requireValid(found.length <= 1, "ADOPTION_WRITE_UNKNOWN"); return found[0];
  };
  let run = await lookup();
  const summary = JSON.stringify({ schema: 1, kind: "adoption-withdrawal-v1", source_digest: row.source_digest,
    original_target: row.original_target, revoked_at: row.revoked_at });
  if (!run) {
    requireValid(!row.create_started, "ADOPTION_WRITE_UNKNOWN"); row = await invoke("withdraw-start", { id });
    services.guard();
    try { await services.github.write("/check-runs", "POST", { name: row.name, head_sha: row.subject,
      external_id: id, status: "completed", conclusion: "failure", output: { title: "Source evidence withdrawn", summary } }); }
    catch { /* Reconcile only this negative decision. Never manufacture a second ID. */ }
    run = await lookup();
  }
  requireValid(run?.app?.id === adoptionApp && run.name === row.name && run.head_sha === row.subject &&
    run.status === "completed" && run.conclusion === "failure" && run.output?.summary === summary, "ADOPTION_WITHDRAW_UNKNOWN");
  return { check_id: run.id, withdrawn: true };
}

// Both the protected P adapter and offline role-wiring tests use this exact
// handoff validator. The adapter verifies the external merge actor's signature.
function mergeTimeRange(value) {
  requireValid(typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value), "ADOPTION_MERGE_TIME");
  const first = Date.parse(value), wholeSecond = !value.includes(".");
  requireValid(Number.isFinite(first) && utc(first) === (wholeSecond ? value.slice(0, -1) + ".000Z" : value), "ADOPTION_MERGE_TIME");
  // A whole-second REST value cannot establish an exact millisecond. Every
  // represented millisecond must fit the original precise authorization.
  return { first, last: first + (wholeSecond ? 999 : 0) };
}

export async function verifyMergedFinal(io) {
  const { state, p, expected, subject, receipt, pr, now } = io, d = state.merge_decision;
  requireValid(d && digest(d) === expected.merge_decision_digest && d.expected_head === p.nodes[2] &&
    d.plan_digest === digest(p) && d.source_digest === digest(state.source) && d.revocation_head === io.frontier &&
    d.activation_digest === io.activation_digest,
    "ADOPTION_MERGE_DECISION");
  exact(receipt, "decision_digest expected_head merge_sha method merged_at");
  const issued = time(d.issued_at), expires = time(d.expires_at);
  requireValid(expires > issued && expires - issued <= 30000, "ADOPTION_MERGE_WINDOW");
  const merged = mergeTimeRange(receipt.merged_at);
  requireValid(receipt.decision_digest === digest(d) && receipt.expected_head === p.nodes[2] && receipt.merge_sha === subject &&
    receipt.method === "merge" && receipt.merged_at === pr.merged_at && merged.first >= issued &&
    merged.last < expires, "ADOPTION_MERGE_RECEIPT");
  requireValid(digest(io.approval(d.subject_sha, "pr")) === d.target_approval_digest, "ADOPTION_MERGE_APPROVAL_CHANGED");
  const runs = await io.runs(d.subject_sha), reports = readAdoptions(runs, d.subject_sha, "pr", now);
  requireValid(digest(reports) === digest(d.reports), "ADOPTION_MERGE_REPORTS_CHANGED");
  for (const report of reports) {
    const rows = Object.values(state.rows ?? {}).filter(row => !row.ci && row.proof.subject_sha === d.subject_sha && row.proof.scope === report.scope);
    requireValid(rows.length === report.generation && rows.every(row => row.delivered), "ADOPTION_PRIVATE_PENDING");
    checkAdoption(state.rows[report.record.target_digest], runs.find(r => r.id === report.id), true);
  }
  for (const action of d.four.actions) {
    const checks = runs.filter(r => r.name === action.name).sort((a,b) => b.id-a.id), check = checks[0];
    requireValid(check?.id === action.id && check.app?.id === 15368 && check.conclusion === "success" && check.status === "completed" &&
      digest(check.output?.summary ?? null) === action.summary_digest, "ADOPTION_MERGE_ACTION_CHANGED");
    const live = await io.action(action), latest = await io.latestAction(action);
    requireValid(latest.id === action.run_id && latest.run_attempt === action.attempt &&
      latest.status === "completed" && latest.conclusion === "success", "ADOPTION_MERGE_ACTION_CHANGED");
    requireValid(live.id === action.run_id && live.run_attempt === action.attempt && live.status === "completed" &&
      live.conclusion === "success" && live.head_sha === p.nodes[2] && live.event === "pull_request" &&
      live.repository?.id === repoId, "ADOPTION_MERGE_ACTION_CHANGED");
  }
}
