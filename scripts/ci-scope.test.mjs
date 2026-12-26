import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, matchesGlob, posix, sep } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { checkGate, decideScopes, filters, matchesReleaseException, releaseException, scheduleException } from "./ci-scope.mjs";

// The filters use only literal paths, * and **; Node's matcher exercises those
// against realistic changes, including files removed or renamed by a PR.
function filterFiles(files) {
  return Object.fromEntries(Object.entries(filters).map(([scope, patterns]) => [
    scope, String(files.some((file) => patterns.some((pattern) => matchesGlob(file, pattern)))),
  ]));
}

for (const [name, files, selected] of [
  ["PlantUML grammar model", ["docker/plantuml-model/grammar/GrammarExpression.java"], ["quality", "scripts"]],
  ...["regex-1000", "regex-1001", "ebnf-1000", "ebnf-1001"].map((name) => [
    `shared PlantUML grammar ${name}`, [`docker/plantuml-model/testdata/${name}.puml`], ["backend", "quality", "scripts"],
  ]),
  ["private renderer", ["docker/PlantUMLRenderer.java"], ["quality", "scripts"]],
  ["PlantUML batch worker", ["docker/PlantUMLBatch.java"], ["quality", "scripts"]],
  ["batch Java codec", ["docker/DiagramBatch.java"], ["quality", "scripts"]],
  ["batch cross-language vector", ["server/internal/diagramanalysis/testdata/batch-v1.json"], ["backend", "runtime", "scripts"]],
  ["batch Node codec", ["packages/views/scripts/diagram-batch-protocol.mjs"], ["frontend", "quality", "scripts"]],
  ["batch Mermaid worker", ["packages/views/scripts/mermaid-batch-worker.mjs"], ["frontend", "quality", "scripts"]],
  ["batch Mermaid reset", ["packages/views/scripts/patch-mermaid-reset.mjs"], ["frontend", "quality", "scripts"]],
  ["batch model matrix", ["scripts/mermaid-batch.test.mjs"], ["quality", "scripts"]],
  ["batch wire regression", ["scripts/diagram-batch-protocol.test.mjs"], ["quality", "scripts"]],
  ...["math-diagrams", "container-math-diagrams", "prefix-math-diagrams", "ordered-math-diagrams", "ordered-scope-diagrams", "ordered-tab-diagrams", "typed-list-diagrams", "inline-code-diagrams"].map((name) => [
    `shared document corpus ${name}`, [`packages/core/documents/testdata/${name}.json`], ["frontend", "backend", "quality"],
  ]),
  ["readme only", ["README.md"], []],
  ["stable release promotion", [".github/workflows/promote-release.yml"], ["scripts"]],
  ["release orchestration", [".github/workflows/release.yml"], ["scripts"]],
  ["release creation", [".goreleaser.yml"], ["scripts"]],
  ["docs only", ["apps/docs/content/docs/guide.mdx"], ["quality", "docs"]],
  ["docs test", ["apps/docs/lib/unrendered-bold.test.ts"], ["quality", "docs"]],
  ["web changelog", ["apps/web/features/landing/i18n/en.ts"], ["frontend", "quality"]],
  ["mobile UI", ["apps/mobile/app/index.tsx"], ["quality"]],
  ["migration only", ["server/migrations/999_example.up.sql"], ["backend", "sqlc"]],
  ["agent process code", ["server/pkg/agent/cursor_background.go"], ["backend", "runtime"]],
  ["daemon dependency", ["server/internal/skill/service.go"], ["backend", "runtime"]],
  ["process-group control", ["server/internal/daemon/processtree/controller_unix.go"], ["backend", "runtime", "processtree"]],
  ["process-group caller", ["server/internal/daemon/gc.go"], ["backend", "runtime"]],
  ["native test compilation dependency", ["server/pkg/db/generated/issues.sql.go"], ["backend", "sqlc", "runtime"]],
  ["Go dependencies", ["server/go.mod", "server/go.sum"], ["backend", "runtime"]],
  ["Helm only", ["deploy/helm/multica/templates/deployment.yaml"], ["scripts"]],
  ["container entrypoint", ["docker/entrypoint.sh"], ["scripts"]],
  ["selfhost config", [".env.example"], ["backend", "scripts", "installer"]],
  ["selfhost compose", ["docker-compose.selfhost.yml"], ["backend", "scripts", "installer"]],
  ["local environment config", [".multica/environments.toml"], ["backend", "scripts"]],
  ["plugin example", ["examples/plugins/hello-panel/multica.plugin.json"], ["backend"]],
  ["shell installer", ["scripts/install.sh"], ["scripts", "installer"]],
  ["PowerShell installer", ["scripts/install.ps1.test.ps1"], ["installer"]],
  ["cleanup script", ["scripts/drop-database.sh"], ["scripts"]],
  ["check script regression tests", ["scripts/check.test.sh"], ["scripts"]],
  ["performance harness", ["scripts/perf-compare.test.sh"], ["scripts"]],
  ["attachment preview source", ["server/internal/handler/attachment_text_preview.json"], ["backend", "runtime", "scripts"]],
  ["attachment preview output", ["packages/views/editor/utils/text-preview-whitelist.generated.ts"], ["frontend", "quality", "scripts"]],
  ["reserved slug source", ["server/internal/handler/reserved_slugs.json"], ["backend", "runtime", "scripts"]],
  ["reserved slug output", ["packages/core/paths/reserved-slugs.ts"], ["frontend", "quality", "scripts"]],
  ["integration key gates", ["server/cmd/server/router.go"], ["backend", "runtime", "scripts"]],
  ["brand source", ["packages/ui/lib/multica-brand.ts"], ["frontend", "quality"]],
  ["CLI brand copy", ["server/cmd/multica/cmd_auth.go"], ["backend", "runtime", "quality"]],
  ["mobile brand copy", ["apps/mobile/components/brand/multica-logo.tsx"], ["quality"]],
  ["README logo", ["docs/assets/logo-dark.svg"], ["quality"]],
  ["brand generator", ["scripts/brand/sync.mjs"], ["quality"]],
  ["PR evidence uploader", ["scripts/pr-shots"], ["quality"]],
  ["cross-module runtime contract", ["packages/core/runtimes/cli-version.ts"], ["frontend", "backend", "runtime", "quality"]],
  ["inbox type contract", ["packages/core/types/inbox.ts"], ["frontend", "backend", "quality"]],
  ["shared quick action body contract", ["server/internal/handler/testdata/quick_action_bodies.json"], ["frontend", "backend", "runtime"]],
  ["lockfile", ["pnpm-lock.yaml"], ["frontend", "quality", "docs"]],
  ["workspace catalog", ["pnpm-workspace.yaml"], ["frontend", "quality", "docs"]],
  ["workspace package patch", ["patches/example.patch"], ["frontend", "quality", "docs"]],
  ["mobile package patch", ["apps/mobile/patches/example.patch"], ["quality"]],
  ["radius policy", ["scripts/check-ui-radius-tokens.mjs"], ["quality"]],
  ["shared quality action", [".github/actions/frontend-quality/action.yml"], ["frontend", "quality"]],
  ["new bitmap", ["apps/web/public/hero.png"], ["frontend", "quality", "images"]],
  ["mixed docs and migration", ["apps/docs/content/guide.mdx", "server/migrations/999_example.up.sql"], ["quality", "docs", "backend", "sqlc"]],
  ["CI configuration", [".github/ci-paths.json"], Object.keys(filters)],
]) {
  test(`PR and qqb_main select only affected scopes: ${name}`, () => {
    for (const event of ["pull_request", "push"]) {
      const outputs = decideScopes(event, filterFiles(files));
      assert.equal(outputs.full, "false");
      assert.deepEqual(Object.keys(filters).filter((scope) => outputs[scope] === "true").sort(),
        [...selected].sort());
      assert.equal(outputs.quality_only, String(selected.includes("quality") && !selected.includes("frontend")));
    }
  });
}

