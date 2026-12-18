// Test-only transport. All IDs, keys, objects, receipts and checks are synthetic.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, randomUUID, sign as edSign } from "node:crypto";
import { github, publish, reportGate } from "./checks.mjs";
import { control } from "./runtime.mjs";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { authorizations, deliverySource, issueCheckpoint, witnessStore } from "./evidence.mjs";
import { isolation } from "./manager.mjs";
import { receive, schedule } from "./intake.mjs";
import { enqueue, tick } from "./controller.mjs";
import { initial } from "./store.mjs";
import { branch, commands, digest, policy, repo, repoId, sign, utc } from "./policy.mjs";

export const base = "1".repeat(40);
export const head = "2".repeat(40);
export const merge = "3".repeat(40);
export const tree = "4".repeat(40);
export const next = "5".repeat(40);
export const both = ["scripts/install.sh", "server/internal/daemon/processtree/run.go"];
const repository = { id: repoId, full_name: repo, default_branch: "qqb_main" };

export function memoryWitness() {
  const heads = new Map();
  return {
    head: (name) => heads.get(name) ?? null,
    commit(name, previous, next, record) {
      assert.equal(this.head(name), previous);
      assert.equal(digest([name, record]), next);
      heads.set(name, next);
    },
  };
}

export function fixture(paths = both, realtime = false, deployment = digest("deployment")) {
  const config = { deployment, app_id: 321, installation_id: 654, image_digest: digest("image"), policy_digest: policy };
  const pairs = Object.fromEntries(["control", "channel", "witness"].map((role) => [role, generateKeyPairSync("ed25519")]));
  const keys = { webhook: randomBytes(32), ...Object.fromEntries(Object.entries(pairs).map(([k, v]) => [k, v.publicKey])) };
  function seal(role, domain, record) {
    return edSign(null, Buffer.from(domain + "\n" + JSON.stringify(record)), pairs[role].privateKey).toString("hex");
  }
  let clock = realtime ? Date.now() : Date.parse("2026-10-01T03:23:00.000Z");
  const state = initial(config, base);
  const runs = [];
  const calls = [];
  const requests = [];
  const pull = {
    number: 1, state: "open", mergeable: true, merge_commit_sha: merge, changed_files: paths.length,
    base: { repo: repository, ref: "qqb_main", sha: base }, head: { repo: repository, ref: "topic", sha: head },
  };
  const push = { before: base, after: head, ref: branch, deleted: false, forced: false };
  const f = {
    state, seal, guard: () => {}, sequence: () => state.sequence, caughtUp: () => true, runs, calls, requests, pull, push, config, keys, tip: base, now: () => realtime ? Date.now() : clock,
    advance: (ms) => { clock += ms; },
    files: paths.map((filename) => ({ filename, status: "modified" })),
    git: {
      commit: (hash) => ({ tree, parents: hash === merge ? [base, head] : [base] }),
      checkTip: () => {}, ancestor: () => {}, pullRefs: () => {}, diff: () => [...paths].sort(),
      source: () => ({ tree, input_digest: digest("source") }),
    },
    isolation: {
      image_digest: config.image_digest, host_arch: "arm64", os_version: "15.0", no_clipboard: true, no_agent: true, network_devices: 0, clean_sentinel: true, os: "darwin", arch: "arm64", offline: true,
      private_user: true, no_shares: true, no_credentials: true, fresh: true, go_version: "1.27.4",
      bash_version: "3.2.57", bsd_tools: true,
    },
  };
  const store = (state) => ({ state, save: () => {}, current: () => true });
  const originals = new Map();
  const grants = authorizations(store({}), config, keys, (...args) => f.gate.registerRetry(...args));
  const source = deliverySource({ config, keys, now: f.now, journal: store([]),
    archive: { put: (key, raw) => originals.set(key, structuredClone(raw)), get: (key) => originals.get(key) },
    seal: (domain, record) => seal("channel", domain, record), approvals: grants });
  const measures = new Map();
  const stops = new Map();
  const reports = new Map();
  const slots = new Map();
  function observeRun(value) {
    reports.set(value.external_id, {
      app: value.app.id, id: value.id, name: value.name, sha: value.head_sha, task_id: value.external_id,
      status: value.status, conclusion: value.conclusion,
      summary: value.output ? digest(value.output.summary) : undefined,
    });
  }
  f.observeRun = observeRun;
  const transport = async (url, options) => {
    const root = "https://api.github.com/repos/" + repo;
    assert.ok(url.startsWith(root));
    const path = url.slice(root.length);
    const { method, body } = options;
    const page = Number(new URL(url).searchParams.get("page"));
    requests.push({ method, path });
    let value;
    if (method === "POST") {
      value = { id: runs.length + 100, app: { id: config.app_id }, ...JSON.parse(body), conclusion: null };
      runs.push(value);
    } else if (path.startsWith("/check-runs/")) {
      value = runs.find((run) => run.id === Number(path.split("/").pop()));
      if (method === "PATCH") Object.assign(value, JSON.parse(body));
    } else if (path === "") value = repository;
    else if (path.startsWith("/git/ref/")) {
      value = { ref: branch, object: { sha: f.tip, type: "commit" } };
    } else if (path === "/pulls/" + pull.number) value = pull;
    else if (path.startsWith("/pulls/" + pull.number + "/files?")) value = f.files.slice((page - 1) * 100, page * 100);
    else if (path.startsWith("/commits/")) {
      const checks = runs.filter((run) => run.head_sha === path.split("/")[2]);
      value = { total_count: checks.length, check_runs: checks.slice((page - 1) * 100, page * 100) };
    } else throw new Error("Unexpected API path");
    if (method !== "GET") observeRun(value);
    const copy = structuredClone(value);
    f.onApi?.({ method, path, value: copy });
    return { ok: true, json: async () => copy };
  };
  f.github = github(randomUUID(), randomUUID(), transport);
  const intents = { state: {}, save: () => {}, current: () => true };
  f.gate = reportGate(store({}), f.now);
  f.reporter = (taskId) => publish(f, taskId, intents);
  f.intents = intents;
  f.sources = {
    recovery: () => null, applied: () => state, fault: (key) => stops.get(key),
    config, keys, now: f.now, origin: base, channel: source, approvals: grants, measures,
    reports: { status: (key) => f.gate.status(key), get: (task) => reports.get(task) },
    schedule: (slot) => slots.get(slot),
    proposal: (request) => Object.values(state.jobs).find((job) => request.purpose === "release"
      ? job.request.event === "push" && job.request.tested_sha === request.target
      : request.purpose === "audit" ? job.key === request.target
      : Object.values(job.history).some((entries) => entries.at(-1).plan.task_id === request.target)),
    seal: (domain, record) => seal("witness", domain, record),
  };
  f.authority = async (request) => {
    const { record } = issueCheckpoint(request, f.sources);
    f.onSnapshot?.(record);
    return { record, signature: seal("witness", "checkpoint", record) };
  };
  const starts = new Map();
  f.manager = async (message, source) => {
    const { operation, nonce, schema, ...token } = message;
    calls.push(operation);
    const reply = { nonce, schema, binding: digest(token), isolation: f.isolation };
    if (operation === "prepare") reply.state = "ready";
    if (operation === "read") {
      const latest = measures.get(token.task_id);
      if (!latest) throw new Error("UNKNOWN");
      return { ...latest.reply, nonce, state: latest.reply.state === "finished" ? "destroyed" : latest.reply.state };
    }
    if (operation === "execute") {
      assert.equal(source.input_digest, token.input_digest);
      reply.state = "running";
      reply.observation = { execution: "started", exit_code: null, signal: null };
    }
    if (operation === "destroy" || operation === "poll") {
      const resources = { guest: digest([token, 1]), layer: digest([token, 2]), media: digest([token, 3]) };
      reply.inventory = { resources, removed: resources, driver: [], independent: [], fenced: true,
        powered_off: true, group_stopped: true, disarmed: true };
      reply.revoked_at = clock;
      reply.observation = { execution: starts.get(token.task_id) ?? "not_started", exit_code: null, signal: null };
      reply.first_reason = grants.check(token) ? "CANCELLED" : clock >= Date.parse(token.expires_at) ? "TIMEOUT" : "MISSING";
      reply.cleanup = { stopped: true, unregistered: true, layer_removed: true, media_removed: true,
        no_residue: true, inventory_digest: digest([reply.binding, reply.inventory]), verified_at: utc(clock) };
      reply.state = operation === "destroy" ? "destroyed" : "finished";
    }
    if (operation === "poll") {
      const scope = token.command_id.slice(0, -3);
      reply.receipt = {
        schema: 1, task_id: token.task_id, generation: token.generation, tested_sha: token.tested_sha,
        input_digest: token.input_digest, image_digest: token.image_digest, lease_digest: token.lease_digest,
        os: "darwin", os_version: "15.0", arch: "arm64", bash_version: "3.2.57", go_version: "1.27.4",
        ...structuredClone(commands[scope]), started_at: token.issued_at, finished_at: utc(clock), collected_at: utc(clock),
        duration_ms: clock - Date.parse(token.issued_at), exit_code: 0, signal: null, timed_out: false,
        reason: "PASS", evidence_digest: digest(token),
      };
    }
    if (operation === "execute") starts.set(token.task_id, "unknown");
    if (operation === "destroy") {
      try { isolation(reply.isolation, token.image_digest); }
      catch { delete reply.isolation; reply.first_reason = "ISOLATION"; }
    }
    f.onManager?.(operation, reply);
    if (operation === "execute") starts.set(token.task_id, "started");
    if (operation === "poll" && reply.receipt) {
      const r = reply.receipt;
      reply.first_reason = r.timed_out ? "TIMEOUT" : r.exit_code !== 0 || r.signal !== null ||
        digest(r.cases) !== digest(commands[token.command_id.slice(0, -3)].cases) ? "TEST" : r.reason;
      if (reply.first_reason !== "PASS") r.reason = "TEST";
      reply.started_at = r.started_at;
      reply.finished_at = r.finished_at;
      reply.observation = { execution: "started", exit_code: r.exit_code, signal: r.signal };
    }
    if (operation === "poll" || operation === "destroy") {
      if (operation === "destroy" && measures.get(token.task_id)?.reply.state === "quarantined")
        return { ...measures.get(token.task_id).reply, nonce };
      if (!reply.cleanup?.no_residue) {
        reply.state = "quarantined";
        delete reply.cleanup;
      }
      stops.set(reply.binding, { binding: reply.binding, at: reply.revoked_at, cause: "WITHDRAWN" });
      measures.set(token.task_id, structuredClone({ token, reply }));
    }
    return reply;
  };
  f.envelope = (event = "pull_request", patch = {}, delivery = randomUUID()) => {
    const control = event === "control";
    const defaults = control ? { request_id: delivery, action: "manual", schema: 2, deployment: config.deployment, ref: branch, subject: null,
      sha: f.tip, target_sha: "", expires_at: utc(f.now() + 60_000) }
      : { repository, installation: { id: config.installation_id }, ...(event === "push" ? push
        : { action: "opened", number: 1, pull_request: pull }) };
    const raw = Buffer.from(JSON.stringify({ ...defaults, ...patch }));
    return { event, delivery, body: raw.toString("base64"), signature: control ? seal("control", "control", JSON.parse(raw)) : "sha256=" + sign(keys.webhook, raw) };
  };
  f.receive = async (envelope) => {
    const request = envelope !== undefined ? receive(envelope, config, keys, clock) : await schedule(f.github, clock);
    const id = envelope?.delivery ?? request.request;
    const fingerprint = envelope ? digest(envelope) : digest(id);
    if (state.deliveries[id]) {
      if (state.deliveries[id].fingerprint !== fingerprint) throw new Error("REPLAY");
      return state.deliveries[id].key;
    }
    // Direct unit tests enqueue before capture. Use the same gate order.
    if (request.action === "retry") f.gate.registerRetry(id, request.subject, digest(request));
    const key = await enqueue(state, request, f, id);
    state.deliveries[id] = { fingerprint, key, received_at: utc(clock) };
    if (envelope && !state.deliveries[envelope.delivery].sequence) {
      const { record, signature } = source.capture(envelope, digest(envelope), config.deployment);
      if (request.action) grants.settle({ record, signature, decided_at: utc(clock), rejected: null });
      state.sequence = record.sequence;
      state.received = state.sequence;
      Object.assign(state.deliveries[envelope.delivery], { sequence: record.sequence,
        header: digest(record), proof: { record, signature } });
    }
    if (!envelope) slots.set(state.jobs[key].delivery, structuredClone(state.jobs[key].request));
    return key;
  };
  f.step = (ms = 1000) => {
    f.advance(ms);
    return tick(state, () => {}, f);
  };
  f.submit = async (event = "pull_request") => {
    if (event === "push") f.tip = head;
    const key = await f.receive(f.envelope(event));
    return state.jobs[key];
  };
  f.control = (action, subject, sha = head) => f.receive(f.envelope("control", { action, subject, sha }));
  return f;
}

