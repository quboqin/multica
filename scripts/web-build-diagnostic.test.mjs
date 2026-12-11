import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parse } from "yaml";
import { diagnose, runStage, validateTarget } from "./web-build-diagnostic.mjs";

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "web-diagnostic-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const candidate = join(root, "candidate"), reportDir = join(root, "report"), bin = join(root, "bin");
  mkdirSync(join(candidate, "apps/web"), { recursive: true });
  mkdirSync(bin); mkdirSync(reportDir);
  writeFileSync(join(candidate, "package.json"), JSON.stringify({ packageManager: "pnpm@10.28.2" }));
  writeFileSync(join(candidate, "apps/web/package.json"), JSON.stringify({ scripts: { build: "next build" } }));
  writeFileSync(join(candidate, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  writeFileSync(join(bin, "pnpm"), `#!${process.execPath}\nconsole.log(process.argv.includes('next') ? 'Next.js fixture' : process.argv.includes('tsc') ? 'Version fixture' : '10.28.2');\n`, { mode: 0o755 });
  const git = (...args) => execFileSync("git", args, { cwd: candidate, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init"); git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "fixture");
  const sha = git("rev-parse", "HEAD");
  return { candidate, reportDir, sha, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, DIAGNOSTIC_TARGET_SHA: sha, DIAGNOSTIC_WORKFLOW_SHA: "b".repeat(40), DIAGNOSTIC_WORKFLOW_REF: "fixture/ref" } };
}

test("diagnostic accepts only full SHA, never refs or injected commands", () => {
  for (const value of ["main", "a".repeat(39), "a".repeat(41), "$(id)", "a".repeat(40)+"\n"]) assert.throws(() => validateTarget(value));
  assert.equal(validateTarget("A".repeat(40)), "a".repeat(40));
});

test("diagnostic preserves failing build code, separate provenance, resource samples and frozen command", async (t) => {
  const f = fixture(t), calls = [];
  const code = await diagnose(f.candidate, f.reportDir, { env: f.env, run: async (command, args, options) => {
    calls.push({ command, args, options });
    return { code: options.name === "build" ? 7 : 0, signal: null, elapsedMs: 12 };
  }});
  assert.equal(code, 7);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args.slice(-2), ["install", "--frozen-lockfile"]);
  assert.deepEqual(calls[1].args.slice(-3), ["--filter", "@multica/web", "build"]);
  assert.ok(calls.every(({ args }) => args.includes("600s") && args.includes("--kill-after=10s")));
  const result = JSON.parse(readFileSync(join(f.reportDir, "result.json")));
  assert.equal(result.checkoutSHA, f.sha);
  assert.equal(result.workflowSHA, "b".repeat(40));
  assert.equal(result.exitCode, 7);
  assert.equal(result.stages[1].elapsedMs, 12);
  const observations = readFileSync(join(f.reportDir, "resources.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(observations[0].phase, "before");
  assert.equal(observations.at(-1).phase, "after");
  for (const observation of observations) assert.ok("memory.max" in observation.cgroup && observation.disk);
});

for (const failure of ["sha", "stale", "lockfile", "install"]) test(`diagnostic rejects ${failure} without reporting successful build`, async (t) => {
  const f = fixture(t), calls = [];
  if (failure === "sha") f.env.DIAGNOSTIC_TARGET_SHA = "a".repeat(40);
  if (failure === "stale") mkdirSync(join(f.candidate, "apps/web/.next"));
  const code = await diagnose(f.candidate, f.reportDir, { env: f.env, run: async (_command, _args, options) => {
    calls.push(options.name);
    if (failure === "lockfile") writeFileSync(join(f.candidate, "pnpm-lock.yaml"), "changed");
    return { code: failure === "install" ? 3 : 0, elapsedMs: 1 };
  }});
  assert.notEqual(code, 0);
  assert.ok(!calls.includes("build"));
  const result = JSON.parse(readFileSync(join(f.reportDir, "result.json")));
  assert.equal(result.exitCode, code);
});

test("real stage runner preserves stderr, nonzero exit and timeout", async (t) => {
  const f = fixture(t);
  const result = await runStage(process.execPath, ["-e", "console.error('fixture failure'); process.exit(9)"], { ...f, cwd: f.candidate, name: "failure" });
  assert.equal(result.code, 9);
  assert.match(readFileSync(join(f.reportDir, "failure.log"), "utf8"), /fixture failure/);
  const expired = await runStage("timeout", ["--kill-after=1s", "0.1s", process.execPath, "-e", "setInterval(()=>{},1000)"], { ...f, cwd: f.candidate, name: "timeout" });
  assert.equal(expired.code, 124);
});

test("production wiring isolates candidate diagnostics from normal event checkouts and required gates", () => {
  const workflow = parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
  const diagnostic = workflow.jobs["web-build-diagnostic"];
  const evaluate = (expr, event, sha, mode = "web") => Function("github", "inputs", "cancelled", `return (${expr.slice(3,-2)});`)({ event_name: event }, { target_sha: sha, diagnostic: mode }, () => false);
  for (const event of ["pull_request", "push", "schedule", "workflow_dispatch"]) {
    for (const sha of ["", "a".repeat(40)]) {
      const selected = event === "workflow_dispatch" && sha !== "";
      assert.equal(evaluate(diagnostic.if, event, sha), selected);
      for (const name of ["changes", "frontend", "backend", "ci-gate"]) assert.equal(evaluate(workflow.jobs[name].if, event, sha), !selected);
    }
  }
  assert.equal(diagnostic["runs-on"], "ubuntu-latest");
  assert.deepEqual(diagnostic.permissions, { contents: "read" });
  assert.equal(diagnostic.needs, undefined);
  assert.equal(diagnostic["continue-on-error"], undefined);
  const checkouts = diagnostic.steps.filter((s) => s.uses?.startsWith("actions/checkout@"));
  assert.equal(checkouts.length, 2);
  assert.equal(checkouts[0].with.ref, "${{ github.workflow_sha }}");
  assert.equal(checkouts[1].with.ref, "${{ inputs.target_sha }}");
  for (const checkout of checkouts) { assert.equal(checkout.with.repository, undefined); assert.equal(checkout.with["persist-credentials"], false); }
  for (const [name, job] of Object.entries(workflow.jobs)) if (!["web-build-diagnostic", "go-test-diagnostic", "native-desktop-diagnostic", "native-mobile-diagnostic", "document-stage-diagnostic"].includes(name)) {
    assert.ok(!JSON.stringify(job.needs ?? []).includes("web-build-diagnostic"));
    for (const step of job.steps ?? []) if (step.uses?.startsWith("actions/checkout@")) assert.ok(!JSON.stringify(step).includes("target_sha"));
  }
  assert.ok(!diagnostic.steps.some((s) => s.uses?.startsWith("actions/cache@") || s["continue-on-error"]));
  const artifact = diagnostic.steps.find((s) => s.uses?.startsWith("actions/upload-artifact@"));
  assert.equal(artifact.if, "${{ always() }}");
  assert.equal(artifact.with.path, "diagnostic-report/");
});