test("scheduled and manual runs select every scope without a path-filter result", () => {
  for (const event of ["schedule", "workflow_dispatch"]) {
    const { quality_only, image_check, installer_os: _installerOs, macos_processtree: _macosProcesstree, ...scopes } = decideScopes(event, {});
    assert.ok(Object.values(scopes).every((value) => value === "true"));
    assert.equal(image_check, "false", "image_check is PR-only");
    assert.equal(quality_only, "false", "the full frontend build owns quality checks");
  }
});

test("missing, malformed and unsupported filter results fail closed", () => {
  for (const value of [undefined, "", "unknown", true]) {
    assert.throws(() => decideScopes("push", { ...filterFiles([]), backend: value }), /backend/);
  }
  assert.throws(() => decideScopes("unknown", filterFiles([])), /Unsupported/);
});

// Read the production wiring without installing workspace dependencies in the
// lightweight changes job. These fields deliberately use single-line syntax;
// unsupported formatting fails the assertions instead of being silently ignored.
const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const jobSource = workflow.slice(workflow.indexOf("\njobs:\n") + "\njobs:\n".length);
const headings = [...jobSource.matchAll(/^ {2}([\w-]+):$/gm)];
const jobs = Object.fromEntries(headings.map((match, index) => [
  match[1], jobSource.slice(match.index, headings[index + 1]?.index),
]));
function field(source, pattern) {
  const match = source.match(pattern);
  assert.ok(match, `Missing production field: ${pattern}`);
  return match[1];
}
function productionMapping(gate) {
  return JSON.parse(field(jobs[gate], /^ {10}JOB_SCOPES: '(.+)'$/m));
}
function productionNeeds(gate, outputs) {
  const dependencies = field(jobs[gate], /^ {4}needs: \[(.+)\]$/m).split(", ");
  return Object.fromEntries(dependencies.map((job) => {
    if (job === "changes") return [job, { result: "success", outputs }];
    const scope = field(jobs[job], /^ {4}if: \$\{\{ needs\.changes\.outputs\.(\w+) == 'true' \}\}$/m);
    return [job, { result: outputs[scope] === "true" ? "success" : "skipped" }];
  }));
}

test("independent Mac cutover preserves all other hosted gates and installer coverage", () => {
  assert.equal(jobs["macos-processtree"], undefined);
  assert.deepEqual(Object.keys(productionMapping("backend")).sort(), [
    "backend-tests", "backend-agent-tests", "backend-darwin-vet", "sqlc-check", "go-vulnerability-scan",
    "macos-runtime", "windows-execenv", "script-checks", "installer",
  ].sort());
  assert.deepEqual(Object.keys(productionMapping("ci-gate")).sort(), [
    "frontend-build", "frontend-test", "frontend-views-test", "frontend-quality", "backend-tests", "backend-agent-tests",
    "sqlc-check", "go-vulnerability-scan", "macos-runtime", "windows-execenv", "script-checks", "installer", "image-budget",
  ].sort());
  assert.match(jobs.installer, /os: \[ubuntu-latest, windows-latest\]/);
  assert.match(jobs.installer, /fail-fast: false/);
  assert.match(jobs.installer, /shell: powershell/);
  assert.match(jobs.installer, /shell: pwsh/);
  assert.match(jobs["macos-runtime"], /outputs\.full == 'true'/);
  for (const job of ["backend", "ci-gate", "installer", "macos-runtime"]) {
    assert.doesNotMatch(jobs[job], /continue-on-error/);
  }
});