export function directory(t) {
  const path = mkdtempSync(join(realpathSync(tmpdir()), "ledger-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

export async function entrypoint(t, f = fixture(["scripts/install.sh"]), external = undefined) {
  const { channel } = f.sources;
  f.git.checkMirror = () => {};
  const c = { directory: directory(t), witness: witnessStore(directory(t), f.config.deployment, "controller"),
    delivery: channel.delivery, settle: f.sources.approvals.settle, highWater: channel.highWater, reporter: f.reporter };
  // Simulate archival at the independent witness, before the controller
  // can replace the original pending entry with a recovered measurement.
  const pending = new Map();
  const commit = c.witness.commit;
  c.witness.commit = (name, previous, next, record) => {
    commit(name, previous, next, record);
    if (name !== "controller") return;
    for (const job of Object.values(JSON.parse(record).state.jobs)) {
      for (const entry of Object.values(job.history).flat()) {
        const id = entry.plan.task_id;
        if (entry.failureProof === "pending" && !pending.has(id)) pending.set(id, entry);
      }
    }
  };
  f.sources.recovery = (task) => structuredClone(pending.get(task) ?? null);
  // Signing authorities read proposals from persisted controller versions,
  // never from the controller object under test.
  function view() {
    return JSON.parse(readFileSync(join(c.directory, "controller.json"), "utf8")).state;
  }
  let binding = null;
  const run = (action) => control(action, [base], c, f, external ?? (async (msg, input) => {
    if (msg.operation === "status") return { state: "status", nonce: msg.nonce, schema: 1,
      binding: digest(msg), quarantine: false, active: binding };
    const reply = await f.manager(msg, input);
    binding = ["execute", "prepare"].includes(msg.operation) ? reply.binding : null;
    return reply;
  }));
  f.sources.applied = () => {
    const record = readFileSync(join(c.directory, "controller.json"), "utf8");
    assert.equal(c.witness.head("controller"), digest(["controller", record]));
    return JSON.parse(record).state;
  };
  f.sources.proposal = ({ target }) => Object.values(view().jobs).find((job) =>
    Object.values(job.history).some((list) => list.at(-1).plan.task_id === target));
  f.sources.schedule = (slot) => JSON.parse(readFileSync(join(c.directory, "clock.json"), "utf8")).state[slot];
  await run("init");
  const deliver = (env) => channel.capture(env, digest(env), f.config.deployment);
  return { f, run, c, view, deliver };
}
