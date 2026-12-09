import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { parse } from "yaml";
import { converterEvidence, diagnoseGo, redact, runDiagnosticStage, runTestCommands, testEnvironment, stageBudgetSeconds } from "./go-test-diagnostic.mjs";

test("diagnostic report preserves candidate provenance, a failed first command and actual second result", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "go-diagnostic-")), candidate = join(root, "candidate"), reportDir = join(root, "report");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(candidate, "scripts"), { recursive: true });
  mkdirSync(join(candidate, "server"));
  for (const file of ["Makefile", "scripts/test-go.sh", "scripts/go-test-with-agent-cli-guard.sh", "server/go.mod", "server/go.sum", "pnpm-lock.yaml", "docker-compose.selfhost.yml"]) writeFileSync(join(candidate, file), "fixture\n");
  const git = (...args) => execFileSync("git", args, { cwd: candidate, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init"); git("add", "."); git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "fixture");
  const target = git("rev-parse", "HEAD"), workflow = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const calls = [];
  const code = await diagnoseGo(candidate, reportDir, { env: { ...process.env, DIAGNOSTIC_TARGET_SHA: target, DIAGNOSTIC_WORKFLOW_SHA: workflow }, connect: async () => ({ evidence: { fixture: true }, close: async () => calls.push("relay-close") }), run: async (_command, _args, options) => {
    calls.push(options.name);
    assert.equal(_command, "timeout");
    assert.equal(_args[1], options.name === "complete" ? "1800s" : "1200s");
    assert.equal(options.budgetSeconds, stageBudgetSeconds(options.name));
    if (options.name === "environment-file") writeFileSync(join(candidate, ".env.worktree"), "POSTGRES_DB=fixture\n");
    if (options.name === "complete") writeFileSync(options.env.DOCUMENT_EXPORT_TEST_PDF, "%PDF-" + "x".repeat(1000));
    return { code: options.name === "agent" ? 19 : 0, elapsedMs: 1 };
  } });
  assert.equal(code, 19);
  const report = JSON.parse(readFileSync(join(reportDir, "result.json")));
  assert.equal(report.target, target); assert.equal(report.checkoutSHA, target);
  assert.equal(report.workflowSHA, workflow); assert.notEqual(target, workflow);
  assert.ok(calls.indexOf("agent") < calls.indexOf("complete"));
  assert.equal(report.stages.find((s) => s.name === "complete").code, 0);
  assert.equal(report.converter.executed, true);
  assert.ok(calls.indexOf("converter-state") < calls.indexOf("cleanup-private-services"));
  assert.ok(calls.indexOf("converter-logs") < calls.indexOf("relay-close"));
  assert.doesNotMatch(JSON.stringify(report), /DATABASE_URL|POSTGRES_PASSWORD/);
  rmSync(join(candidate, ".env.worktree"));
  const failureCalls = [];
  const failureDir = join(root, "health-failure");
  const failureCode = await diagnoseGo(candidate, failureDir, {
    env: { ...process.env, DIAGNOSTIC_TARGET_SHA: target, DIAGNOSTIC_WORKFLOW_SHA: workflow },
    connect: async () => ({ evidence: { fixture: true }, close: async () => failureCalls.push("relay-close") }),
    run: async (_command, _args, options) => {
      failureCalls.push(options.name);
      if (options.name === "environment-file") writeFileSync(join(candidate, ".env.worktree"), "POSTGRES_DB=fixture\n");
      return { code: options.name === "converter-health" ? 7 : options.name === "converter-state" ? 1 : 0 };
    },
  });
  assert.equal(failureCode, 1);
  const failure = JSON.parse(readFileSync(join(failureDir, "result.json")));
  assert.equal(failure.error, "converter-health failed (7)");
  assert.ok(!failureCalls.includes("agent") && !failureCalls.includes("complete") && !failureCalls.includes("environment-register"));
  assert.ok(failureCalls.indexOf("converter-logs") < failureCalls.indexOf("cleanup-private-services"));
  assert.ok(failureCalls.indexOf("relay-close") < failureCalls.indexOf("cleanup-private-services"));

});