for (const gate of ["frontend", "backend", "ci-gate"]) {
  test(`production ${gate} gate matches every dependency, condition and scope output`, () => {
    const mapping = productionMapping(gate);
    assert.match(jobs[gate], /^ {4}if: \$\{\{ !cancelled\(\) && \(github.event_name != 'workflow_dispatch' \|\| inputs.target_sha == ''\) \}\}$/m);
    assert.match(jobs[gate], /^ {10}NEEDS_JSON: \$\{\{ toJSON\(needs\) \}\}$/m);
    assert.match(jobs[gate], /^ {8}run: node scripts\/ci-scope\.mjs gate$/m);
    for (const scope of Object.values(mapping)) {
      assert.ok(jobs.changes.includes(`      ${scope}: \${{ steps.decide.outputs.${scope} }}`));
    }
    const scopes = Object.keys(filters);
    // Exercise mixed scopes too: installers and quality may run without the
    // corresponding product backend/frontend suite being selected.
    for (let mask = 0; mask < 2 ** scopes.length; mask++) {
      const filtered = Object.fromEntries(scopes.map((scope, bit) => [scope, String(Boolean(mask & (1 << bit)))]));
      const outputs = decideScopes("pull_request", filtered);
      checkGate(productionNeeds(gate, outputs), mapping);
    }
    for (const event of ["schedule", "workflow_dispatch"]) {
      checkGate(productionNeeds(gate, decideScopes(event, {})), mapping);
    }
  });

  test(`production ${gate} gate rejects unsuccessful or missing selected jobs`, () => {
    const mapping = productionMapping(gate);
    for (const job of Object.keys(mapping)) {
      // A docs-only run selects the standalone quality runner; a full run
      // selects every other dependency, including the installer matrix.
      const outputs = job === "image-budget"
        ? decideScopes("pull_request", filterFiles(["hero.png"]))
        : job === "frontend-quality"
        ? decideScopes("pull_request", filterFiles(["apps/docs/content/guide.mdx"]))
        : decideScopes("workflow_dispatch", {});
      for (const result of ["failure", "cancelled", "skipped", undefined]) {
        const input = productionNeeds(gate, outputs);
        assert.equal(input[job].result, "success");
        input[job].result = result;
        assert.throws(() => checkGate(input, mapping), new RegExp(job));
      }
      const missing = productionNeeds(gate, outputs);
      delete missing[job];
      assert.throws(() => checkGate(missing, mapping), new RegExp(job));
    }
  });

  test(`production ${gate} gate rejects invalid filtering and unchecked dependencies`, () => {
    const mapping = productionMapping(gate);
    const unselected = () => productionNeeds(gate, decideScopes("pull_request", filterFiles([])));
    for (const result of ["failure", "cancelled", "skipped", undefined]) {
      const input = unselected();
      input.changes.result = result;
      assert.throws(() => checkGate(input, mapping), /Path filtering/);
    }
    for (const [job, scope] of Object.entries(mapping)) {
      const failed = unselected();
      failed[job].result = "failure";
      assert.throws(() => checkGate(failed, mapping), new RegExp(job));
      for (const value of [undefined, "", "unknown"]) {
        const invalid = unselected();
        invalid.changes.outputs[scope] = value;
        assert.throws(() => checkGate(invalid, mapping), /scope/);
      }
    }
    const extra = unselected();
    extra.extra = { result: "failure" };
    assert.throws(() => checkGate(extra, mapping), /Unchecked dependency/);
  });
}

// The gates trust job results, and continue-on-error reports a failed step as
// a success, so a gate cannot see a failure behind it.
test("no gated job or shared quality step continues past a failure", () => {
  const action = readFileSync(new URL("../.github/actions/frontend-quality/action.yml", import.meta.url), "utf8");
  assert.doesNotMatch(workflow, /continue-on-error:/);
  assert.doesNotMatch(action, /continue-on-error:/);
});

