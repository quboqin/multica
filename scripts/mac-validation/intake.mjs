import { isDeepStrictEqual } from "node:util";
import { authenticate, branch, configCheck, decide, digest, id, repo, repoId, requireValid, sha, time, utc, exact } from "./policy.mjs";
import { approval, operatorPull } from "./trust.mjs";
import { safePath } from "./objects.mjs";

/** @import { Config, Envelope, Request, Pull, Git, Client, Services } from "./contracts.js" */

/** @param {{id:number,full_name:string}} value */
function repository(value) {
  requireValid(value?.id === repoId && value.full_name === repo, "REPOSITORY");
}

/** @param {string} value */
function refName(value) {
  requireValid(typeof value === "string" && /^refs\/heads\/[a-zA-Z0-9_/-][a-zA-Z0-9_./-]*$/.test(value) &&
    !value.includes("..") && !value.includes("//") && !value.endsWith("/"), "REF");
  return value;
}

// The ingress forwards base64 of the original bytes, never reserialized JSON.
/** @param {Envelope} envelope @param {Config} config @param {Services["keys"]} keys @param {number} now
 * @returns {Request} */
export function receive(envelope, config, keys, now) {
  configCheck(config);
  exact(envelope, "delivery event body signature");
  const { delivery, event, body, signature } = envelope;
  requireValid(typeof delivery === "string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(delivery) &&
    typeof body === "string" && body.length <= 36_000_000 && typeof signature === "string" &&
    (event === "control" || signature.startsWith("sha256=")), "DELIVERY");
  const raw = Buffer.from(body, "base64");
  requireValid(raw.toString("base64") === body);
  const control = event === "control";
  if (!control) {
    requireValid(keys.webhook, "WEBHOOK");
    authenticate(keys.webhook, raw, signature.slice(7));
  }
  const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  if (control) {
    exact(data, "schema deployment request_id action ref sha target_sha expires_at subject"+
      (data.action==="pr42"?" repo_id pr source_repo_id source_ref base_sha":""));
    requireValid(data.request_id === delivery, "AUTHORIZATION");
    const request = { ref: refName(data.ref), tested_sha: sha(data.sha), request: delivery,
      authorization: { record: data, signature } };
    if(data.action==="pr42"){
      requireValid(data.subject===null,"PR_BINDING");
      Object.assign(request,{event:"pr",pr:data.pr,source_repo_id:data.source_repo_id,source_ref:data.source_ref,base_sha:data.base_sha});
    }else if (data.action === "manual") {
      requireValid(data.subject === null);
      Object.assign(request, { event: "manual" });
    } else {
      requireValid(["approve", "retry", "cancel", "revoke"].includes(data.action) && data.ref === branch &&
        typeof data.subject === "string" && /^[a-f0-9]{64}$/.test(data.subject), "ACTION");
      Object.assign(request, { action: data.action, subject: data.subject });
    }
    approval(request, config, keys, now);
    return request;
  }

  repository(data.repository);
  requireValid(data.installation?.id === config.installation_id, "INSTALLATION");
  if (event === "push") {
    requireValid(data.ref === branch && data.deleted === false && data.forced === false &&
      data.before !== data.after && !data.pull_request, "PUSH");
    return { event, ref: branch, before: sha(data.before), tested_sha: sha(data.after) };
  }
  requireValid(event === "pull_request" && id(data.number) && data.number === data.pull_request?.number &&
    ["opened", "synchronize", "reopened", "edited", "closed"].includes(data.action), "EVENT");
  const { base, head } = data.pull_request;
  repository(base.repo);
  if (data.after !== undefined || data.before !== undefined) {
    requireValid(data.action === "synchronize" && sha(data.after) === head.sha && sha(data.before) !== head.sha, "SYNC");
  }
  if (data.action === "closed" || base.ref !== "qqb_main") {
    requireValid(["closed", "edited"].includes(data.action), "TARGET");
    requireValid(id(head.repo?.id), "SOURCE");
    return { invalidate: data.number, tested_sha: sha(head.sha), source_repo_id: head.repo.id,
      source_ref: refName("refs/heads/" + head.ref), target: base.ref };
  }
  requireValid(id(head.repo?.id), "SOURCE");
  return { event: "pr", ref: branch, pr: data.number, source_repo_id: head.repo.id,
    source_ref: refName("refs/heads/" + head.ref), tested_sha: sha(head.sha), base_sha: sha(base.sha) };
}

/** @param {Client} github @param {number} now */
export async function schedule(github, now) {
  const slot = utc(now).slice(0, 10) + "T03:23:00.000Z";
  requireValid(now >= time(slot) && now < time(slot) + 60_000, "SLOT");
  return { event: "schedule", ref: branch, tested_sha: await resolve(github, branch), request: slot };
}

/** @param {Client} github @param {string} ref */
export async function resolve(github, ref) {
  const item = await github.get("/git/ref/" + refName(ref).slice(5).split("/").map(encodeURIComponent).join("/"));
  requireValid(item.ref === ref && item.object?.type === "commit", "REF");
  return sha(item.object.sha);
}

