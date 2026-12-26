// Actions is a read-only consumer. A random artifact is a challenge, never a
// permit. Only the installed holder may produce the corresponding App Check.
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { github, listRuns } from "./mac-validation/checks.mjs";
import { adoptionApp, ciAuthorityName, readAdoptions } from "./mac-validation/adoption.mjs";
import { branch, digest, hex, repo, requireValid, sha, time } from "./mac-validation/policy.mjs";

export function consumeCI(runs, expected, reports, now) {
  const matches = runs.filter(r => r.name === ciAuthorityName && JSON.parse(r.output?.summary ?? "null")?.nonce === expected.nonce);
  requireValid(matches.length === 1, "ADOPTION_CI_MISSING");
  const run = matches[0], p = JSON.parse(run.output.summary);
  requireValid(run.app?.id === adoptionApp && run.head_sha === expected.subject && run.status === "completed" &&
    run.conclusion === "success" && run.external_id === p.target_digest && p.check_run_id === run.id &&
    p.schema === 1 && p.kind === "current-ci-authority-v1" && p.repo_id === 1349369744 &&
    p.subject_sha === expected.subject && p.event === expected.event && p.nonce === expected.nonce &&
    p.run_id === expected.run_id && p.attempt === expected.attempt && p.workflow_digest === expected.workflow_digest &&
    ["changes", "ci-gate"].includes(expected.stage) && p.stage === expected.stage &&
    p.checks_digest === digest(reports) && hex(p.activation_digest) &&
    reports.every(r => r.record.source_digest === p.source_digest && r.record.revocation_head === p.revocation_head &&
      r.record.activation_digest === p.activation_digest) &&
    time(p.issued_at) <= now && time(p.expires_at) > now && time(p.expires_at) <= time(p.issued_at) + 30000,
  "ADOPTION_CI_PROOF");
  return { mode: "independent", macos_processtree: "false", installer_os: '["ubuntu-latest","windows-latest"]' };
}

export async function ciChallenge(action, env = process.env, pause = ms => new Promise(r => setTimeout(r, ms))) {
  requireValid(env.GITHUB_REPOSITORY === repo && env.GH_TOKEN?.trim(), "ADOPTION_CI_CONTEXT");
  const client = github(env.GH_TOKEN), runtimeSha = sha(env.GITHUB_SHA);
  let subject = runtimeSha;
  const payload = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  const event = env.GITHUB_EVENT_NAME === "pull_request" ? "pr" : env.GITHUB_EVENT_NAME;
  let migration = event === "pr" && payload.number === 42;
  if (event === "push" && payload.ref === branch) {
    const pr = await client.get("/pulls/42"); migration = pr.merged === true && pr.merge_commit_sha === subject;
  }
  if (!migration) {
    if (action === "prepare") appendFileSync(env.GITHUB_OUTPUT, "mode=legacy\n");
    return { mode: "legacy" };
  }
  requireValid(["pr", "push"].includes(event), "ADOPTION_CI_CONTEXT");
  const statePath = join(env.RUNNER_TEMP, "mac-ci-challenge.json");
  if (event === "pr") {
    const pr = await client.get("/pulls/42");
    requireValid(pr.state === "open" && pr.mergeable === true && pr.head?.repo?.id === 1349369744 &&
      pr.base?.ref === "qqb_main" && pr.head.sha === payload.pull_request?.head?.sha &&
      [pr.head.sha, pr.merge_commit_sha].includes(runtimeSha), "ADOPTION_CI_PR");
    const candidates = [];
    for (const s of [...new Set([pr.head.sha, pr.merge_commit_sha])]) {
      const runs = await listRuns(client, sha(s));
      if (runs.some(r => /^mac-pr-(install|processtree)-v1$/.test(r.name) &&
          JSON.parse(r.output?.summary ?? "null")?.schema === 3)) candidates.push(s);
    }
    requireValid(candidates.length === 1, "ADOPTION_CI_EVALUATION_UNKNOWN"); subject = candidates[0];
  }
  const read = async () => readAdoptions(await listRuns(client, subject), subject, event);
  if (action === "prepare") {
    const reports = await read(); // C/N1/N2 fail here before any hosted Mac allocation
    requireValid(reports.every(r => hex(r.record.activation_digest)), "ADOPTION_NOT_ACTIVATED");
    const state = { subject, runtime_sha: runtimeSha, event, run_id: Number(env.GITHUB_RUN_ID), attempt: Number(env.GITHUB_RUN_ATTEMPT),
      stage: env.GITHUB_JOB,
      nonce: randomBytes(32).toString("hex"), workflow_digest: digest(readFileSync(".github/workflows/ci.yml")),
      deadline: Date.now() + 300000 };
    requireValid(["changes", "ci-gate"].includes(state.stage), "ADOPTION_CI_STAGE");
    writeFileSync(statePath, JSON.stringify(state));
    const artifact = join(env.RUNNER_TEMP, "mac-ci-challenge.txt"); writeFileSync(artifact, "Public CI challenge; no authority.\n");
    appendFileSync(env.GITHUB_OUTPUT, `mode=challenge\nartifact_name=maci1-${state.attempt}-${subject}-${state.stage}-${state.nonce}\nartifact_path=${artifact}\n`);
    return { prepared: true };
  }
  requireValid(action === "consume", "ADOPTION_CI_ACTION");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  requireValid(!state.consumed && state.stage === env.GITHUB_JOB && state.subject === subject && state.runtime_sha === runtimeSha && state.event === event && state.run_id === Number(env.GITHUB_RUN_ID) &&
    state.attempt === Number(env.GITHUB_RUN_ATTEMPT) && state.deadline <= Date.now() + 300000, "ADOPTION_CI_STATE");
  while (Date.now() < state.deadline) {
    const runs = await listRuns(client, subject);
    if (runs.some(r => r.name === ciAuthorityName && JSON.parse(r.output?.summary ?? "null")?.nonce === state.nonce)) {
      const reports = await read(); const proof = consumeCI(runs, state, reports, Date.now());
      const run = await client.get(`/actions/runs/${state.run_id}`);
      requireValid(run.id === state.run_id && run.run_attempt === state.attempt && run.status === "in_progress", "ADOPTION_CI_RUN");
      requireValid(digest(await read()) === digest(reports), "ADOPTION_CI_CHANGED");
      consumeCI(await listRuns(client, subject), state, reports, Date.now());
      state.consumed = true; writeFileSync(statePath, JSON.stringify(state));
      appendFileSync(env.GITHUB_OUTPUT, "mode=independent\nmacos_processtree=false\ninstaller_os=[\"ubuntu-latest\",\"windows-latest\"]\n"); return proof;
    }
    await pause(1000);
  }
  throw new Error("ADOPTION_CI_AUTHORITY_UNAVAILABLE");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  ciChallenge(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
}