// A push only checks the paths it changed, so a main run that is cancelled or
// left pending behind a newer push skips its commit for good.
test("path-filtered workflows never cancel or supersede a main run", () => {
  for (const name of ["ci.yml", "mobile-verify.yml"]) {
    const source = readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
    const block = field(source, /^concurrency:\n((?: {2}.+\n)+)/m);
    assert.match(block, /^ {2}group: .*\$\{\{ github\.event\.pull_request\.number \|\| github\.run_id \}\}$/m, name);
    assert.match(block, /^ {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m, name);
  }
});

test("quality checks have exactly one runner", () => {
  const invocation = "uses: ./.github/actions/frontend-quality";
  const owners = Object.entries(jobs).filter(([, source]) => source.includes(invocation)).map(([job]) => job);
  assert.deepEqual(owners.sort(), ["frontend-build", "frontend-quality"]);
  assert.equal(productionMapping("frontend")["frontend-quality"], "quality_only");
  for (const frontend of ["true", "false"]) {
    for (const quality of ["true", "false"]) {
      const outputs = decideScopes("pull_request", { ...filterFiles([]), frontend, quality });
      const results = productionNeeds("frontend", outputs);
      const runners = owners.filter((job) => results[job].result === "success");
      assert.equal(runners.length, frontend === "true" || quality === "true" ? 1 : 0);
    }
  }
});

test("docs run their test suite on one runner and are never built", () => {
  const owners = Object.entries(jobs).filter(([, source]) => source.includes("--filter @multica/docs test")).map(([job]) => job);
  assert.deepEqual(owners, ["docs-test"]);
  assert.equal(productionMapping("frontend")["docs-test"], "docs");
  for (const [job, source] of Object.entries(jobs)) {
    for (const [run] of source.matchAll(/turbo build[^\n]*/g)) {
      assert.match(run, /--filter='!@multica\/docs'/, `${job} builds docs`);
    }
  }
});

test("the CLI writes real Actions outputs and exits nonzero on a failed gate", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ci-scope-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "output");
  const script = fileURLToPath(new URL("./ci-scope.mjs", import.meta.url));
  const sha = "a".repeat(40);
  const localEvent = join(dir, "ordinary-push.json");
  const hostEvent = join(dir, "host-push.json");
  const offline = join(dir, "offline.mjs");
  writeFileSync(hostEvent, JSON.stringify({ ref: "refs/heads/qqb_main", before: releaseException.base,
    after: sha, forced: false, created: false, deleted: false }));
  writeFileSync(localEvent, JSON.stringify({ ref: "refs/heads/qqb_main", before: "b".repeat(40),
    after: sha, forced: false, created: false, deleted: false }));
  writeFileSync(offline, 'globalThis.fetch = async () => { throw new Error("CLI test attempted network"); };\n');
  const squashHost = { ...process.env, GITHUB_EVENT_PATH: hostEvent,
    GITHUB_REPOSITORY: releaseException.repository, GITHUB_SHA: sha, GH_TOKEN: "",
    NODE_OPTIONS: `--import=${JSON.stringify(pathToFileURL(offline).href)}` };
  const localEnv = (inherited) => ({ ...inherited, GITHUB_EVENT_PATH: localEvent,
    GITHUB_REPOSITORY: "local/fixture", GITHUB_SHA: sha, GITHUB_OUTPUT: output });
  for (const inherited of [process.env, squashHost]) {
    rmSync(output, { force: true });
    const run = spawnSync(process.execPath, [script, "decide"], {
      env: { ...localEnv(inherited), EVENT_NAME: "push", FILTER_RESULTS: JSON.stringify(filterFiles(["README.md"])) },
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(readFileSync(output, "utf8"), /^backend=false$/m);
  }
  const failed = productionNeeds("backend", decideScopes("workflow_dispatch", {}));
  failed["backend-tests"].result = "failure";
  const gate = spawnSync(process.execPath, [script, "gate"], {
    env: { ...localEnv(squashHost), NEEDS_JSON: JSON.stringify(failed), JOB_SCOPES: JSON.stringify(productionMapping("backend")) },
    encoding: "utf8",
  });
  assert.equal(gate.status, 1);
  assert.match(gate.stderr, /backend-tests/);
});

for (const binding of [releaseException, scheduleException]) test(`PR #${binding.pr} exception verifies the merge tree and limits push scope`, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ci-release-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "repo");
  mkdirSync(root);
  const env = { ...process.env, GIT_AUTHOR_NAME: "CI fixture", GIT_AUTHOR_EMAIL: "ci@example.invalid",
    GIT_COMMITTER_NAME: "CI fixture", GIT_COMMITTER_EMAIL: "ci@example.invalid" };
  const rawGit = (...args) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  rawGit("init", "--quiet");
  const commit = (parents, files, message) => {
    for (const [file, body] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), body);
    }
    rawGit("add", ".");
    return rawGit("commit-tree", rawGit("write-tree"), ...parents.flatMap((parent) => ["-p", parent]), "-m", message);
  };
  const base = commit([], { "README.md": "base" }, "base");
  const candidate = commit([base], { "product.txt": "accepted product" }, "product");
  // Historical data and its expected digest must not follow the working tree.
  const expectedFingerprint = "d8a4b89c19bee0c3ab7693dc93ea5e5befaa587f094264aa337b847dab3fb44d";
  const reviewedFiles = {
    ".github/workflows/ci.yml": "name: Historical CI fixture\n",
    "scripts/ci-scope.mjs": `export const releaseException = {\n  fingerprint: "${expectedFingerprint}",\n};\n`,
    "scripts/ci-scope.test.mjs": "// Historical CI tests fixture\n",
    ".github/RELEASING.md": "Historical release notes fixture.\n",
  };
  const head = commit([candidate], reviewedFiles, "CI");
  const tree = rawGit("rev-parse", `${head}^{tree}`);
  const merge = rawGit("commit-tree", tree, "-p", base, "-p", head, "-m", "PR test merge");
  const squash = rawGit("commit-tree", tree, "-p", base, "-m", "squash");
  const later = rawGit("commit-tree", tree, "-p", squash, "-m", "ordinary later push");
  const docsLater = commit([squash], {
    ".github/RELEASING.md": reviewedFiles[".github/RELEASING.md"] + "Next release.\n",
  }, "ordinary release notes follow-up");
  const extra = rawGit("commit-tree", tree, "-p", head, "-m", "extra PR commit");
  const swapped = commit([candidate], { ...reviewedFiles, ".github/workflows/ci.yml": "unreviewed CI increment" }, "swapped CI");
  const swappedTree = rawGit("rev-parse", `${swapped}^{tree}`);
  const swappedMerge = rawGit("commit-tree", swappedTree, "-p", base, "-p", swapped, "-m", "swapped PR merge");
  const swappedSquash = rawGit("commit-tree", swappedTree, "-p", base, "-m", "swapped squash");
  const changedProduct = commit([candidate], { ...reviewedFiles, "product.txt": "changed product" }, "out of scope");
  // Only translate the two pinned object IDs; graph and tree operations use
  // real git, including the ancestry loss intrinsic to a squash.
  const runGit = (...args) => {
    if (args[0] === "fetch") {
      assert.deepEqual(args, ["fetch", "--no-tags", "origin", head]);
      return "";
    }
    const translated = args.map((arg) => arg.replaceAll(binding.base, base).replaceAll(binding.candidate, candidate));
    const output = execFileSync("git", translated, { cwd: root, env, encoding: "utf8" });
    // Blob contents must remain byte-for-byte intact for fingerprinting.
    return args[0] === "show" && args[1].includes(":") ? output
      : output.replaceAll(base, binding.base).replaceAll(candidate, binding.candidate);
  };
  // Bind only a temporary copy of the current implementation to test data;
  // production keeps its reviewed digest and exposes no override parameter.
  const modulePath = join(dir, "implementation/scripts/ci-scope.mjs");
  mkdirSync(dirname(modulePath), { recursive: true });
  mkdirSync(join(dir, "implementation/.github"));
  const source = readFileSync(new URL("./ci-scope.mjs", import.meta.url), "utf8");
  assert.equal(source.split(binding.fingerprint).length, 2);
  writeFileSync(modulePath, source.replace(binding.fingerprint, expectedFingerprint));
  writeFileSync(join(dir, "implementation/.github/ci-paths.json"), JSON.stringify(filters));
  const { matchesReleaseException: matchesHistorical } = await import(pathToFileURL(modulePath).href);
  const pr = { number: binding.pr, head: { sha: head, repo: { full_name: binding.repository } },
    base: { sha: binding.base, ref: "qqb_main", repo: { full_name: binding.repository } },
    merged: true, merge_commit_sha: squash };
  const context = { eventName: "pull_request", repository: binding.repository, sha: merge,
    event: { number: binding.pr, pull_request: pr } };
  const push = { ...context, eventName: "push", sha: squash,
    event: { ref: "refs/heads/qqb_main", before: binding.base, after: squash,
      forced: false, created: false, deleted: false } };
  const dependencies = { runGit, readPR: async () => pr };
  assert.equal(await matchesHistorical(context, dependencies), true);
  if (binding === releaseException) assert.equal(await matchesHistorical(push, dependencies), true);
  await t.test("same parent and paths with different CI bytes cannot inherit acceptance", async () => {
    const swappedPR = { ...pr, head: { ...pr.head, sha: swapped }, merge_commit_sha: swappedSquash };
    const deps = { readPR: async () => swappedPR,
      runGit: (...args) => args[0] === "fetch" ? "" : runGit(...args) };
    assert.equal(await matchesHistorical({ ...context, sha: swappedMerge,
      event: { number: binding.pr, pull_request: swappedPR } }, deps), false);
    assert.equal(await matchesHistorical({ ...push, sha: swappedSquash,
      event: { ...push.event, after: swappedSquash } }, deps), false);
  });
  await t.test("ordinary later commits and manual/scheduled runs restore all checks without API access", async () => {
    const noAPI = { runGit, readPR: () => { throw new Error("unexpected API call"); } };
    assert.equal(rawGit("diff", "--name-only", squash, docsLater), ".github/RELEASING.md");
    assert.equal(await matchesHistorical(context, dependencies), true);
    const accepted = await matchesReleaseException({ ...push, sha: docsLater,
      event: { ...push.event, before: squash, after: docsLater } }, noAPI);
    assert.equal(accepted, false);
    const filtered = filterFiles([".github/RELEASING.md"]);
    const outputs = decideScopes("push", filtered, accepted);
    assert.equal(outputs.macos_processtree, filtered.processtree);
    assert.equal(outputs.installer, filtered.installer);
    assert.deepEqual(JSON.parse(outputs.installer_os), ["ubuntu-latest", "macos-latest", "windows-latest"]);
    for (const input of [
      { ...push, sha: later, event: { ...push.event, before: squash, after: later } },
      ...["workflow_dispatch", "schedule"].map((eventName) => ({ ...context, eventName })),
      { ...context, event: { ...context.event, number: 42 } },
      { ...context, repository: "other/repository" },
    ]) assert.equal(await matchesHistorical(input, noAPI), false);
  });
  await t.test("a PR must retain the fixed product, base, single CI commit and normal merge ref", async () => {
    for (const input of [
      { ...context, sha: head },
      ...[
        { ...pr, head: { ...pr.head, sha: extra } },
        { ...pr, head: { ...pr.head, sha: changedProduct } },
        { ...pr, base: { ...pr.base, sha: squash } },
        { ...pr, head: { ...pr.head, repo: { full_name: "other/repository" } } },
      ].map((pull_request) => ({ ...context, event: { number: binding.pr, pull_request } })),
    ]) assert.equal(await matchesHistorical(input, dependencies), false);
  });
  if (binding === scheduleException) {
    await t.test("the schedule change runs both Mac checks on its own squash push", async () => {
      const accepted = await matchesHistorical(push, { runGit, readPR: () => { throw new Error("unexpected API call"); } });
      assert.equal(accepted, false);
      const scopes = decideScopes("push", filterFiles([".github/workflows/ci.yml"]), accepted);
      assert.equal(scopes.macos_processtree, "true");
      assert.ok(JSON.parse(scopes.installer_os).includes("macos-latest"));
    });
    return;
  }
  await t.test("push must be the actual GitHub squash of the reviewed complete tree", async () => {
    for (const event of [
      { ...push.event, forced: true }, { ...push.event, created: true },
      { ...push.event, ref: "refs/heads/another" }, { ...push.event, after: later },
    ]) assert.equal(await matchesHistorical({ ...push, event }, dependencies), false);
    for (const readPR of [
      async () => ({ ...pr, merged: false }),
      async () => ({ ...pr, merge_commit_sha: later }),
      async () => ({ ...pr, head: { ...pr.head, sha: changedProduct } }),
    ]) assert.equal(await matchesHistorical(push,
      { readPR, runGit: (...args) => args[0] === "fetch" ? "" : runGit(...args) }), false);
    const wrongTree = rawGit("commit-tree", rawGit("rev-parse", `${candidate}^{tree}`), "-p", base, "-m", "different squash");
    const wrongContext = { ...push, sha: wrongTree, event: { ...push.event, after: wrongTree } };
    assert.equal(await matchesHistorical(wrongContext,
      { runGit, readPR: async () => ({ ...pr, merge_commit_sha: wrongTree }) }), false);
    await assert.rejects(matchesHistorical(push, { runGit, readPR: async () => { throw new Error("HTTP 503"); } }), /HTTP 503/);
  });
});

