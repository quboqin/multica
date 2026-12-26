#!/usr/bin/env node
// Path filtering and aggregate gates share this fail-closed decision contract.
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

export const releaseException = Object.freeze({
  repository: "quboqin/multica",
  pr: 41,
  base: "7ebe9efc862d37a7615f9548ef94babc1fc0f9fb",
  candidate: "07ed89ca23bfbddb76dedfbc0ab0a0ebbc36f274",
  fingerprint: "1233ad2b2574ac3452f22c26aaa8b09bad78ea73d606de379da3062f0d0f907c",
  files: [".github/workflows/ci.yml", "scripts/ci-scope.mjs", "scripts/ci-scope.test.mjs", ".github/RELEASING.md"],
});

// MAGI-114 covers the PR test merge only. Its qqb_main push runs normal CI.
export const scheduleException = Object.freeze({
  repository: "quboqin/multica",
  pr: 44,
  base: "0165bce24beebb6fbdeb8b26491b3fdc9ccb38fa",
  candidate: "08ba51f689b946f3a856170847c9258844d72c9e",
  fingerprint: "f776668bf0bea5e0e1341f37d5af839a9de0ef65a70e9f2251bb5b56b58b08aa",
  files: releaseException.files,
});

function bindingFor({ eventName, event }) {
  return eventName === "pull_request" && event.number === scheduleException.pr
    ? scheduleException : releaseException;
}

const git = (...args) => execFileSync("git", args);
const shaPattern = /^[0-9a-f]{40}$/;

export function releaseFingerprint(head, runGit = git, binding = releaseException) {
  const fingerprint = createHash("sha256");
  for (const file of [...binding.files].sort()) {
    const [entry, path] = runGit("ls-tree", head, "--", file).toString().trim().split("\t");
    const [mode, type] = entry.split(" ");
    if (path !== file || type !== "blob") return undefined;
    let content = Buffer.from(runGit("show", `${head}:${file}`));
    if (file === "scripts/ci-scope.mjs") {
      // Normalize only the embedded digest field, preserving all other bytes.
      const field = new RegExp(`^  fingerprint: "${binding.fingerprint}",$`, "gm");
      const source = content.toString("utf8");
      if ([...source.matchAll(field)].length !== 1) return undefined;
      content = Buffer.from(source.replace(field, `  fingerprint: "${"0".repeat(64)}",`));
    }
    fingerprint.update(JSON.stringify([file, mode, content.length]) + "\n");
    fingerprint.update(content);
  }
  return fingerprint.digest("hex");
}

