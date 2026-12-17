// Independent, offline-capable adapters. Deploy at the channel, witness and
// signing authorities, never in the candidate or inside the controller.
import { isDeepStrictEqual } from "node:util";
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { digest, hex, id, repoId, requireValid, scopes, sha, task, time, utc } from "./policy.mjs";
import { receive } from "./intake.mjs";
import { isolation, resultOf } from "./manager.mjs";
import { approval, signed } from "./trust.mjs";
import { conclusions, summary } from "./checks.mjs";
import { validateJob } from "./store.mjs";

// Append-only CAS. The independently owned directory is not mounted in the
// client. A partial record or removed predecessor fails closed.
export function witnessStore(directory, deployment, role) {
  const stat = lstatSync(directory);
  requireValid(realpathSync(directory) === directory && stat.uid === process.getuid?.() &&
    stat.isDirectory() && (stat.mode & 0o777) === 0o700 && hex(deployment) && /^[a-z]+$/.test(role), "OWNER");
  const nameFor = (name, version) => {
    requireValid(name === role || role === "controller" && name === "clock", "PARTITION");
    return join(directory, digest([repoId, deployment, role, name]) + "." + version);
  };
  function read(name) {
    let previous = null;
    const prefix = nameFor(name, "").slice(directory.length + 1);
    const count = readdirSync(directory).filter((file) => file.startsWith(prefix)).length;
    for (let version = 1; version <= count; version++) {
      const raw = readFileSync(nameFor(name, version), "utf8");
      const row = JSON.parse(raw);
      requireValid(row.previous === previous && row.version === version && hex(row.next), "WITNESS");
      previous = row.next;
    }
    return { previous, version: count + 1 };
  }
  return {
    head: (name) => read(name).previous,
    commit(name, previous, next, record) {
      const current = read(name);
      const { version } = current;
      const body = JSON.parse(record);
      requireValid(current.previous === previous && body.previous === previous && body.version === version &&
        digest([name, record]) === next, "ROLLBACK");
      const fd = openSync(nameFor(name, version), "wx", 0o600);
      try {
        writeFileSync(fd, JSON.stringify({ previous, version, next }));
        fsyncSync(fd);
      } finally { closeSync(fd); }
      const parent = openSync(directory, "r");
      try { fsyncSync(parent); } finally { closeSync(parent); }
    },
  };
}

// The protected archive owns original bytes. Re-fetch and verify on every
// replay. A failed capture cannot produce a durable ACK. The authorization
// owner receives withdrawals here, before any controller cursor advances.
export function deliverySource({ config, keys, now, journal, archive, seal, authorize }) {
  const rows = journal.state;
  function delivery(n, signal) {
    signal?.throwIfAborted();
    const row = rows[n - 1];
    requireValid(journal.current() && row && row.record.sequence === n, "GAP");
    const envelope = archive.get(row.record.delivery);
    signed(keys.channel, "delivery", row.record, row.signature);
    requireValid(envelope && digest(envelope) === row.record.digest && row.record.event === envelope.event &&
      row.record.delivery === envelope.delivery && row.record.deployment === config.deployment, "ORIGINAL");
    const request = receive(envelope, config, keys, time(row.at));
    return structuredClone({ ...row, request, envelope });
  }
  return {
    highWater() {
      requireValid(journal.current(), "WITNESS");
      return rows.length;
    },
    delivery,
    header(n, signal) {
      const { record, signature } = delivery(n, signal);
      return { record, signature };
    },
    capture(envelope, fingerprint, deployment) {
      const at = now();
      requireValid(journal.current() && deployment === config.deployment && fingerprint === digest(envelope), "CHANNEL");
      const prior = rows.find((row) => row.record.delivery === envelope.delivery);
      if (prior) {
        requireValid(prior.record.digest === fingerprint, "REPLAY");
        const { request } = delivery(prior.record.sequence);
        if (request.action) authorize(request, time(prior.at));
        return structuredClone(prior);
      }
      const request = receive(envelope, config, keys, at);
      const record = { sequence: rows.length + 1, deployment, delivery: envelope.delivery,
        event: envelope.event, digest: fingerprint };
      const row = { record, signature: seal("delivery", record), at: utc(at) };
      archive.put(envelope.delivery, envelope);
      requireValid(digest(archive.get(envelope.delivery)) === fingerprint, "ARCHIVE");
      if (request.action) authorize(request, at);
      rows.push(row);
      journal.save();
      return structuredClone(row);
    },
  };
}

// Independent authorization ledger. Deduplicate only exact signed requests.
// A cancellation is scoped to the task. Revoke affects one candidate.
export function authorizations(db, config, keys) {
  function all() {
    requireValid(db.current(), "WITNESS");
    return Object.values(db.state);
  }
  return {
    record(request, at) {
      approval(request, config, keys, at);
      const saved = db.state[request.request];
      if (saved) { requireValid(digest(saved.request) === digest(request), "REPLAY"); return; }
      db.state[request.request] = { request: structuredClone(request), at };
      db.save();
    },
    check(token) {
      return all().some(({ request: r }) => r.tested_sha === token.tested_sha &&
        (r.action === "cancel" && r.subject === token.task_id ||
          r.action === "revoke" && r.subject === token.candidate_key));
    },
    all,
  };
}