test("the historical release exception cannot exempt any remaining hosted dependency after Mac cutover", () => {
  const regular = decideScopes("pull_request", filterFiles([".github/workflows/ci.yml"]));
  const accepted = decideScopes("pull_request", filterFiles([".github/workflows/ci.yml"]), true);
  assert.deepEqual({ ...accepted, macos_processtree: regular.macos_processtree, installer_os: regular.installer_os }, regular);
  assert.deepEqual(JSON.parse(regular.installer_os), ["ubuntu-latest", "macos-latest", "windows-latest"]);
  assert.deepEqual(JSON.parse(accepted.installer_os), ["ubuntu-latest", "windows-latest"]);
  const backend = productionNeeds("backend", accepted);
  assert.equal(backend["macos-processtree"], undefined);
  for (const gate of ["backend", "ci-gate"]) {
    const needs = productionNeeds(gate, accepted);
    const { changes: _acceptedPaths, ...acceptedJobs } = needs;
    const { changes: _regularPaths, ...regularJobs } = productionNeeds(gate, regular);
    assert.deepEqual(acceptedJobs, regularJobs);
    checkGate(needs, productionMapping(gate));
    for (const [job, state] of Object.entries(needs)) {
      if (job === "changes" || state.result !== "success") continue;
      for (const result of ["failure", "cancelled", "skipped", undefined]) {
        assert.throws(() => checkGate({ ...needs, [job]: { result } }, productionMapping(gate)), new RegExp(job));
      }
    }
  }
  backend["macos-processtree"] = { result: "failure" };
  assert.throws(() => checkGate(backend, productionMapping("backend")), /Unchecked dependency: macos-processtree/);
});