test("both literal commands run in order even after agent failure; neither borrows cached results", async () => {
  const calls = [];
  const results = await runTestCommands(async (name, command, args) => {
    calls.push({ name, command, args });
    return { code: name === "agent" ? 17 : 0 };
  });
  assert.deepEqual(calls, [
    { name: "agent-test-cache", command: "go", args: ["clean", "-testcache"] },
    { name: "agent", command: "make", args: ["env-exec", "ARGS=-- bash scripts/test-go.sh --race --only agent"] },
    { name: "complete-test-cache", command: "go", args: ["clean", "-testcache"] },
    { name: "complete", command: "make", args: ["test"] },
  ]);
  assert.deepEqual(results.map((r) => r.code), [17, 0]);
  assert.deepEqual(testEnvironment, { GOFLAGS: "-p=1", GOMAXPROCS: "2", GOMEMLIMIT: "2GiB" });
});

test("missing or invalid converter bytes cannot count as execution evidence", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "converter-proof-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "proof.pdf");
  assert.equal(converterEvidence(file).executed, false);
  writeFileSync(file, "not a PDF".repeat(200));
  assert.equal(converterEvidence(file).executed, false);
  writeFileSync(file, "%PDF-" + "x".repeat(1000));
  assert.equal(converterEvidence(file).executed, true);
  assert.match(converterEvidence(file).sha256, /^[a-f0-9]{64}$/);
});

test("stage preserves exit status and timings, redacting credentials across output chunks", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "go-stage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = await runDiagnosticStage(process.execPath, ["-e", 'process.stdout.write("postgres://user:"); setTimeout(()=>{console.log("secret@localhost/db");console.error("mat_fixture_secret");process.exit(7)},20)'], { cwd: dir, reportDir: dir, name: "failed", env: process.env });
  assert.equal(result.code, 7);
  assert.ok(result.elapsedMs > 0 && result.startedAt && result.endedAt);
  assert.doesNotMatch(readFileSync(join(dir, "failed.log"), "utf8"), /secret|user:/);
  assert.equal(redact("redis at localhost; no credentials"), "redis at localhost; no credentials");
});

test("probe only creates and reaps its own process group and records observed capability", () => {
  if (process.platform !== "linux") return;
  const observation = JSON.parse(execFileSync("python3", [".github/scripts/go-environment-diagnostics.py"], { encoding: "utf8" }));
  assert.equal(observation.childReaped, true);
  assert.ok(observation.pidNamespace && observation.security.length > 0);
  if (!observation.unavailable) {
    assert.deepEqual(observation.probes.map((p) => [p.flags, p.signal]), [[0, 0], [4, 0]]);
    assert.equal(observation.compatible, observation.probes.every((p) => p.return === 0));
  }
});

