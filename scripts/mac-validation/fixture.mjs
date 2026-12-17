// Test-only transport. All IDs, keys, objects, receipts and checks are synthetic.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { github } from "./checks.mjs";
import { accept, tick } from "./controller.mjs";
import { initial } from "./store.mjs";
import { branch, commands, digest, policy, repo, repoId, sign, utc } from "./policy.mjs";

export const base = "1".repeat(40);
export const head = "2".repeat(40);
export const merge = "3".repeat(40);
export const tree = "4".repeat(40);
export const next = "5".repeat(40);
export const both = ["scripts/install.sh", "server/internal/daemon/processtree/run.go"];
const repository = { id: repoId, full_name: repo, default_branch: "qqb_main" };

export function fixture(paths = both) {
  const config = { app_id: 321, installation_id: 654, image_digest: digest("image"), policy_digest: policy };
  const keys = { control: randomBytes(32), webhook: randomBytes(32) };
  let clock = Date.parse("2026-10-01T03:23:00.000Z");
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
    state, runs, calls, requests, pull, push, config, keys, tip: base, now: () => clock,
    advance: (ms) => { clock += ms; },
    files: paths.map((filename) => ({ filename, status: "modified" })),
    git: {
      commit: (hash) => ({ tree, parents: hash === merge ? [base, head] : [base] }),
      ancestor: () => {}, pullRefs: () => {}, diff: () => [...paths].sort(),
      source: () => ({ tree, input_digest: digest("source") }),
    },
    isolation: {
      image_digest: config.image_digest, host_arch: "arm64", os: "darwin", arch: "arm64", offline: true,
      private_user: true, no_shares: true, no_credentials: true, fresh: true, go_version: "1.27.4",
      bash_version: "3.2.57", bsd_tools: true,
    },
  };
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
    } else if (path === "/pulls/1") value = pull;
    else if (path.startsWith("/pulls/1/files?")) value = f.files.slice((page - 1) * 100, page * 100);
    else if (path.startsWith("/commits/")) {
      const checks = runs.filter((run) => run.head_sha === path.split("/")[2]);
      value = { total_count: checks.length, check_runs: checks.slice((page - 1) * 100, page * 100) };
    } else throw new Error("Unexpected API path");
    const copy = structuredClone(value);
    f.onApi?.({ method, path, value: copy });
    return { ok: true, json: async () => copy };
  };
  f.github = github(randomUUID(), randomUUID(), transport);
  f.manager = async (message, source) => {
    const { operation, nonce, schema, ...token } = message;
    calls.push(operation);
    const reply = { nonce, schema, binding: digest(token), isolation: f.isolation };
    if (operation === "prepare") reply.state = "ready";
    if (operation === "execute") {
      assert.equal(source.input_digest, token.input_digest);
      reply.state = "running";
    }
    if (operation === "destroy" || operation === "poll") {
      reply.cleanup = { stopped: true, unregistered: true, layer_removed: true, media_removed: true,
        no_residue: true, verified_at: utc(clock) };
      reply.state = operation === "destroy" ? "destroyed" : "finished";
    }
    if (operation === "poll") {
      const scope = token.command_id.slice(0, -3);
      reply.receipt = {
        schema: 1, task_id: token.task_id, generation: token.generation, tested_sha: token.tested_sha,
        input_digest: token.input_digest, image_digest: token.image_digest, lease_digest: token.lease_digest,
        os: "darwin", arch: "arm64", bash_version: "3.2.57", go_version: "1.27.4",
        ...structuredClone(commands[scope]), started_at: token.issued_at, finished_at: utc(clock),
        duration_ms: clock - Date.parse(token.issued_at), exit_code: 0, signal: null, timed_out: false,
        reason: "PASS", evidence_digest: digest(token),
      };
    }
    f.onManager?.(operation, reply);
    return reply;
  };
  f.envelope = (event = "pull_request", patch = {}, delivery = randomUUID()) => {
    const control = event === "control";
    const defaults = control ? { request_id: delivery, action: "manual", schema: 1, ref: branch, subject: null,
      sha: f.tip, target_sha: "", expires_at: utc(clock + 60_000) }
      : { repository, installation: { id: config.installation_id }, ...(event === "push" ? push
        : { action: "opened", number: 1, pull_request: pull }) };
    const raw = Buffer.from(JSON.stringify({ ...defaults, ...patch }));
    return { event, delivery, body: raw.toString("base64"), signature: "sha256=" + sign(control ? keys.control : keys.webhook, raw) };
  };
  f.receive = (envelope) => accept(state, () => {}, f, envelope);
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