// A Go test that reads a repository file outside server/ only runs on a PR
// touching that file if the backend filter names it; otherwise the PR skips
// backend-tests and the broken test lands on main. The scan is heuristic: it
// follows the shapes the suite uses (filepath.Join from "..", "../" literals,
// package string constants, a repo-root constant joined with a path literal)
// and keeps only paths that exist, which drops traversal fixtures like
// "../../etc/passwd".
function goTokens(source) {
  const tokens = [];
  for (const [text] of source.matchAll(/\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\.)*"|`[^`]*`|'(?:[^'\\\n]|\\.)*'|\w+|\S/g)) {
    if (text[0] === '"') {
      try { tokens.push({ value: JSON.parse(text) }); } catch { tokens.push({ value: text.slice(1, -1) }); }
    } else if (text[0] === "`") {
      tokens.push({ value: text.slice(1, -1) });
    } else if (!/^(\/\/|\/\*|')/.test(text)) {
      tokens.push(text);
    }
  }
  return tokens;
}

const opening = new Set(["(", "[", "{"]);
const closingBrackets = new Set([")", "]", "}"]);
function closing(tokens, open) {
  for (let depth = 0, i = open; i < tokens.length; i++) {
    if (opening.has(tokens[i])) depth++;
    else if (closingBrackets.has(tokens[i]) && --depth === 0) return i;
  }
  return tokens.length;
}
function splitTopLevel(tokens, separator) {
  const parts = [[]];
  let depth = 0;
  for (const token of tokens) {
    if (opening.has(token)) depth++;
    if (closingBrackets.has(token)) depth--;
    if (token === separator && depth === 0) parts.push([]);
    else parts.at(-1).push(token);
  }
  return parts;
}

function goStringConstants(tokens, constants) {
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] !== "const" && tokens[i] !== "var") continue;
    const end = tokens[i + 1] === "(" ? closing(tokens, i + 1) : i + 4;
    for (let j = i + 2; j < end; j++) {
      const value = tokens[j + 1]?.value;
      if (tokens[j] !== "=" || value === undefined || tokens[j + 2] === "+") continue;
      constants.set(tokens[j - 1] === "string" ? tokens[j - 2] : tokens[j - 1], value);
    }
  }
}