test("manual Go mode isolates source and candidate without changing normal gates or Web mode", () => {
  const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8"));
  const go = workflow.jobs["go-test-diagnostic"];
  const evaluate = (expression, event, sha, mode) => Function("github", "inputs", "cancelled", `return (${expression.slice(3,-2)});`)({ event_name: event }, { target_sha: sha, diagnostic: mode }, () => false);
  for (const event of ["pull_request", "push", "schedule", "workflow_dispatch"]) for (const sha of ["", "a".repeat(40)]) for (const mode of ["web", "go", "native-desktop", "native-mobile"]) {
    const selected = event === "workflow_dispatch" && sha !== "";
    assert.equal(evaluate(go.if, event, sha, mode), selected && mode === "go");
    assert.equal(evaluate(workflow.jobs["native-mobile-diagnostic"].if, event, sha, mode), selected && mode === "native-mobile");
    assert.equal(evaluate(workflow.jobs["native-desktop-diagnostic"].if, event, sha, mode), selected && mode === "native-desktop");
    assert.equal(evaluate(workflow.jobs["web-build-diagnostic"].if, event, sha, mode), selected && mode === "web");
    for (const name of ["changes", "frontend", "backend", "ci-gate"]) assert.equal(evaluate(workflow.jobs[name].if, event, sha, mode), !selected);
  }
  assert.equal(go["runs-on"], "ubuntu-latest");
  assert.equal(go["timeout-minutes"], 60);
  assert.equal(go.services, undefined); // PG is owned by the candidate's default preflight.
  assert.deepEqual(go.permissions, { contents: "read" });
  assert.equal(go.needs, undefined);
  assert.equal(go["continue-on-error"], undefined);
  const checkouts = go.steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
  assert.deepEqual(checkouts.map((s) => s.with.ref), ["${{ github.workflow_sha }}", "${{ inputs.target_sha }}"]);
  for (const step of checkouts) assert.equal(step.with["persist-credentials"], false);
  for (const step of go.steps) assert.equal(step["continue-on-error"], undefined);
  assert.equal(go.steps.find((s) => s.uses?.startsWith("actions/upload-artifact@")).if, "${{ always() }}");
  const override = parse(readFileSync(".github/go-diagnostic.override.yml", "utf8"));
  for (const service of Object.values(override.services)) for (const port of service.ports ?? []) assert.match(port, /^127\.0\.0\.1:/);
  assert.deepEqual(Object.keys(override.services["office-preview"]).sort(), ["restart"]);
  const scripts = workflow.jobs["script-checks"].steps;
  const install = scripts.findIndex((s) => s.run === "pnpm install --frozen-lockfile");
  assert.ok(install >= 0 && install < scripts.findIndex((s) => s.run === "pnpm test:scripts"));
});


test("only complete receives the bounded extended budget", () => {
  assert.equal(stageBudgetSeconds("complete"), 1800);
  for (const name of ["agent", "complete-test-cache", "environment-file", "converter-health", "cleanup-postgres"]) assert.equal(stageBudgetSeconds(name), 1200);
});

test("timeout saves an owned process snapshot before termination and stops all samplers", async (t) => {
  if (process.platform !== "linux") return;
  const dir = mkdtempSync(join(tmpdir(), "go-timeout-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const result = await runDiagnosticStage("timeout", ["--kill-after=1s", "1s", process.execPath, "-e", 'require("node:child_process").spawn("sleep", ["30"]);console.log("stage alive");console.error("error stream");setInterval(()=>{},100)'], {
    cwd: dir, reportDir: dir, name: "timed", env: process.env, budgetSeconds: 1, sampleIntervalMs: 50,
  });
  assert.equal(result.code, 124);
  const file = join(dir, "timed-processes.jsonl"), contents = readFileSync(file, "utf8");
  const samples = contents.trim().split("\n").map(JSON.parse);
  const before = samples.find(s => s.phase === "before-timeout");
  assert.ok(before && before.processes.length >= 2);
  assert.ok(Date.parse(before.at) < Date.parse(result.endedAt));
  assert.equal(samples.at(-1).phase, "finished");
  assert.ok(samples.some(s => s.processes.some(p => p.cpuDeltaSeconds !== null)));
  const log = readFileSync(join(dir, "timed.log"), "utf8");
  assert.match(log, /\d{4}-.*Z \[stdout\] stage alive/);
  assert.match(log, /\d{4}-.*Z \[stderr\] error stream/);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(readFileSync(file, "utf8"), contents);
  for (const p of before.processes) {
    try {
      const raw = readFileSync(`/proc/${p.pid}/stat`, "utf8");
      const fields = raw.slice(raw.lastIndexOf(")") + 2).split(" ");
      assert.ok(fields[0] === "Z" || Number(fields[19]) !== p.startTicks, `stage descendant ${p.pid} survived timeout`);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
});
