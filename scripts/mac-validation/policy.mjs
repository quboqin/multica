import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

/** @import { Config, Scope, Candidate } from "./contracts.js" */

export const repo = "quboqin/multica";
export const repoId = 1349369744;
export const branch = "refs/heads/qqb_main";
/** @type {Scope[]} */
export const scopes = ["install", "processtree"];
export const limits = { queue: 900_000, heartbeat: 90_000, run: 21_600_000, destroy: 120_000 };

/** @param {unknown} ok @returns {asserts ok} */
export function requireValid(ok, code = "INVALID") {
  if (!ok) throw new Error(code);
}
/** @param {number} n */
export function id(n) {
  return Number.isSafeInteger(n) && n > 0;
}
/** @param {unknown} value */
export function sha(value) {
  requireValid(typeof value === "string" && /^[a-f0-9]{40}$/.test(value) && !/^0+$/.test(value), "SHA");
  return value;
}
/** @param {unknown} value */
export function hex(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value) && !/^0+$/.test(value);
}
/** @param {object} object @param {string} fields */
export function exact(object, fields) {
  requireValid(object?.constructor === Object && isDeepStrictEqual(Object.keys(object).sort(), fields.split(" ").sort()), "FIELDS");
}
/** @param {number} ms */
export function utc(ms) {
  return new Date(ms).toISOString();
}
/** @param {string} value */
export function time(value) {
  const ms = Date.parse(value);
  requireValid(Number.isFinite(ms) && utc(ms) === value, "TIME");
  return ms;
}
/** @param {unknown} data */
export function digest(data) {
  return createHash("sha256").update(Buffer.isBuffer(data) ? data : JSON.stringify(data)).digest("hex");
}
/** @param {Buffer} key @param {string|Buffer} bytes */
export function sign(key, bytes) {
  requireValid(Buffer.isBuffer(key) && key.length >= 32, "IDENTITY");
  return createHmac("sha256", key).update(bytes).digest("hex");
}
/** @param {Buffer} key @param {string|Buffer} bytes @param {string} signature */
export function authenticate(key, bytes, signature) {
  requireValid(hex(signature) && timingSafeEqual(Buffer.from(signature), Buffer.from(sign(key, bytes))), "SIGNATURE");
}

const both = [".github/workflows/ci.yml", ".github/ci-paths.json", "scripts/ci-scope.mjs", "scripts/ci-scope.test.mjs"];
export const paths = {
  install: ["scripts/install.sh", "scripts/install.test.sh", "scripts/install.ps1", "scripts/install.ps1.test.ps1",
    ".env.example", "docker-compose.selfhost.yml", "docker-compose.selfhost.build.yml", ...both],
  processtree: ["server/internal/daemon/processtree/**", ...both],
};
export const commands = {
  install: {
    cwd: ".", argv: ["bash", "scripts/install.test.sh"],
    cases: {
      test_brew_install_failure_falls_back_to_release_binary: 1,
      test_brew_tap_failure_falls_back_to_release_binary: 1,
      test_remote_ssh_install_prints_token_login_hint: 1,
      test_local_install_does_not_print_token_login_hint: 1,
      test_with_server_uses_compose_published_ports: 1,
      test_with_server_fails_when_compose_port_is_unavailable: 1,
      test_with_server_fails_when_checkout_does_not_land: 1,
      test_cli_lookup_failure_does_not_claim_up_to_date: 1,
      end_marker: 1,
    },
  },
  processtree: {
    cwd: "server", argv: ["go", "test", "./internal/daemon/processtree/", "-v", "-count=3", "-timeout=5m"],
    cases: {
      TestCombinedOutputKillsDescendantsHoldingOutput: 3,
      TestCombinedOutputSucceedsWhileExitedDescendantsDrain: 3,
      rounds: [1, 2, 3].map((round) => ({
        round, descendants_killed: true, drain_passed: true, drain_iterations: 1000,
      })),
    },
  },
};

// This module is distributed with the reviewed controller, never loaded from the input tree.
export const policy = digest({ version: 2, paths, commands, go: "1.27.4", limits });
/** @param {string} event @param {string[]} files */
export function decide(event, files) {
  requireValid(["pr", "push", "schedule", "manual"].includes(event));
  const full = event === "schedule" || event === "manual";
  const sorted = [...new Set(files)].sort();
  const decisions = scopes.map((scope) => {
    const hits = sorted.filter((file) => paths[scope].some((pattern) =>
      pattern.endsWith("/**") ? file.startsWith(pattern.slice(0, -2)) : file === pattern));
    return { scope, hits: hits.length, selected: full || hits.length > 0, reason: full ? "FULL" : hits.length ? "MATCH" : "UNMATCHED" };
  });
  return { paths_digest: digest(sorted), policy_digest: policy, decisions };
}

/** @param {Config} config */
export function configCheck(config) {
  requireValid(hex(config.deployment) && id(config.app_id) && config.app_id !== 15368 && id(config.installation_id) &&
    config.app_id !== config.installation_id && hex(config.image_digest) && config.policy_digest === policy, "IDENTITY");
}

/** @param {Candidate} candidate @param {Scope} scope @param {number} generation */
export function task(candidate, scope, generation) {
  const decision = candidate.decisions.find((item) => item.scope === scope);
  requireValid(id(generation) && decision && candidate.policy_digest === policy);
  const suffix = candidate.request && candidate.event !== "pr" ? "-" + digest(candidate.request).slice(0, 20) : "";
  const name = "mac-" + candidate.event + "-" + scope + "-v1" + suffix;
  const command_id = scope + "-v1";
  const decision_digest = digest([candidate, decision]);
  const task_id = digest([decision_digest, name, command_id, commands[scope], generation]);
  return { ...candidate, ...decision, candidate_key: digest(candidate), name, generation, command_id, task_id, decision_digest };
}