const pathFunctions = new Set(["Join", "Clean", "FromSlash", "ToSlash"]);
function pathCall(tokens, i) {
  if ((tokens[i] !== "filepath" && tokens[i] !== "path") || tokens[i + 1] !== "."
    || !pathFunctions.has(tokens[i + 2]) || tokens[i + 3] !== "(") return undefined;
  const end = closing(tokens, i + 3);
  return { name: tokens[i + 2], args: splitTopLevel(tokens.slice(i + 4, end), ","), end };
}
// The leading arguments that resolve statically; a Join stops being known at
// its first dynamic argument, which still leaves the directory it reads under.
function knownPrefix(args, constants) {
  const known = [];
  for (const arg of args) {
    const value = evaluate(arg, constants);
    if (value === undefined) break;
    known.push(value);
  }
  return known;
}
function evaluate(tokens, constants) {
  let result = "";
  for (const part of splitTopLevel(tokens, "+")) {
    const call = pathCall(part, 0);
    let value = part.length === 1 ? part[0].value ?? constants.get(part[0]) : undefined;
    if (call?.end === part.length - 1) {
      const known = knownPrefix(call.args, constants);
      if (known.length === call.args.length && known.length > 0) {
        value = call.name === "Join" ? posix.join(...known) : posix.normalize(known[0]);
      }
    }
    if (value === undefined) return undefined;
    result += value;
  }
  return result;
}

function goTestRepoReads(root) {
  const reads = new Map();
  const goFiles = readdirSync(join(root, "server"), { recursive: true })
    .map((file) => posix.join("server", file.split(sep).join("/")))
    .filter((file) => file.endsWith(".go"));
  for (const [dir, files] of Map.groupBy(goFiles, posix.dirname)) {
    const sources = new Map(files.map((file) => [file, goTokens(readFileSync(join(root, file), "utf8"))]));
    const constants = new Map();
    for (const tokens of sources.values()) goStringConstants(tokens, constants);
    for (const [file, tokens] of sources) {
      if (!file.endsWith("_test.go")) continue;
      const bases = new Set();
      const resolve = (path, { directories = true } = {}) => {
        if (path === ".." || path.startsWith("../") || path === "server" || path.startsWith("server/")) return;
        const stat = statSync(join(root, path), { throwIfNoEntry: false });
        if (!stat || (stat.isDirectory() && !directories)) return;
        if (stat.isDirectory()) bases.add(path);
        if (path === ".") return;
        if (!reads.has(path)) reads.set(path, { directory: stat.isDirectory(), readers: new Set() });
        reads.get(path).readers.add(file);
      };
      for (let i = 0; i < tokens.length; i++) {
        const call = pathCall(tokens, i);
        const relative = call?.name === "Join"
          ? posix.join(...knownPrefix(call.args, constants), ".")
          : tokens[i].value ?? constants.get(tokens[i]);
        if (relative === ".." || relative?.startsWith("../")) resolve(posix.join(dir, relative));
      }
      // readRepoFile(t, ".env.example") style: a helper joins the literal onto
      // a repository directory resolved above.
      for (const base of [...bases]) {
        for (const { value } of tokens) {
          if (/^(?!\.\.)[\w.@+-]+(\/[\w.@+-]+)*$/.test(value ?? "")) resolve(posix.join(base, value), { directories: false });
        }
      }
    }
  }
  return reads;
}

function uncoveredReads(root, reads, patterns) {
  const covered = (file) => patterns.some((pattern) => matchesGlob(file, pattern));
  return [...reads].filter(([path, { directory }]) => !(directory
    ? readdirSync(join(root, path), { recursive: true }).some((file) => covered(posix.join(path, file.split(sep).join("/"))))
    : covered(path)));
}

