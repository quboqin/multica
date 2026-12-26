#!/usr/bin/env node
import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resources, validateTarget } from "./web-build-diagnostic.mjs";
import { connectConverter } from "./go-diagnostic-converter.mjs";
import { createProgressSampler } from "./go-diagnostic-progress.mjs";

const implementation = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const testEnvironment = { GOFLAGS: "-p=1", GOMAXPROCS: "2", GOMEMLIMIT: "2GiB" };
export const testCommands = [
  { name: "agent", command: "make", args: ["env-exec", "ARGS=-- bash scripts/test-go.sh --race --only agent"] },
  { name: "complete", command: "make", args: ["test"] },
];
const capture = (command, args, cwd) => execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
export const redact = (text) => text.replace(/(postgres(?:ql)?:\/\/)[^@\s]+@/g, "$1[redacted]@")
  .replace(/\b(?:mat_|mpat_|mpt_)[A-Za-z0-9_-]+/g, "[redacted-token]");

export const stageBudgetSeconds = (name) => name === "complete" ? 1800 : 1200;

export async function runDiagnosticStage(command, args, { cwd, env, reportDir, name, budgetSeconds = 1200, sampleIntervalMs = 5000 }) {
  const startedAt = new Date().toISOString(), started = Date.now();
  const log = join(reportDir, `${name}.log`);
  writeFileSync(log, "");
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let modulePath;
  try { modulePath = readFileSync(join(cwd, "server/go.mod"), "utf8").match(/^module\s+(\S+)/m)?.[1]; } catch { /* Setup stages may not have Go input. */ }
  const progress = join(reportDir, `${name}-processes.jsonl`);
  writeFileSync(progress, "");
  const sampler = createProgressSampler(child.pid, { modulePath });
  const sample = (phase) => appendFileSync(progress, JSON.stringify(sampler(phase)) + "\n");
  sample("started");
  const monitor = setInterval(() => sample("during"), sampleIntervalMs);
  const deadline = setTimeout(() => sample("before-timeout"), Math.max(0, budgetSeconds * 1000 - Math.min(1000, budgetSeconds * 200)));
  for (const [source, stream] of [["stdout", child.stdout], ["stderr", child.stderr]]) {
    createInterface({ input: stream }).on("line", (line) => {
      const safe = `${new Date().toISOString()} [${source}] ${redact(line)}\n`;
      appendFileSync(log, safe); process.stdout.write(safe);
    });
  }
  return await new Promise((done) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearInterval(monitor); clearTimeout(deadline);
      sample("finished");
      done({ ...result, startedAt, endedAt: new Date().toISOString(), elapsedMs: Date.now() - started });
    };
    child.once("error", (error) => finish({ code: 1, error: redact(error.message) }));
    child.once("close", (code, signal) => finish({ code: code ?? 1, signal }));
  });
}

export async function runTestCommands(stage) {
  const results = [];
  // Each command gets a fresh test cache; failures never suppress the next command.
  for (const step of testCommands) {
    const reset = await stage(`${step.name}-test-cache`, "go", ["clean", "-testcache"]);
    if (reset.code !== 0) throw new Error("Could not clear the test cache");
    results.push(await stage(step.name, step.command, step.args));
  }
  return results;
}

export function converterEvidence(file) {
  if (!existsSync(file)) return { executed: false, reason: "No PDF from TestDocumentExportPrivateConverter" };
  const bytes = readFileSync(file);
  return { executed: bytes.length >= 1000 && bytes.subarray(0, 5).toString() === "%PDF-", bytes: bytes.length, sha256: sha256(file) };
}