async function readReleasePR() {
  const response = await fetch(`https://api.github.com/repos/${releaseException.repository}/pulls/${releaseException.pr}`, {
    headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Cannot verify release PR: HTTP ${response.status}`);
  return response.json();
}

// A squash discards the PR's ancestry. Bind its actual GitHub merge SHA and
// complete tree to the reviewed PR head, then separately prove that head is
// exactly one CI-only commit on the accepted product candidate.
export async function matchesReleaseException(context, { runGit = git, readPR = readReleasePR } = {}) {
  const { eventName, event, repository, sha } = context;
  const binding = bindingFor(context);
  if (repository !== binding.repository || !shaPattern.test(sha ?? "")) return false;
  let pr;
  if (eventName === "pull_request") {
    if (event.number !== binding.pr) return false;
    pr = event.pull_request;
  } else if (eventName === "push") {
    if (event.ref !== "refs/heads/qqb_main" || event.before !== binding.base || event.after !== sha
      || event.forced !== false || event.created !== false || event.deleted !== false) return false;
    pr = await readPR();
    if (pr.merged !== true || pr.merge_commit_sha !== sha) return false;
  } else return false;
  if (pr?.number !== binding.pr || pr.base?.ref !== "qqb_main" || pr.base?.sha !== binding.base
    || pr.base?.repo?.full_name !== binding.repository || pr.head?.repo?.full_name !== binding.repository
    || !shaPattern.test(pr.head?.sha ?? "")) return false;
  const head = pr.head.sha;
  // Fetch by immutable object ID also works after the source branch is deleted.
  if (eventName === "push") runGit("fetch", "--no-tags", "origin", head);
  const parents = (commit) => runGit("show", "-s", "--format=%P", commit).toString().trim();
  if (parents(head) !== binding.candidate) return false;
  const files = runGit("diff", "--name-only", "--no-renames", binding.candidate, head).toString().trim().split("\n");
  if (!files.includes(".github/workflows/ci.yml") || files.some((file) => !binding.files.includes(file))) return false;
  if (releaseFingerprint(head, runGit, binding) !== binding.fingerprint) return false;
  if (runGit("rev-parse", `${sha}^{tree}`).toString().trim() !== runGit("rev-parse", `${head}^{tree}`).toString().trim()) return false;
  // Only the normal PR test merge and the single-parent squash are accepted.
  const expected = eventName === "push" ? binding.base : `${binding.base} ${head}`;
  return parents(sha) === expected;
}

export const filters = JSON.parse(
  readFileSync(new URL("../.github/ci-paths.json", import.meta.url), "utf8"),
);

export function decideScopes(event, filtered, acceptedRelease = false) {
  const full = event === "schedule" || event === "workflow_dispatch";
  if (!full && event !== "push" && event !== "pull_request") {
    throw new Error(`Unsupported CI event: ${event}`);
  }
  const outputs = { full: String(full) };
  for (const scope of Object.keys(filters)) {
    if (!full && filtered[scope] !== "true" && filtered[scope] !== "false") {
      throw new Error(`Missing or invalid path-filter result: ${scope}`);
    }
    outputs[scope] = full ? "true" : filtered[scope];
  }
  // Product builds already install dependencies and run the shared checks.
  // Only allocate a separate runner when quality is the sole frontend work.
  outputs.quality_only = String(outputs.quality === "true" && outputs.frontend === "false");
  outputs.image_check = String(event === "pull_request" && outputs.images === "true");
  outputs.macos_processtree = String(outputs.processtree === "true" && !acceptedRelease);
  outputs.installer_os = JSON.stringify(acceptedRelease
    ? ["ubuntu-latest", "windows-latest"] : ["ubuntu-latest", "macos-latest", "windows-latest"]);
  return outputs;
}

export function checkGate(needs, jobScopes) {
  if (needs.changes?.result !== "success") {
    throw new Error("Path filtering did not succeed");
  }
  for (const [job, scope] of Object.entries(jobScopes)) {
    const selected = needs.changes.outputs?.[scope];
    if (selected !== "true" && selected !== "false") {
      throw new Error(`Missing or invalid scope: ${scope}`);
    }
    const expected = selected === "true" ? "success" : "skipped";
    if (needs[job]?.result !== expected) {
      throw new Error(`${job}: expected ${expected}, got ${needs[job]?.result ?? "missing"}`);
    }
  }
  // A newly added dependency must have a declared scope before the gate can pass.
  for (const job of Object.keys(needs)) {
    if (job !== "changes" && !Object.hasOwn(jobScopes, job)) {
      throw new Error(`Unchecked dependency: ${job}`);
    }
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    switch (process.argv[2]) {
      case "decide": {
        const context = {
          eventName: process.env.EVENT_NAME,
          event: process.env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")) : {},
          repository: process.env.GITHUB_REPOSITORY,
          sha: process.env.GITHUB_SHA,
        };
        const acceptedRelease = await matchesReleaseException(context);
        const outputs = decideScopes(process.env.EVENT_NAME, JSON.parse(process.env.FILTER_RESULTS), acceptedRelease);
        if (acceptedRelease) {
          const summary = bindingFor(context) === scheduleException
            ? "MAGI-114 PR #44 only: installer (macos-latest) / macos-processtree — 未执行、已接受。合并后恢复常规检查。\n"
            + "Original run: https://github.com/quboqin/multica/actions/runs/51733750378\n"
            + "Authorization: MAGI-114 comment 01a2abce-93a2-7d72-9ad7-d0009051a2b9.\n"
            : "v0.10.1 PR #41: installer (macos-latest) / macos-processtree — 未执行、已接受.\n"
            + "Original failure: https://github.com/quboqin/multica/actions/runs/50018370942/attempts/2\n"
            + "Authorization: MAGI-74 comment 01a2a179-029e-7a44-b7c1-135bab9cb67a; see .github/RELEASING.md.\n";
          console.log(summary);
          appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
        }
        appendFileSync(process.env.GITHUB_OUTPUT,
          Object.entries(outputs).map(([key, value]) => `${key}=${value}\n`).join(""));
        break;
      }
      case "gate":
        checkGate(JSON.parse(process.env.NEEDS_JSON), JSON.parse(process.env.JOB_SCOPES));
        console.log("All selected CI jobs succeeded; only unselected jobs were skipped.");
        break;
      default:
        throw new Error("Usage: node scripts/ci-scope.mjs decide|gate");
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