function missingFilterMessage(missing) {
  return "Go tests read these files outside server/, but a PR changing them skips backend-tests.\n"
    + 'Add each path to the "backend" group in .github/ci-paths.json:\n'
    + missing.map(([path, { directory, readers }]) =>
      `  "${directory ? `${path}/**` : path}"  (read by ${[...readers].sort().join(", ")})`).join("\n");
}

test("every repository file a Go test reads outside server/ selects backend-tests", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const reads = goTestRepoReads(root);
  assert.ok(reads.size > 0, "The scan found no reads outside server/; it no longer recognizes how Go tests load repository files.");
  const missing = uncoveredReads(root, reads, filters.backend);
  assert.deepEqual(missing.map(([path]) => path), [], missingFilterMessage(missing));
});

test("the Go test scan follows relative paths, constants and repo-root helpers", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ci-scope-go-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = {
    "server/pkg/a/config.go": 'package a\n\nconst ConfigPath = ".multica/environments.toml"\n',
    "server/pkg/a/a_test.go": [
      "package a",
      'const repoRoot = "../../.."',
      "func readRepoFile(name string) { os.ReadFile(filepath.Join(repoRoot, name)) }",
      "func TestA(t *testing.T) {",
      '\treadRepoFile(".env.example")',
      '\tos.ReadFile(filepath.Join("..", "..", "..", filepath.FromSlash(ConfigPath)))',
      '\tos.ReadFile("../../../scripts/check.sh")',
      '\tos.ReadDir(filepath.Join("..", "..", "..", "examples", "plugins", entry.Name()))',
      '\tos.ReadFile("../../migrations/1.up.sql")',
      '\tstore.Get("../../../etc/passwd")',
      '\t// os.ReadFile("../../../docs/commented.md")',
      "}",
    ].join("\n"),
    ".multica/environments.toml": "",
    ".env.example": "",
    "scripts/check.sh": "",
    "examples/plugins/demo/multica.plugin.json": "",
    "server/migrations/1.up.sql": "",
    "docs/commented.md": "",
  };
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), body);
  }
  const reads = goTestRepoReads(root);
  assert.deepEqual([...reads.keys()].sort(),
    [".env.example", ".multica/environments.toml", "examples/plugins", "scripts/check.sh"]);
  const missing = uncoveredReads(root, reads, [".env.example", "examples/plugins/**", "scripts/*.sh"]);
  assert.equal(missingFilterMessage(missing).split("\n").at(-1),
    '  ".multica/environments.toml"  (read by server/pkg/a/a_test.go)');
});

test("independent Mac selection matches the reviewed installer and process filters", async () => {
  const { paths, decide } = await import("./mac-validation/policy.mjs");
  assert.deepEqual(paths.install, filters.installer);
  assert.deepEqual(paths.processtree, filters.processtree);
  for (const path of new Set([...filters.installer, ...filters.processtree, "README.md", "server/go.mod"])) {
    const file = path.replace("**", "nested/deleted.go");
    const expected = filterFiles([file]);
    for (const event of ["pr", "push"]) {
      assert.deepEqual(decide(event, [file]).decisions.map((item) => String(item.selected)),
        [expected.installer, expected.processtree]);
    }
  }
});

test("Mac command and coverage changes require a matching policy review", async () => {
  const { commands } = await import("./mac-validation/policy.mjs");
  const { install, processtree } = commands;
  assert.equal(install.cwd, ".");
  assert.ok(jobs.installer.includes("        run: " + install.argv.join(" ") + "\n"));
  assert.deepEqual(processtree.argv, ["go", "test", "./internal/daemon/processtree/", "-v", "-count=3", "-timeout=5m"]);
  const supervisor = readFileSync(new URL("./mac-validation/native-supervisor.py", import.meta.url), "utf8");
  assert.match(supervisor, /"processtree-v1": \("server", \["go\/bin\/go", "test", "\.\/internal\/daemon\/processtree\/",\s*"-v", "-count=3", "-timeout=5m"\]\)/);

  const script = readFileSync(new URL("./install.test.sh", import.meta.url), "utf8");
  const entries = script.match(/^test_\w+$/gm);
  assert.equal(entries.length, 8);
  assert.ok(script.trimEnd().endsWith('echo "install.sh tests passed"'));
  assert.deepEqual(install.cases, { ...Object.fromEntries(entries.map((name) => [name, 1])), end_marker: 1 });
  const tests = readFileSync(new URL("../server/internal/daemon/processtree/run_unix_test.go", import.meta.url), "utf8");
  const names = [...tests.matchAll(/^func (Test\w+)\(/gm)].map((match) => match[1]);
  assert.equal(names.length, 2);
  assert.ok(tests.includes("i < 1000"));
  assert.deepEqual(processtree.cases, { ...Object.fromEntries(names.map((name) => [name, 3])), rounds: [
    { round: 1, descendants_killed: true, drain_passed: true, drain_iterations: 1000 },
    { round: 2, descendants_killed: true, drain_passed: true, drain_iterations: 1000 },
    { round: 3, descendants_killed: true, drain_passed: true, drain_iterations: 1000 },
  ] });
});

test("both aggregates still require every selected hosted installer and full Mac runtime", () => {
  const outputs = decideScopes("workflow_dispatch", {});
  for (const gate of ["backend", "ci-gate"]) {
    const mapping = productionMapping(gate);
    const needs = productionNeeds(gate, outputs);
    assert.equal(mapping.installer, "installer");
    assert.equal(mapping["macos-runtime"], "full");
    assert.equal(mapping["macos-processtree"], undefined);
    for (const job of ["installer", "macos-runtime"]) {
      assert.equal(needs[job].result, "success");
      assert.throws(() => checkGate({ ...needs, [job]: { result: "failure" } }, mapping), new RegExp(job));
    }
  }
  const installer = jobs.installer;
  assert.match(installer, /^ {4}runs-on: \$\{\{ matrix\.os \}\}$/m);
  assert.match(installer, /^ {6}fail-fast: false$/m);
  const platforms = field(installer, /^ {8}os: \[(.+)\]$/m).split(", ");
  const steps = installer.split(/^ {6}- /m).slice(1);
  assert.deepEqual(platforms, ["ubuntu-latest", "windows-latest"]);
  for (const platform of ["ubuntu", "windows"]) {
    assert.ok(platforms.some((os) => os.startsWith(platform + "-")));
    const windows = platform === "windows";
    const shells = steps.filter((step) => {
      const condition = step.match(/^ {8}if: runner\.os (==|!=) 'Windows'$/m);
      return condition && (condition[1] === "==") === windows;
    }).map((step) => step.match(/^ {8}shell: (\w+)$/m)?.[1] ?? "default");
    assert.deepEqual(shells.sort(), windows ? ["powershell", "pwsh"] : ["default"]);
  }
});
