#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { github, listRuns } from "./mac-validation/checks.mjs";
import { requirePushChecks, verifyCurrentPush } from "./mac-validation/release.mjs";
import { objects } from "./mac-validation/objects.mjs";

export function requireSuccessfulRun(runs, sha, workflow) {
  const candidates = runs.filter((run) =>
    run.head_sha === sha && run.head_branch === "qqb_main" &&
    run.event === "push" && run.repository?.full_name === "quboqin/multica" &&
    run.path === `.github/workflows/${workflow}`);
  candidates.sort((a, b) => b.run_number - a.run_number);
  const run = candidates[0];
  if (!run || run.status !== "completed" || run.conclusion !== "success") {
    throw new Error(`${workflow}: the latest qqb_main push run for ${sha} must succeed before tagging`);
  }
  return run.html_url;
}

/** @param {{services?: import("./mac-validation/contracts.js").Services}} [options] */
export async function checkReleaseCI({ services } = {}) {
  if (process.env.GITHUB_REPOSITORY !== "quboqin/multica") throw new Error("Unexpected repository");
  const token = process.env.GH_TOKEN ?? "";
  if (!token.trim()) throw new Error("Missing read token");
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  async function readChecks() {
    for (const workflow of ["ci.yml", "mobile-verify.yml"]) {
      const query = new URLSearchParams({ branch: "qqb_main", event: "push", head_sha: sha, per_page: "100" });
      const response = await fetch(`https://api.github.com/repos/quboqin/multica/actions/workflows/${workflow}/runs?${query}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) throw new Error(`Cannot inspect ${workflow}: HTTP ${response.status}`);
      const data = await response.json();
      if (!Array.isArray(data.workflow_runs)) throw new Error("Invalid workflow response");
      requireSuccessfulRun(data.workflow_runs, sha, workflow);
    }
    const git = objects(process.cwd());
    return requirePushChecks(await listRuns(github(token), sha), {
      head: sha, tree: git.commit(sha).tree,
      files(before, after) { git.ancestor(before, after); return git.diff(before, after); },
    });
  }
  // Existing tag Actions have GitHub read access but no authenticated path to
  // the protected verifier. Read their checks, then fail closed until that
  // current-authority transport has been independently supplied and reviewed.
  if (!services) {
    await readChecks();
    throw new Error("RELEASE_AUTHORITY_UNAVAILABLE");
  }
  const reports = await verifyCurrentPush(services, sha, readChecks);
  console.log(JSON.stringify({ head_sha: sha, reports }));
  return reports;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  checkReleaseCI().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
