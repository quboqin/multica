#!/usr/bin/env node
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { cpus } from "node:os";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";

const buildEnv = {
  NODE_OPTIONS: "--max-old-space-size=2048",
  RAYON_NUM_THREADS: "2",
  NEXT_TELEMETRY_DISABLED: "1",
  CI: "true",
};
const hash = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const capture = (cmd, args, cwd, env = process.env) => execFileSync(cmd, args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

export function validateTarget(value) {
  if (!/^[a-fA-F0-9]{40}$/.test(value ?? "")) throw new Error("A full 40-character commit SHA is required");
  return value.toLowerCase();
}

export function resources(cwd) {
  const read = (path) => {
    try { return readFileSync(path, "utf8").trim(); }
    catch (error) { return `unavailable: ${error.code}`; }
  };
  let disk;
  try { disk = capture("df", ["-Pk", cwd], cwd); }
  catch { disk = "unavailable"; }
  const membership = read("/proc/self/cgroup");
  const unifiedPath = membership.split("\n").find((line) => line.startsWith("0::"))?.slice(3);
  const cgroupRoot = unifiedPath ? join("/sys/fs/cgroup", unifiedPath) : null;
  return {
    at: new Date().toISOString(),
    memory: read("/proc/meminfo"),
    cgroupMembership: membership,
    cgroupRoot: cgroupRoot ?? "unavailable: unified cgroup not mounted",
    cgroup: Object.fromEntries([
      "memory.max", "memory.current", "memory.peak", "memory.events", "memory.swap.max", "memory.swap.current", "cpu.max", "cpu.stat",
    ].map((name) => [name, cgroupRoot ? read(join(cgroupRoot, name)) : "unavailable: unified cgroup not mounted"])),
    cpuCount: cpus().length,
    cpuModel: cpus()[0]?.model ?? "unavailable",
    disk,
  };
}

// GNU timeout bounds the process group, including Next's type-check child.
export async function runStage(command, args, { cwd, reportDir, name, env }) {
  const log = join(reportDir, `${name}.log`);
  writeFileSync(log, "");
  const started = Date.now();
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const output = (data) => { appendFileSync(log, data); process.stdout.write(data); };
  child.stdout.on("data", output);
  child.stderr.on("data", output);
  return await new Promise((resolveResult, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolveResult({ code: code ?? 1, signal, elapsedMs: Date.now() - started }));
  });
}

export async function diagnose(candidate, reportDir, { env = process.env, run = runStage, nodeVersion = process.version } = {}) {
  candidate = resolve(candidate);
  reportDir = resolve(reportDir);
  mkdirSync(reportDir, { recursive: true });
  const report = {
    target: env.DIAGNOSTIC_TARGET_SHA,
    workflowRef: env.DIAGNOSTIC_WORKFLOW_REF ?? "unavailable (local)",
    workflowSHA: env.DIAGNOSTIC_WORKFLOW_SHA ?? "unavailable (local)",
    runner: Object.fromEntries(["RUNNER_OS", "RUNNER_ARCH", "RUNNER_ENVIRONMENT", "ImageOS", "ImageVersion"].map((key) => [key, env[key] ?? "unavailable"])),
    nodeVersion,
    buildEnv,
    comparison: "Same serial pnpm --filter @multica/web build, 2GiB Node heap, Rayon 2, 600s deadline as local failure. Clean runner checkout; no managed .env.worktree, API, DB, daemon or other frontend tasks. Installed lockfile determines compiler versions. Not normal CI gates.",
    stages: [],
  };
  const sample = (phase) => appendFileSync(join(reportDir, "resources.jsonl"), JSON.stringify({ phase, ...resources(candidate) }) + "\n");
  sample("before");
  const monitor = setInterval(() => sample("during"), 5000);
  try {
    report.target = validateTarget(report.target);
    report.checkoutSHA = capture("git", ["rev-parse", "HEAD"], candidate);
    if (report.checkoutSHA !== report.target) throw new Error("Checkout does not match requested candidate SHA");
    if (!/^v22\./.test(nodeVersion)) throw new Error("Diagnostic requires Node 22");
    if (capture("git", ["status", "--porcelain", "--untracked-files=normal"], candidate)) throw new Error("Candidate must be a clean checkout");
    for (const path of ["apps/web/.next", ".turbo", "apps/web/.env", "apps/web/.env.local", "apps/web/.env.production", "apps/web/.env.production.local", ".env", ".env.worktree"]) {
      if (existsSync(join(candidate, path))) throw new Error(`Candidate contains local state: ${path}`);
    }
    const pkg = JSON.parse(readFileSync(join(candidate, "package.json"), "utf8"));
    const web = JSON.parse(readFileSync(join(candidate, "apps/web/package.json"), "utf8"));
    report.packageManager = pkg.packageManager;
    const manager = /^pnpm@(\d+\.\d+\.\d+)(?:\+.+)?$/.exec(pkg.packageManager ?? "");
    if (!manager) throw new Error("Candidate must pin pnpm in packageManager");
    report.pnpmVersion = capture("pnpm", ["--version"], candidate, env);
    if (report.pnpmVersion !== manager[1]) throw new Error("Resolved pnpm differs from candidate packageManager");
    if (web.scripts?.build !== "next build") throw new Error("Candidate Web entry is not the reviewed full next build");
    report.lockSHA256 = hash(join(candidate, "pnpm-lock.yaml"));
    for (const [name, args] of [
      ["install", ["install", "--frozen-lockfile"]],
      ["build", ["--filter", "@multica/web", "build"]],
    ]) {
      const command = "/usr/bin/time";
      const commandArgs = ["-v", "-o", join(reportDir, `${name}-time.txt`), "timeout", "--kill-after=10s", "600s", "pnpm", ...args];
      const result = await run(command, commandArgs, { cwd: candidate, reportDir, name, env: { ...env, ...buildEnv } });
      report.stages.push({ name, command: [command, ...commandArgs], ...result });
      sample(`after-${name}`);
      if (result.code !== 0) { report.exitCode = result.code; return result.code; }
      if (hash(join(candidate, "pnpm-lock.yaml")) !== report.lockSHA256) throw new Error("Candidate lockfile changed");
      if (name === "install") {
        report.nextVersion = capture("pnpm", ["--filter", "@multica/web", "exec", "next", "--version"], candidate, env);
        report.typescriptVersion = capture("pnpm", ["--filter", "@multica/web", "exec", "tsc", "--version"], candidate, env);
        if (existsSync(join(candidate, "apps/web/.next"))) throw new Error("Install produced stale Web build output");
      }
    }
    report.exitCode = 0;
    return 0;
  } catch (error) {
    report.error = error.message;
    report.exitCode = 1;
    console.error(error.message);
    return 1;
  } finally {
    clearInterval(monitor);
    sample("after");
    writeFileSync(join(reportDir, "result.json"), JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify(report, null, 2));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 4) throw new Error("Usage: web-build-diagnostic.mjs <clean-candidate> <report-dir>");
  process.exitCode = await diagnose(process.argv[2], process.argv[3]);
}