export async function diagnoseGo(candidate, reportDir, { env = process.env, run = runDiagnosticStage, connect = connectConverter } = {}) {
  candidate = resolve(candidate); reportDir = resolve(reportDir);
  mkdirSync(reportDir, { recursive: true });
  const report = { target: env.DIAGNOSTIC_TARGET_SHA, workflowRef: env.DIAGNOSTIC_WORKFLOW_REF,
    workflowSHA: env.DIAGNOSTIC_WORKFLOW_SHA, eventSHA: env.DIAGNOSTIC_EVENT_SHA,
    runURL: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
    testEnvironment, stages: [], exitCode: 1 };
  const executionEnv = { ...env, ...testEnvironment, CI: "true", MULTICA_RUN_REAL_AGENT_SMOKE: "0",
    OFFICE_PREVIEW_URL: "http://127.0.0.1:13080", REDIS_URL: "redis://127.0.0.1:16379/1",
    REDIS_TEST_URL: "redis://127.0.0.1:16379/1", DOCUMENT_EXPORT_TEST_PDF: join(reportDir, "complete-converter.pdf") };
  const project = `go-diagnostic-${env.GITHUB_RUN_ID ?? "local"}`;
  const compose = ["compose", "-p", project,
    "--env-file", join(candidate, ".env.worktree"), "-f", join(candidate, "docker-compose.selfhost.yml"),
    "-f", join(implementation, ".github/go-diagnostic.override.yml")];
  const sample = (phase) => appendFileSync(join(reportDir, "resources.jsonl"), JSON.stringify({ phase, ...resources(candidate) }) + "\n");
  let servicesAttempted = false, environmentAttempted = false, monitor, converter;
  const stage = async (name, command, args) => {
    sample(`${name}:before`);
    const budgetSeconds = stageBudgetSeconds(name);
    const result = await run("timeout", ["--kill-after=10s", `${budgetSeconds}s`, command, ...args], { cwd: candidate, env: executionEnv, reportDir, name, budgetSeconds });
    report.stages.push({ name, command, args, budgetSeconds, ...result });
    sample(`${name}:after`);
    writeFileSync(join(reportDir, "result.json"), JSON.stringify(report, null, 2));
    return result;
  };
  const requireStage = async (...args) => { const result = await stage(...args); if (result.code !== 0) throw new Error(`${args[0]} failed (${result.code})`); };
  try {
    report.target = validateTarget(report.target);
    report.checkoutSHA = capture("git", ["rev-parse", "HEAD"], candidate);
    report.implementationSHA = capture("git", ["rev-parse", "HEAD"], implementation);
    if (report.checkoutSHA !== report.target || report.implementationSHA !== env.DIAGNOSTIC_WORKFLOW_SHA) throw new Error("Candidate/workflow checkout does not match the requested provenance");
    if (capture("git", ["status", "--porcelain"], candidate)) throw new Error("Candidate checkout is not clean");
    for (const file of [".env", ".env.worktree"]) if (existsSync(join(candidate, file))) throw new Error("Candidate contains an existing environment");
    if (existsSync(executionEnv.DOCUMENT_EXPORT_TEST_PDF)) throw new Error("Converter evidence already exists");
    report.hashes = Object.fromEntries(["Makefile", "scripts/test-go.sh", "scripts/go-test-with-agent-cli-guard.sh", "server/go.mod", "server/go.sum", "pnpm-lock.yaml", "docker-compose.selfhost.yml"].map((file) => [file, sha256(join(candidate, file))]));
    report.tools = { go: capture("go", ["version"], candidate), git: capture("git", ["--version"], candidate), gitExecPath: capture("git", ["--exec-path"], candidate) };
    report.tools.gitHTTPSHelperSHA256 = sha256(join(report.tools.gitExecPath, "git-remote-https"));
    report.capability = JSON.parse(capture("python3", [join(implementation, ".github/scripts/go-environment-diagnostics.py")], candidate));
    writeFileSync(join(reportDir, "capability.json"), JSON.stringify(report.capability, null, 2));
    monitor = setInterval(() => sample("during"), 5000);
    await requireStage("environment-file", "make", ["worktree-env"]);
    appendFileSync(join(candidate, ".env.worktree"), `\nOFFICE_PREVIEW_URL=${executionEnv.OFFICE_PREVIEW_URL}\nREDIS_URL=${executionEnv.REDIS_URL}\nREDIS_TEST_URL=${executionEnv.REDIS_TEST_URL}\n`);
    const database = readFileSync(join(candidate, ".env.worktree"), "utf8").match(/^POSTGRES_DB=(.+)$/m)?.[1];
    report.services = { postgres: { host: "localhost", port: 5432, database, source: "candidate ensure-postgres.sh / docker-compose.yml" }, redis: { host: "127.0.0.1", port: 16379, db: 1 }, office: executionEnv.OFFICE_PREVIEW_URL };
    servicesAttempted = true;
    await requireStage("services", "docker", [...compose, "up", "-d", "--no-deps", "office-preview", "diagnostic-redis"]);
    converter = await connect(compose, project, candidate);
    report.services.converterConnection = converter.evidence;
    await requireStage("converter-health", "curl", ["--fail", "--silent", "--show-error", "--retry", "30", "--retry-connrefused", "--retry-delay", "1", "--max-time", "5", `${executionEnv.OFFICE_PREVIEW_URL}/health`]);
    await requireStage("redis-health", "docker", [...compose, "exec", "-T", "diagnostic-redis", "redis-cli", "-n", "1", "ping"]);
    environmentAttempted = true;
    await requireStage("environment-register", "make", ["up", "C=api"]);
    // Background API consumers must not compete with DB-backed tests.
    await requireStage("api-stop", "make", ["down", "C=api"]);
    await requireStage("postgres-health", "docker", ["compose", "exec", "-T", "postgres", "pg_isready", "-U", "multica", "-d", database]);
    const results = await runTestCommands(stage);
    report.converter = { test: "TestDocumentExportPrivateConverter", ...converterEvidence(executionEnv.DOCUMENT_EXPORT_TEST_PDF) };
    writeFileSync(join(reportDir, "converter-evidence.json"), JSON.stringify(report.converter, null, 2));
    console.log("Private converter execution:", JSON.stringify(report.converter));
    if (capture("git", ["diff", "--name-only", "HEAD"], candidate)) throw new Error("Tracked candidate input changed during diagnostic");
    report.exitCode = results.find((result) => result.code !== 0)?.code ?? (report.converter.executed && report.capability.compatible ? 0 : 1);
  } catch (error) {
    report.error = redact(error.message); report.exitCode = 1;
  } finally {
    if (monitor) clearInterval(monitor);
    if (servicesAttempted) {
      await stage("converter-state", "docker", ["inspect", "--format", '{"state":{{json .State}},"ports":{{json .NetworkSettings.Ports}},"requestedPorts":{{json .HostConfig.PortBindings}},"networks":{{json .NetworkSettings.Networks}}}', `${project}-office-preview-1`]);
      await stage("private-services-status", "docker", [...compose, "ps", "--all", "--format", "json"]);
      await stage("converter-logs", "docker", [...compose, "logs", "--no-color", "--timestamps", "--tail", "200", "office-preview"]);
    }
    if (converter) await converter.close();
    if (environmentAttempted) await stage("cleanup-api", "make", ["down", "C=api"]);
    if (servicesAttempted) await stage("cleanup-private-services", "docker", [...compose, "down", "--volumes"]);
    // Only runs on a disposable job VM, never the developer's shared checkout.
    if (environmentAttempted) await stage("cleanup-postgres", "docker", ["compose", "down", "--volumes"]);
    sample("final");
    if (report.stages.some((s) => s.name.startsWith("cleanup-") && s.code !== 0)) report.exitCode = 1;
    writeFileSync(join(reportDir, "result.json"), JSON.stringify(report, null, 2));
  }
  return report.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") throw new Error("Go diagnostic is restricted to a disposable GitHub-hosted job");
  process.exitCode = await diagnoseGo(process.argv[2], process.argv[3]);
}