/** @param {Client} github @param {number} number @param {number} total @param {string[]} gitFiles */
async function pullFiles(github, number, total, gitFiles) {
  requireValid(Number.isSafeInteger(total) && total >= 0, "COUNT");
  if (total > 3000) {
    requireValid(gitFiles.length >= total && gitFiles.length <= total * 2, "COUNT");
    return;
  }
  const files = [];
  for (let page = 1; files.length < total; page++) {
    const rows = await github.get("/pulls/" + number + "/files?per_page=100&page=" + page);
    requireValid(Array.isArray(rows) && rows.length === Math.min(100, total - files.length), "PAGE");
    files.push(...rows);
  }
  requireValid(new Set(files.map((row) => row.filename)).size === total, "DUPLICATE");
  const paths = files.flatMap((row) => row.status === "renamed"
    ? [safePath(row.filename), safePath(row.previous_filename)] : [safePath(row.filename)]);
  requireValid(isDeepStrictEqual([...new Set(paths)].sort(), gitFiles), "DIFF");
}

/** @param {Request} request @param {Client} github @param {Git} git @param {string} tip @param {string} tree */
async function verifyPull(request, github, git, tip, tree) {
  const { pr, tested_sha: head, base_sha: base } = request;
  requireValid(pr && head && base && typeof request.source_ref==="string", "PR");
  const get = () => github.get("/pulls/" + pr);
  const pull = await get();
  /** @param {Pull} value */
  function verify(value) {
    repository(value.base.repo);
    requireValid(value.number === pr && ["open", "closed"].includes(value.state) &&
      sha(value.head.sha) && sha(value.base.sha) && value.head.repo?.id && value.head.ref, "PULL");
    requireValid(value.state === "open" &&
      value.base.ref === "qqb_main" && value.base.sha === tip && base === tip && value.head.sha === head &&
      value.head.repo.id === request.source_repo_id && "refs/heads/" + value.head.ref === request.source_ref, "STALE_PR");
    requireValid(value.mergeable === true && value.merge_commit_sha === pull.merge_commit_sha &&
      value.changed_files === pull.changed_files, "MERGE");
    if(request.authorization) requireValid(value.head.repo.full_name===repo,"REPOSITORY");
  }
  verify(pull);
  if(request.authorization) requireValid(await resolve(github,request.source_ref)===head,"STALE_REF");
  const merge = sha(pull.merge_commit_sha);
  const object = git.commit(merge);
  requireValid(isDeepStrictEqual(object.parents, [base, head]) && object.tree === tree, "MERGE");
  git.pullRefs(pr, head, merge);
  const files = git.diff(base, head);
  await pullFiles(github, pr, pull.changed_files, files);
  verify(await get());
  if(request.authorization) requireValid(await resolve(github,request.source_ref)===head,"STALE_REF");
  requireValid(await resolve(github, branch) === base, "STALE_BASE");
  return { merge, files };
}

/** @param {Request} request @param {Services} services */
export async function inspect(request, { github, git, config }) {
  configCheck(config);
  const metadata = await github.get("");
  repository(metadata);
  requireValid(metadata.default_branch === "qqb_main", "TARGET");
  const { tested_sha: hash, event, ref } = request;
  requireValid(hash && event && ref, "REQUEST");
  const tip = await resolve(github, branch);
  git.checkTip(tip);
  const { tree } = git.commit(sha(hash));
  sha(tree);
  /** @type {string[]} */
  let files = [];
  let merge = null;
  if (event === "pr") {
    if(request.authorization){
      const p=operatorPull(config);
      requireValid(request.ref===p.ref && request.tested_sha===p.head_sha && request.pr===p.pr &&
        request.source_repo_id===p.source_repo_id && request.source_ref===p.source_ref && request.base_sha===p.base_sha,"PR_BINDING");
    }
    ({ merge, files } = await verifyPull(request, github, git, tip, tree));
  } else if (event === "push") {
    requireValid(request.before, "BEFORE");
    git.ancestor(hash, tip);
    files = git.diff(request.before, hash);
  } else if (event === "manual") {
    requireValid(await resolve(github, ref) === hash, "STALE_REF");
  } else {
    requireValid(event === "schedule" && ref === branch);
    git.ancestor(hash, tip);
  }
  const candidate = {
    schema: 1, deployment: config.deployment, repo_id: repoId, installation_id: config.installation_id, app_id: config.app_id,
    event, ref, pr: request.pr ?? null, source_repo_id: request.source_repo_id ?? null,
    source_ref: request.source_ref ?? null, base_sha: request.base_sha ?? null,
    head_sha: event === "pr" ? hash : null, merge_sha: merge,
    before: request.before ?? null, after: event === "push" ? hash : null, request: request.request ?? null,
    tested_sha: hash, tree, image_digest: config.image_digest, ...decide(event, files),
  };
  requireValid(event === "manual" || ref === branch, "REF");
  if (event === "pr" && candidate.source_repo_id !== repoId) {
    requireValid(config.fork_association === true, "FORK_ASSOCIATION");
  }
  const review = (event === "manual" && ref !== branch) || (event === "pr" && candidate.source_repo_id !== repoId) ||
    files.some((path) => /^(scripts\/(mac-validation|ci-scope|install\.test)|\.github\/(ci-paths|workflows\/ci)|server\/internal\/daemon\/processtree\/.*_test\.go)/.test(path));
  return { candidate, review, key: digest(candidate) };
}
