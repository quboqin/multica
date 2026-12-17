#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { pathToFileURL } from "node:url";
import { github, verifyPush } from "./mac-validation/checks.mjs";
import { accept, audit, statistics, tick } from "./mac-validation/controller.mjs";
import { manager } from "./mac-validation/manager.mjs";
import { objects } from "./mac-validation/objects.mjs";
import { configCheck, decide, hex, policy, requireValid, sha } from "./mac-validation/policy.mjs";
import { locked } from "./mac-validation/store.mjs";

/** @param {string|undefined} value */
function secret(value) {
  requireValid(value && hex(value), "KEY");
  return Buffer.from(value, "hex");
}

/** @param {string[]} argv @param {NodeJS.ProcessEnv} env */
export async function main(argv, env) {
  const [action, ...args] = argv;
  if (action === "policy") return { policy_digest: policy };
  if (action === "diff") {
    const files = objects(".").diff(sha(args[0]), sha(args[1]));
    return { offline: true, files: files.length, ...decide("push", files) };
  }
  const config = {
    fork_association: env.MAC_FORK_ASSOCIATION === "verified",
    app_id: Number(env.MAC_APP_ID), installation_id: Number(env.MAC_INSTALLATION_ID),
    policy_digest: env.MAC_POLICY_DIGEST ?? "", image_digest: env.MAC_IMAGE_DIGEST ?? "",
  };
  configCheck(config);
  requireValid(env.MAC_MIRROR && env.MAC_MIRROR.startsWith("/"), "MIRROR");
  const git = objects(env.MAC_MIRROR);
  const reader = () => github(env.MAC_READ_TOKEN ?? "");
  if (action === "verify-push") {
    /** @type {import("./mac-validation/contracts.js").Services} */
    const services = { config, git, now: Date.now, github: reader() };
    const [before, after, install, processtree] = args;
    return verifyPush(services, before, after, { install: Number(install), processtree: Number(processtree) });
  }
  requireValid(env.MAC_LEDGER && env.MAC_LEDGER.startsWith("/"), "LEDGER");
  return locked(env.MAC_LEDGER, config, async (state, save) => {
    if (action === "init") return { cursor: state.cursor };
    if (action === "status") return { cursor: state.cursor, quarantine: state.quarantine, attempts: statistics(state) };
    /** @type {import("./mac-validation/contracts.js").Services} */
    const services = { config, git, now: Date.now, github: reader() };
    if (action === "accept" || action === "schedule") {
      let envelope;
      if (action === "accept") {
        const control = secret(env.MAC_CONTROL_KEY);
        requireValid(env.MAC_WEBHOOK_KEY && env.MAC_WEBHOOK_KEY.length >= 32, "WEBHOOK_KEY");
        const webhook = Buffer.from(env.MAC_WEBHOOK_KEY, "utf8");
        requireValid(!control.equals(webhook), "SHARED_KEY");
        services.keys = { control, webhook };
        envelope = JSON.parse(readFileSync(0, "utf8"));
      }
      return { accepted: true, key: await accept(state, save, services, envelope) };
    }
    if (action === "audit") return audit(state.jobs[args[0]], services);
    requireValid(action === "tick" && env.MAC_MODE === "approved-live" && !env.GITHUB_ACTIONS &&
      hostname() === env.MAC_SERVICE_HOST && process.platform === "darwin" && process.arch === "arm64" &&
      process.getuid?.() !== 0 && process.getuid && String(process.getuid()) === env.MAC_SERVICE_UID, "LIVE_DISABLED");
    requireValid(env.MAC_CHECKS_TOKEN?.trim() && env.MAC_CHECKS_TOKEN !== env.MAC_READ_TOKEN, "NO_REPORTER");
    services.github = github(env.MAC_READ_TOKEN ?? "", env.MAC_CHECKS_TOKEN);
    services.manager = manager(env.MAC_MANAGER_SOCKET ?? "", secret(env.MAC_MANAGER_KEY));
    return { alerts: await tick(state, save, services) };
  }, action === "init" ? sha(args[0]) : undefined);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), process.env).then((result) => {
    console.log(JSON.stringify(result));
    if (result && typeof result === "object" && "alerts" in result && Array.isArray(result.alerts) && result.alerts.length) process.exitCode = 1;
  }).catch((error) => {
    console.error(/^[A-Z_]+$/.test(error.message) ? error.message : "VALIDATION_BLOCKED");
    process.exitCode = 1;
  });
}