function sourceFacts(source, origin, job, config, keys) {
  const size = source.highWater();
  const chain = new Map();
  const controls = [];
  /** @type {import("./contracts.js").Checkpoint["delivery"] | undefined} */
  let delivery;
  for (let n = 1; n <= size; n++) {
    const { record, signature, envelope, at } = source.delivery(n);
    signed(keys.channel, "delivery", record, signature);
    requireValid(record.sequence === n && record.delivery === envelope.delivery &&
      record.deployment === config.deployment && record.event === envelope.event &&
      record.digest === digest(envelope), "ORIGINAL");
    const request = receive(envelope, config, keys, time(at));
    if (request.event === "push") {
      const after = request.tested_sha;
      requireValid(!chain.has(request.before) || chain.get(request.before) === after, "FORK");
      chain.set(request.before, after);
    }
    if (request.action) controls.push(request);
    if (record.delivery === job.delivery) {
      requireValid(isDeepStrictEqual(request, job.request), "SEMANTICS");
      delivery = { id: job.delivery, key: job.key, fingerprint: digest([record.event, envelope.body]),
        proof: { record, signature }, before: request.before, after: request.tested_sha,
        semantics: digest([record.digest, request]) };
    }
  }
  let cursor = sha(origin);
  while (chain.has(cursor)) {
    const after = chain.get(cursor);
    chain.delete(cursor);
    cursor = after;
  }
  requireValid(!chain.size && size === source.highWater(), "GAP");
  return { size, delivery, controls, cursor };
}

// The plan/history is a proposal. The other sources MUST be separate from
// the proposal and from the Checks being verified.
export function issueCheckpoint(request, sources) {
  const { config, keys, now, proposal, channel, approvals, measures, reports, origin, seal, schedule } = sources;
  const job = structuredClone(proposal(request));
  validateJob(job, config, keys);
  const facts = sourceFacts(channel, origin, job, config, keys);
  if (job.request.event === "schedule") {
    requireValid(isDeepStrictEqual(schedule(job.delivery), job.request), "CLOCK");
    facts.delivery = { id: job.delivery, key: job.key, fingerprint: digest(job.delivery) };
  }
  requireValid(facts.delivery && !job.revocation && !reports.frozen(job.key), "FROZEN");
  const controls = approvals.all();
  for (const { request: req, at } of controls) approval(req, config, keys, at);
  const requests = new Map(controls.map(({ request: req }) => [req.request, req]));
  for (const control of facts.controls) requireValid(digest(requests.get(control.request) ?? null) === digest(control), "GRANT_GAP");
  function authorized(grant) {
    if (!grant) return;
    const { accepted_at, ...req } = grant;
    requireValid(accepted_at && digest(requests.get(req.request) ?? null) === digest(req), "GRANT_GAP");
  }
  authorized(job.grant);
  const latest = {};
  for (const scope of scopes) {
    const history = job.history[scope];
    for (const [index, item] of history.entries()) {
      const plan = task(job.candidate, scope, index + 1);
      authorized(item.authorization);
      authorized(item.cancellation);
      const retry = controls.some(({ request: r }) => r.action === "retry" &&
        r.subject === plan.task_id && r.tested_sha === plan.tested_sha);
      requireValid(retry === (index + 1 < history.length), "GENERATION");
      const revoked = controls.some(({ request: r }) => r.action === "revoke" &&
        r.subject === job.key && r.tested_sha === plan.tested_sha);
      const cancelled = controls.some(({ request: r }) => r.action === "cancel" &&
        r.subject === plan.task_id && r.tested_sha === plan.tested_sha);
      requireValid(!revoked && (!cancelled || item.cancel && item.result?.reason !== "PASS"), "REVOKED");
      const run = reports.get(plan.task_id);
      if (run) requireValid(id(run.id) && run.app === plan.app_id && run.sha === plan.tested_sha &&
        run.name === plan.name && run.task_id === plan.task_id, "CHECK_ID");
      if (item.check_run_id) requireValid(run?.id === item.check_run_id, "CHECK_ID");
      if (item.report) requireValid(run?.summary === item.report.summary_digest &&
        run.conclusion === item.report.conclusion && run.status === "completed", "READBACK");
      const result = item.result;
      if (run?.status === "completed") {
        requireValid(result && run.conclusion === conclusions[result.reason] &&
          run.summary === digest(JSON.stringify(summary(plan, result))), "READBACK");
      } else if (run) requireValid(run.status === "in_progress" && run.conclusion === null, "PENDING");
      let measured;
      if (result?.reason === "PASS" || result?.receipt_digest) {
        const evidence = measures.get(plan.task_id);
        requireValid(evidence && digest(evidence.token) === digest(item.lease) &&
          evidence.reply.binding === digest(evidence.token), "BINDING");
        isolation(evidence.reply.isolation, config.image_digest);
        measured = resultOf(plan, evidence.token, evidence.reply, now());
        for (const field of ["execution", "exit_code", "signal", "cleanup_digest", "receipt_digest", "evidence_digest", "reason"])
          requireValid(measured[field] === result[field], "MEASUREMENT");
      }
      if (result?.reason === "UNMATCHED") requireValid(!plan.selected && !measures.get(plan.task_id), "UNMATCHED");
      if (index + 1 === history.length) latest[scope] = {
        generation: plan.generation, task_id: plan.task_id, check_run_id: run?.id ?? null,
        execution: measured?.execution ?? result?.execution ?? null, receipt_digest: measured?.receipt_digest ?? null,
        cleanup_digest: measured?.cleanup_digest ?? result?.cleanup_digest ?? null,
        evidence_digest: measured?.evidence_digest ?? null,
      };
    }
  }
  requireValid(channel.highWater() === facts.size && isDeepStrictEqual(approvals.all(), controls) &&
    !reports.frozen(job.key), "DRIFT");
  const record = { ...request, deployment: config.deployment, sequence: facts.size,
    head: digest([origin, config.deployment, facts.cursor, controls, job.key, facts.delivery]),
    cursor: facts.cursor, delivery: facts.delivery, job, latest, active: true, revoked: false, complete: true,
    expires_at: utc(now() + 30_000) };
  return { record, signature: seal("checkpoint", record) };
}
